// Copyright 2026 Antrea Authors.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { html, svg, css, nothing } from 'lit';
import { state } from 'lit/decorators.js';
import { isIP, isIPv6, ipVersion } from 'is-ip';
import { pageStyles } from '../lib/styles.js';
import { apiFetch } from '../lib/api.js';
import { SessionAwarePage } from '../lib/session-aware-page.js';
import '../antrea-button';
import '../antrea-alert';

// ── Types ─────────────────────────────────────────────────────────────────────

interface TraceflowPacket {
    srcIP?: string; dstIP?: string;
    ipHeader?: { protocol?: number };
    ipv6Header?: { nextHeader?: number };
    transportHeader: {
        icmp?: Record<string, never>;
        udp?: { srcPort?: number; dstPort?: number };
        tcp?: { srcPort?: number; dstPort?: number; flags?: number };
    };
}

interface TraceflowSpec {
    source: { namespace?: string; pod?: string; ip?: string };
    destination: { namespace?: string; pod?: string; service?: string; ip?: string };
    packet?: TraceflowPacket;
    liveTraffic?: boolean;
    droppedOnly?: boolean;
    timeout?: number;
}

interface TraceflowObservation {
    component: string; componentInfo: string; action?: string; pod: string;
    dstMAC: string; networkPolicy: string; networkPolicyRule?: string; egress: string; ttl: number;
    translatedSrcIP: string; translatedDstIP: string; tunnelDstIP: string;
    egressIP: string; egressNode: string; srcPodIP: string;
}

interface TraceflowNodeResult { node: string; role: string; timestamp: number; observations: TraceflowObservation[]; }
interface TraceflowStatus { phase: string; reason: string; startTime: string; results: TraceflowNodeResult[]; capturedPacket?: TraceflowPacket; }
interface TraceflowResult { apiVersion?: string; kind?: string; metadata?: { name?: string }; spec?: TraceflowSpec; status?: TraceflowStatus; }

// Results may arrive in either order. Agents can omit the role, so recognize
// the sender's initial SpoofGuard observation as well.
function isSender(result: TraceflowNodeResult) {
    return result.role?.toLowerCase() === 'sender' || result.observations?.[0]?.component === 'SpoofGuard';
}

function observationDetails(o: TraceflowObservation) {
    return [
        ['Policy', o.networkPolicy], ['Rule', o.networkPolicyRule], ['Pod', o.pod],
        ['Source Pod IP', o.srcPodIP], ['Translated source', o.translatedSrcIP],
        ['Translated destination', o.translatedDstIP], ['Tunnel destination', o.tunnelDstIP],
        ['Egress', o.egress], ['Egress IP', o.egressIP], ['Egress node', o.egressNode],
        ['Destination MAC', o.dstMAC], ['TTL', o.ttl],
    ].filter(([, value]) => value != null && value !== '');
}

function diagramDetails(obs: TraceflowObservation) {
    return [
        obs.componentInfo,
        obs.networkPolicy,
        obs.pod && `Backend Pod: ${obs.pod}`,
        obs.translatedDstIP && `Translated destination IP: ${obs.translatedDstIP}`,
        obs.translatedSrcIP && `Translated source IP: ${obs.translatedSrcIP}`,
        obs.tunnelDstIP && `Tunnel destination IP: ${obs.tunnelDstIP}`,
        obs.egress && `Egress: ${obs.egress}`,
        obs.egressIP && `Egress IP: ${obs.egressIP}`,
        obs.egressNode && `Egress Node: ${obs.egressNode}`,
    ].filter(Boolean);
}

function endpointLabel(endpoint: TraceflowSpec['destination'], capturedIP?: string, observedPod?: string) {
    if (endpoint.ip) return endpoint.ip;
    // Service packets can be captured after DNAT, when the IP belongs to the backend Pod.
    if (endpoint.service) return `Service · ${endpoint.namespace}/${endpoint.service}`;
    const pod = endpoint.pod ? `${endpoint.namespace}/${endpoint.pod}` : observedPod;
    if (!pod) return capturedIP || 'Any';
    return `Pod · ${pod}${capturedIP ? ` (${capturedIP})` : ''}`;
}

type TraceNode = TraceflowNodeResult & { steps: { obs: TraceflowObservation; index: number }[] };

const symbols = {
    node: 'M3 3h18v7H3z M3 14h18v7H3z M6 6.5h2 M6 17.5h2',
    pod: 'M12 2 3 7v10l9 5 9-5V7z M3 7l9 5 9-5 M12 12v10',
    network: 'M12 2v20 M2 12h20 M9 5l3-3 3 3 M9 19l3 3 3-3 M5 9l-3 3 3 3 M19 9l3 3-3 3',
    policy: 'M12 2 4 5v6q0 7 8 11 8-4 8-11V5z M8 12h8 M12 8v8',
    switch: 'M3 8h18l-4-4 M21 16H3l4 4',
    service: 'M9 2h6v6H9z M12 8v4 M5 16v-4h14v4 M2 16h6v6H2z M16 16h6v6h-6z',
};

function icon(name: keyof typeof symbols) {
    return svg`<path class="symbol" transform="translate(-10 -10) scale(.833)" d=${symbols[name]} />`;
}

// Paths are drawn top to bottom. Packets travel upwards on the sender side
// of a cross-node trace. Leave unobserved segments dashed and arrowless.
function route(x: number, y: number, endX: number, endY: number, direction: 'up' | 'down' | undefined, mid = (y + endY) / 2) {
    const bend = Math.sign(endX - x) * 7;
    const path = x === endX ? `M${x} ${y} V${endY}`
        : `M${x} ${y} V${mid - 7} q0 7 ${bend} 7 H${endX - bend} q${bend} 0 ${bend} 7 V${endY}`;
    const angle = x === endX ? 90 : endX > x ? 0 : 180;
    const rotation = direction === 'up' ? (angle + 180) % 360 : angle;
    return svg`
        <path class="wire" d=${path} />
        ${direction ? svg`
            <path class="direction" d="M-5 -5L5 0L-5 5Z"
                transform=${`translate(${(x + endX) / 2} ${mid}) rotate(${rotation})`} />
        ` : nothing}
    `;
}

const endpointLineHeight = 15;

function labelLines(label: string, lineLength: number) {
    const lines: string[] = [];
    let remaining = label;
    while (remaining.length > lineLength) {
        const head = remaining.slice(0, lineLength);
        const boundary = Math.max(head.lastIndexOf('/') + 1, head.lastIndexOf(' '));
        const end = boundary > 0 ? boundary : lineLength;
        lines.push(remaining.slice(0, end));
        remaining = remaining.slice(end).trimStart();
    }
    lines.push(remaining);
    return lines;
}

function endpoint(x: number, y: number, label: string, lines: string[], source: boolean) {
    const kind = label.startsWith('Service ·') ? 'service' : label.startsWith('Pod ·') ? 'pod' : 'network';
    return svg`
        <g transform=${`translate(${x} ${y})`}>
            <title>${label}</title>
            <circle class="device" r="18" />
            ${icon(kind)}
            <text class="caption" y="-26">${source ? 'Source' : 'Destination'}</text>
            <text class="endpoint-label" y="36">
                ${lines.map((line, index) => svg`<tspan x="0" dy=${index === 0 ? 0 : endpointLineHeight}>${line}</tspan>`)}
            </text>
        </g>
    `;
}

function topology(
    nodes: TraceNode[], source: string, destination: string, linked: boolean,
    showObservation: (event: Event, index: number, action?: string) => void,
) {
    // In a cross-node trace the sender rises to the cluster link and the
    // receiver descends. A single node reads top to bottom within one frame.
    const single = nodes.length === 1;
    const width = 420 * nodes.length;
    const levels = Math.max(...nodes.map(node => node.steps.length));
    // With the 12px monospace font, 34 characters fit inside either node frame.
    const sourceLines = labelLines(source, 34);
    const destinationLines = labelLines(destination, 34);
    const sourcePadding = linked ? 0 : (sourceLines.length - 1) * endpointLineHeight;
    const bottomLines = linked ? Math.max(sourceLines.length, destinationLines.length) : destinationLines.length;
    const bottomPadding = (bottomLines - 1) * endpointLineHeight;
    const columns = nodes.map((node, column) => {
        const up = linked && column === 0;
        const hasLocalSource = isSender(node) && source.startsWith('Pod ·');
        const delivered = node.steps[node.steps.length - 1].obs.action === 'Delivered';
        return {
            node, up, hasLocalSource, delivered,
            steps: node.steps.map(step => ({ ...step, details: diagramDetails(step.obs).flatMap(detail => labelLines(detail, 44)) })),
            showSource: !linked && (single || isSender(node)),
            showEnd: linked || single || delivered,
            externalDestination: !up && !delivered,
        };
    });
    const sourceOffset = columns.some(({ showSource, hasLocalSource }) => showSource && !hasLocalSource) ? 120 : 0;
    const destinationOffset = columns.some(({ showEnd, externalDestination }) => showEnd && externalDestination) ? 88 : 0;
    const maxDetailLines = Math.max(...columns.flatMap(({ steps }) => steps.map(({ details }) => details.length)));
    // Keep the route arrow halfway between steps clear of the preceding step's details.
    const stepHeight = 94 + maxDetailLines * 28;
    const bottom = (linked ? 214 : 238) + Math.max(2, levels) * stepHeight + sourcePadding + sourceOffset;
    const height = bottom + destinationOffset + 58 + bottomPadding;
    return svg`
        <svg class="topology" viewBox=${`0 0 ${width} ${height}`} role="group" aria-label="Traceflow packet path">
            ${linked ? svg`
                <g transform=${`translate(${width / 2} 30)`}>
                    <circle class="device" r="20" />
                    ${icon('network')}
                    <text x="30" text-anchor="start">Cluster network</text>
                </g>
            ` : nothing}
            ${columns.map(({ node, steps, up, hasLocalSource, delivered, showSource, showEnd, externalDestination }, column) => {
                const offset = column * 420;
                const externalSource = showSource && !hasLocalSource;
                const top = linked ? (up ? 116 : 92) : externalSource ? 168 + sourcePadding : 20;
                const start = linked ? top + 94 : 216 + sourcePadding + sourceOffset;
                const frameBottom = externalDestination ? bottom + 18 : bottom + 48 + bottomPadding;
                const endpointY = externalDestination ? bottom + destinationOffset : bottom;
                const spacing = (bottom - start) / steps.length;
                const points = steps.map((step, i) => {
                    const level = up ? steps.length - i - 1 : i;
                    const x = !linked ? 210 : level === 0 ? 277 : (up ? 184 : 176);
                    return { ...step, x, y: start + level * spacing };
                });
                const first = points[up ? points.length - 1 : 0];
                const last = points[up ? 0 : points.length - 1];
                const endX = !linked ? 210 : up ? 184 : 176;
                const name = node.node || '—';
                // Keep the suffix that distinguishes workers in the same node pool.
                const nodeLabel = name.length > 20 ? name.slice(0, 9) + '…' + name.slice(-10) : name;
                return svg`
                    <g transform=${`translate(${offset} 0)`}>
                        <rect class="frame" x="52" y=${top} width="316" height=${frameBottom - top} rx="7" />
                        <g transform=${`translate(52 ${top})`}>
                            <title>${node.node}</title>
                            <path class="ribbon" d="M0 7Q0 0 7 0H200L180 40H0Z" />
                            <g transform="translate(18 20)">${icon('node')}</g>
                            <text class="node-name" x="36" y="17" text-anchor="start">${nodeLabel}</text>
                            <text x="36" y="32" text-anchor="start" class="muted">Kubernetes Node</text>
                        </g>
                        ${linked ? svg`
                            ${route(width / 2 - offset, 51, first.x, first.y, up ? 'up' : 'down', 72)}
                        ` : showSource ? svg`
                            <g class=${hasLocalSource ? '' : 'unreached'}>
                                ${route(210, 108, first.x, first.y, hasLocalSource ? 'down' : undefined, 162 + sourcePadding + sourceOffset / 2)}
                                ${endpoint(210, 108, source, sourceLines, true)}
                            </g>
                        ` : nothing}
                        ${points.slice(1).map((p, i) => up
                            ? route(p.x, p.y, points[i].x, points[i].y, 'up')
                            : route(points[i].x, points[i].y, p.x, p.y, 'down'))}
                        ${showEnd ? svg`
                            <g class=${!up && !delivered ? 'unreached' : ''}>
                                ${route(last.x, last.y, endX, endpointY, up ? 'up' : !delivered ? undefined : 'down')}
                                ${up
                                    ? endpoint(endX, endpointY, source, sourceLines, true)
                                    : endpoint(endX, endpointY, destination, destinationLines, false)}
                            </g>
                        ` : nothing}
                        ${points.map(({ obs, index, details, x, y }) => {
                            const policy = obs.component === 'NetworkPolicy' || obs.component === 'SpoofGuard';
                            const idX = (up ? 21 : 399) - x;
                            return svg`
                                <g class="step" transform=${`translate(${x} ${y})`} data-action=${obs.action ?? ''}>
                                    <title>${index}. ${obs.component} · ${obs.action ?? 'Unknown'}</title>
                                    <path class="wire leader" d=${`M0 0 H${idX}`} />
                                    <a href=${`#observation-${index}`} aria-label=${`View observation ${index}`}
                                        @click=${(event: Event) => showObservation(event, index, obs.action)}>
                                        <g transform=${`translate(${idX} 0)`}>
                                            <rect class="device" x="-12" y="-12" width="24" height="24" rx="4" />
                                            <text y="4">${index}</text>
                                        </g>
                                    </a>
                                    ${policy ? svg`<rect class="device" x="-46" y="-13" width="92" height="26" rx="4" />`
                                        : svg`<circle class="device" r="18" />`}
                                    ${icon(policy ? 'policy' : obs.component === 'LB' ? 'service' : 'switch')}
                                    <text class="caption" y="-26">${obs.component}</text>
                                    <text class="caption outcome" y="34">${obs.action ?? 'Unknown'}</text>
                                    ${details.length ? svg`
                                        <text class="caption muted" y="48">
                                            ${details.map((line, i) => svg`<tspan x="0" dy=${i ? 14 : 0}>${line}</tspan>`)}
                                        </text>
                                    ` : nothing}
                                </g>
                            `;
                        })}
                    </g>
                `;
            })}
        </svg>
    `;
}

// ── Component ─────────────────────────────────────────────────────────────────

type Proto = 'TCP' | 'UDP' | 'ICMP';
type DstType = 'Pod' | 'Service' | 'IP';

export class AntreaTraceflowPage extends SessionAwarePage {
    static styles = [pageStyles, css`
        main {
            container-type: inline-size;
            --line: var(--antrea-color-border, #314351);
            --accent: var(--antrea-color-border-focus, #0079b8);
            --muted: var(--antrea-color-text-muted, #adbbc4);
        }
        h2, p { margin: 0; }
        h2 { font-size: 1rem; }
        .hint, small { color: var(--muted); }
        .hint { margin-top: .5rem; }
        form.form-stack { max-width: 62rem; margin: 0 auto; width: 100%; align-items: center; }
        .panel {
            padding: 1.25rem;
            border: 1px solid var(--line);
            border-radius: var(--antrea-radius-md, 4px);
            background: var(--antrea-color-bg-surface, #243340);
            min-width: 0;
            overflow-wrap: anywhere;
        }
        .packet { max-width: none; width: min(100%, 36rem); box-sizing: border-box; }
        .fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1rem; }
        details { max-width: 100%; }
        .field-group, input, select { min-width: 0; }
        .field-input, .field-select {
            background-color: transparent;
            border-width: 0 0 1px;
            border-color: var(--muted);
            border-radius: 0;
            padding-left: 0;
        }
        option { background: var(--antrea-color-bg-surface, #243340); }
        .endpoints .panel { max-width: none; }
        .endpoints {
            display: grid;
            grid-template-columns: repeat(2, minmax(0, 1fr));
            gap: 2rem;
            width: 100%;
            position: relative;
            padding-top: 1rem;
        }
        .endpoints::before {
            content: '';
            position: absolute;
            inset: 0 calc(25% - .5rem) auto;
            height: 1rem;
            border: 1px solid var(--muted);
            border-bottom: none;
        }
        .endpoints::after {
            content: '';
            position: absolute;
            top: calc(1rem - 6px);
            right: calc(25% - .5rem - 4px);
            border: 5px solid transparent;
            border-top: 7px solid var(--muted);
        }
        .bar { display: flex; align-items: center; gap: 1rem; flex-wrap: wrap; }
        .btn-group { flex-wrap: wrap; }
        .heading { justify-content: space-between; }
        .options { align-content: center; display: grid; gap: .5rem; }
        summary { cursor: pointer; text-align: center; font-weight: 500; }
        details .fields { margin-top: 1rem; }
        .summary { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 1rem; }
        .summary small { display: block; margin-bottom: .375rem; }
        .path {
            display: grid;
            grid-template-columns: minmax(0, 1fr) auto;
            gap: .5rem;
            background: color-mix(in srgb, var(--antrea-color-bg-surface, #243340) 35%, transparent);
            border-bottom: 2px solid var(--line);
        }
        .viewport { overflow: auto; max-height: 65vh; }
        .drawing { margin: auto; }
        .topology {
            width: 100%;
            display: block;
            margin: auto;
            color: var(--antrea-color-text, #e9ecef);
            font-size: 12px;
            text-anchor: middle;
            fill: currentColor;
            --edge: color-mix(in srgb, var(--muted) 36%, var(--line));
        }
        .frame { fill: var(--antrea-color-bg-surface, #243340); stroke: var(--line); }
        .ribbon { fill: var(--edge); }
        .direction { fill: var(--muted); }
        .wire, .symbol { fill: none; stroke: var(--edge); stroke-width: 1.4; }
        .symbol { stroke: currentColor; stroke-linejoin: round; stroke-linecap: round; }
        .leader { stroke: var(--muted); stroke-dasharray: 1 4; }
        .device { fill: var(--antrea-color-bg-active, #375060); stroke: var(--edge); stroke-width: 1.5; }
        .muted { font-size: 10px; }
        .node-name, .endpoint-label { font-family: monospace; }
        .caption, .endpoint-label {
            paint-order: stroke;
            stroke: var(--antrea-color-bg-surface, #243340);
            stroke-width: 5px;
            stroke-linejoin: round;
        }
        .outcome { fill: var(--muted); font-size: 11px; }
        .unreached .wire { stroke-dasharray: 4 5; }
        .unreached :is(.device, .symbol) { opacity: .55; }
        .path-note { color: var(--muted); margin-top: .5rem; }
        .step a { color: inherit; }
        .step a:is(:hover, :focus-visible) .device { stroke: var(--accent); stroke-width: 2.5; }
        .data-table tr:focus { outline: 2px solid var(--accent); outline-offset: -2px; }
        .step:is([data-action="Dropped"], [data-action="Rejected"]) { --signal: var(--antrea-color-danger, #f54f47); }
        .step[data-action="Delivered"] { --signal: var(--antrea-color-success, #60b515); }
        .step .device { stroke: var(--signal, var(--edge)); }
        .step .outcome { fill: var(--signal, var(--muted)); }
        .zoom { display: grid; align-self: end; gap: .5rem; margin: 0 .75rem 1rem 0; }
        .zoom button {
            width: 2.25rem;
            height: 2.25rem;
            border: 1px solid var(--line);
            border-radius: 4px;
            background: var(--antrea-color-bg-active, #375060);
            color: inherit;
            font-size: 1.25rem;
            cursor: pointer;
        }
        .zoom button:disabled { opacity: .5; cursor: default; }
        .zoom .reset-zoom { font-size: .8rem; }
        .zoom svg { display: block; margin: auto; }
        .action {
            display: inline-block;
            margin-left: auto;
            border: 1px solid var(--muted);
            padding: .15rem .55rem;
            font-size: .75rem;
            border-radius: 1rem;
        }
        .action[data-action="Dropped"], .action[data-action="Rejected"] {
            border-color: var(--antrea-color-danger, #f54f47);
            background: var(--antrea-color-danger-bg, #3b1f1e);
        }
        .action[data-action="Delivered"] {
            border-color: var(--antrea-color-success, #60b515);
            background: var(--antrea-color-success-bg, #1e3a1a);
        }
        .filters { border-top: 1px solid var(--line); margin-bottom: .75rem; }
        .filters button {
            background: transparent;
            color: var(--muted);
            font: inherit;
            padding: .8rem .25rem;
            border: none;
            border-bottom: 3px solid transparent;
            cursor: pointer;
        }
        .filters button[aria-pressed="true"] { color: inherit; border-color: var(--accent); }
        .scroll { overflow-x: auto; }
        .data-table :is(th, td) { padding: .75rem; text-align: left; overflow-wrap: anywhere; }
        .data-table { min-width: 45rem; background: var(--antrea-color-bg-surface, #243340); }
        @media (max-height: 50rem) {
            .form-stack, form .fields { row-gap: .625rem; }
            form .panel { padding-block: .75rem; }
        }
        @container (max-width: 44rem) {
            .summary, .endpoints { grid-template-columns: minmax(0, 1fr); gap: 1rem; }
            .endpoints { padding: 0; }
            .endpoints::before, .endpoints::after { display: none; }
        }
        @container (max-width: 26rem) {
            .fields, .path { grid-template-columns: minmax(0, 1fr); }
            .zoom { display: flex; flex-wrap: wrap; justify-content: center; margin: 0 0 .5rem; }
        }
    `];

    // Form state
    @state() private _srcNs = 'default';
    @state() private _src = '';
    @state() private _proto: Proto = 'TCP';
    @state() private _srcPort = 0;
    @state() private _dstType: DstType = 'Pod';
    @state() private _dstNs = 'default';
    @state() private _dst = '';
    @state() private _dstPort = 80;
    @state() private _tcpFlags = 2;
    @state() private _timeout = 20;
    @state() private _ipv6 = false;
    @state() private _live = false;
    @state() private _droppedOnly = false;

    // Run state
    @state() private _running = false;
    @state() private _resultSpec?: TraceflowSpec;
    @state() private _resultStatus?: TraceflowStatus;
    @state() private _formError = '';

    @state() private _zoom = 1;
    @state() private _filter = 'All';

    private _defaultDstPort(): number {
        if (this._live) return 0;
        if (this._proto === 'TCP') return 80;
        if (this._proto === 'UDP') return 53;
        return 0;
    }

    private _buildSpec(): TraceflowSpec {
        const { _src, _dst, _proto, _srcPort, _dstPort, _tcpFlags, _timeout, _ipv6, _live, _droppedOnly, _srcNs, _dstNs, _dstType } = this;

        // Collect every violated rule instead of throwing on the first one, so the user sees
        // all problems at once (matching the old react-hook-form version's per-field errors)
        // rather than fixing them one at a time via repeated submit attempts.
        const errors: string[] = [];

        // Back up native form validation, which a programmatically dispatched submit event bypasses.
        if (_proto !== 'ICMP') {
            if (_srcPort < 0 || _srcPort > 65535) errors.push('Source port must be between 0 and 65535');
            const minimumDstPort = _live ? 0 : 1;
            if (_dstPort < minimumDstPort || _dstPort > 65535) {
                errors.push(`Destination port must be between ${minimumDstPort} and 65535`);
            }
        }
        if (_tcpFlags < 0 || _tcpFlags > 255) errors.push('TCP flags must be between 0 and 255');
        if (_timeout < 1 || _timeout > 120) errors.push('Request timeout must be between 1 and 120 seconds');

        if (_droppedOnly && !_live) errors.push('Dropped-only requires Live Traffic mode');
        if (!_src && !_live) errors.push('Source is required');
        if (!_dst && !_live) errors.push('Destination is required');
        if (_live && !_src && !_dst) errors.push('At least one of source and destination is required');

        const srcIsIP = isIP(_src);
        if (srcIsIP && !_live) errors.push('Source must be a Pod for a regular Traceflow');
        const hasSourcePod = _src && !srcIsIP;
        const hasDestinationPod = _dst && _dstType === 'Pod';
        if (_live && (_src || _dst) && !hasSourcePod && !hasDestinationPod) {
            errors.push('At least one of source and destination must be a Pod');
        }

        const srcV = ipVersion(_src);
        const dstV = ipVersion(_dst);
        if (srcV && dstV && srcV !== dstV) errors.push('IP version mismatch between source and destination');
        if (srcV === 4 && _ipv6) errors.push("Don't check IPv6 when providing an IPv4 source");
        if (dstV === 4 && _ipv6) errors.push("Don't check IPv6 when providing an IPv4 destination");
        const useIPv6 = dstV === 6 || srcV === 6 || _ipv6;

        let protocol = 0;
        const transportHeader: TraceflowPacket['transportHeader'] = {};
        if (_proto === 'ICMP') {
            protocol = useIPv6 ? 58 : 1;
            transportHeader.icmp = {};
        } else if (_proto === 'TCP') {
            protocol = 6;
            transportHeader.tcp = { flags: _tcpFlags };
            if (_srcPort > 0) transportHeader.tcp.srcPort = _srcPort;
            if (_dstPort > 0) transportHeader.tcp.dstPort = _dstPort;
        } else {
            protocol = 17;
            transportHeader.udp = {};
            if (_srcPort > 0) transportHeader.udp.srcPort = _srcPort;
            if (_dstPort > 0) transportHeader.udp.dstPort = _dstPort;
        }

        const packet: TraceflowPacket = { transportHeader };
        if (useIPv6) packet.ipv6Header = { nextHeader: protocol };
        else packet.ipHeader = { protocol };

        const spec: TraceflowSpec = { source: {}, destination: {} };
        if (_src) {
            if (srcIsIP) spec.source.ip = _src;
            else { spec.source.namespace = _srcNs; spec.source.pod = _src; }
        }
        if (_dstType && _dst) {
            if (_dstType === 'Pod') { spec.destination.namespace = _dstNs; spec.destination.pod = _dst; }
            else if (_dstType === 'Service') { spec.destination.namespace = _dstNs; spec.destination.service = _dst; }
            else {
                if (!isIP(_dst)) errors.push('Invalid destination IP address');
                spec.destination.ip = _dst;
            }
        }
        spec.packet = packet;
        if (_live) spec.liveTraffic = true;
        if (_droppedOnly) spec.droppedOnly = true;
        spec.timeout = _timeout;

        if (errors.length > 0) throw new Error(errors.join('\n'));
        return spec;
    }

    private async _run(spec: TraceflowSpec) {
        try {
            const createResp = await apiFetch('traceflow', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ spec }),
            });
            if (createResp.status !== 202) throw new Error('Expected 202 from traceflow create');
            const location = createResp.headers.get('location');
            if (!location) throw new Error('Missing Location header');
            const statusURL = `${location}/status`;

            let pollResp = createResp;
            // Bounded by both disconnection (user navigated away — stop polling with what may
            // become a stale token, and skip the DELETE below) and a max iteration count (a
            // backstop against a backend that never reports completion; the traceflow's own
            // server-side timeout, up to 120s, would normally end it well before this).
            for (let i = 0; i < 300; i++) {
                if (!this.isConnected) return undefined;
                const retryAfter = pollResp.headers.get('retry-after') ?? '0';
                let wait = parseInt(retryAfter) * 1000;
                if (isNaN(wait) || wait === 0) wait = 100;
                await new Promise(r => setTimeout(r, wait));
                if (!this.isConnected) return undefined;
                pollResp = await apiFetch(statusURL.replace('/api/v1/', ''));
                const done = pollResp.url.endsWith('/result');
                if (done) {
                    if (!this.isConnected) return undefined;
                    // Clean up
                    apiFetch(location.replace('/api/v1/', ''), { method: 'DELETE' })
                        .catch(() => { /* best-effort */ });
                    const tf = await pollResp.json() as TraceflowResult;
                    return tf.status;
                }
            }
            throw new Error('Timed out waiting for the Traceflow result');
        } catch (e) {
            if (this.isSessionExpiredError(e)) {
                this.dispatchSessionExpired();
                return undefined;
            }
            throw e;
        }
    }

    private async _submit(e: Event) {
        e.preventDefault();
        if (this._running) return;
        this._filter = 'All';
        this._zoom = 1;
        this._formError = '';
        this._resultStatus = undefined;
        let spec: TraceflowSpec;
        try {
            spec = this._buildSpec();
        } catch (err) {
            this._formError = err instanceof Error ? err.message : String(err);
            return;
        }
        this._running = true;
        try {
            const status = await this._run(spec);
            if (status) { this._resultSpec = spec; this._resultStatus = status; }
        } catch (err) {
            this._formError = err instanceof Error ? err.message : String(err);
            this.dispatchEvent(new CustomEvent('antrea-error', { detail: { message: this._formError }, bubbles: true, composed: true }));
        } finally {
            this._running = false;
        }
        if (this._resultStatus) {
            await this.updateComplete;
            // Keep text legible on first render. Explicit Fit can zoom out further.
            this._fitToView(.8);
            this.renderRoot.querySelector<HTMLElement>('#traceflow-result-heading')?.focus();
        } else if (this._formError) {
            await this._returnToForm(false);
        }
    }

    private _resetPacket() {
        this._proto = 'TCP';
        this._srcPort = 0;
        this._dstPort = 80;
        this._tcpFlags = 2;
        this._live = this._ipv6 = this._droppedOnly = false;
    }

    private _resetSource() {
        this._srcNs = 'default';
        this._src = '';
    }

    private _resetDestination() {
        this._dstNs = 'default';
        this._dst = '';
        this._dstType = 'Pod';
    }

    private _reset() {
        this._resetPacket();
        this._resetSource();
        this._resetDestination();
        this._timeout = 20;
        this._formError = '';
        this._resultSpec = undefined; this._resultStatus = undefined;
    }

    private async _returnToForm(reset: boolean) {
        if (reset) this._reset();
        else this._resultStatus = undefined;
        await this.updateComplete;
        this.renderRoot.querySelector<HTMLInputElement>('#src')?.focus();
    }

    private _submitOnEnter(event: KeyboardEvent) {
        const input = event.target;
        if (event.key !== 'Enter' || event.isComposing || !(input instanceof HTMLInputElement)
            || (input.type !== 'text' && input.type !== 'number')) return;
        event.preventDefault();
        input.form?.requestSubmit();
    }

    private _revealInvalidSetting(event: Event) {
        const details = (event.target as HTMLInputElement).closest('details');
        if (details) details.open = true;
    }

    private _onProtoChange(e: Event) {
        this._proto = (e.target as HTMLSelectElement).value as Proto;
        this._dstPort = this._defaultDstPort();
        this._tcpFlags = this._proto === 'TCP' && !this._live ? 2 : 0;
    }

    private _onLiveChange(e: Event) {
        this._live = (e.target as HTMLInputElement).checked;
        if (!this._live) this._droppedOnly = false;
        this._dstPort = this._defaultDstPort();
        this._tcpFlags = this._proto === 'TCP' && !this._live ? 2 : 0;
    }

    private async _showObservation(event: Event, index: number, action?: string) {
        event.preventDefault();
        if (this._filter !== 'All' && this._filter !== action) {
            this._filter = 'All';
            await this.updateComplete;
        }
        const row = this.renderRoot.querySelector<HTMLElement>(`#observation-${index}`);
        row?.focus();
    }

    private _fitToView(minZoom = 0) {
        const viewport = this.renderRoot.querySelector<HTMLElement>('.viewport');
        const graph = viewport?.querySelector<SVGSVGElement>('.topology');
        if (!viewport?.clientWidth || !graph) return;

        const { width, height } = graph.viewBox.baseVal;
        const availableWidth = viewport.clientWidth;
        // clientHeight shrinks with the content. Use the CSS height limit so
        // fitting again after a resize can grow the graph back to its natural size.
        const availableHeight = parseFloat(getComputedStyle(viewport).maxHeight);
        if (!(availableHeight > 0) || width <= 0 || height <= 0) return;

        this._zoom = Math.max(minZoom, Math.min(1, availableWidth / width, availableHeight / height));
        viewport.scrollTop = 0;
        viewport.scrollLeft = 0;
    }

    private _renderResult(spec: TraceflowSpec, status: TraceflowStatus) {
        const { phase, reason, startTime, capturedPacket } = status;
        const results = [...(status.results ?? [])].sort((a, b) => Number(isSender(b)) - Number(isSender(a)));
        let index = 0;
        const nodes = results.map(result => ({
            ...result,
            steps: (result.observations ?? []).map(obs => ({ obs, index: ++index })),
        })).filter(node => node.steps.length);
        const rows = nodes.flatMap(node => node.steps.map(step => ({ ...step, node })));
        const [sender, receiver] = nodes;
        const lastObservation = (node: TraceNode) => node.steps[node.steps.length - 1].obs;
        const linked = nodes.length === 2 && sender.node !== receiver.node && isSender(sender) && !isSender(receiver)
            && lastObservation(sender).component === 'Forwarding' && lastObservation(sender).action === 'Forwarded'
            && receiver.steps[0].obs.component === 'Forwarding' && receiver.steps[0].obs.action === 'Received';
        const dashed = nodes.length === 1
            ? !isSender(sender) || lastObservation(sender).action !== 'Delivered'
            : linked && lastObservation(receiver).action !== 'Delivered';
        const filters = ['All', 'Delivered', 'Dropped', 'Rejected'];
        const matches = (filter: string) => rows.filter(({ obs }) => filter === 'All' || obs.action === filter);
        const graphWidth = nodes.length * 420 * this._zoom;
        // A hairpin packet can be captured after source NAT.
        const srcPodIP = rows.find(({ obs }) => obs.srcPodIP)?.obs.srcPodIP;
        const source = endpointLabel(spec.source, srcPodIP ?? capturedPacket?.srcIP);
        const observedPod = rows.find(({ obs }) => obs.pod)?.obs.pod;
        const visible = matches(this._filter);
        const transport = spec.packet?.transportHeader;
        const ports = transport?.tcp ?? transport?.udp;
        const captured = capturedPacket?.transportHeader;
        const capturedPorts = captured?.tcp ?? captured?.udp;
        const srcPort = capturedPorts?.srcPort || ports?.srcPort || '*';
        // Keep the port consistent with the original endpoint shown in the summary.
        const translatedDstIP = rows.find(({ obs }) => obs.translatedDstIP)?.obs.translatedDstIP;
        const observedDstIP = translatedDstIP ?? capturedPacket?.dstIP;
        const canonicalIP = (ip: string) => isIPv6(ip) && !ip.includes('%') ? new URL(`http://[${ip}]`).hostname : ip;
        const translatedDestination = !!spec.destination.service
            || !!(spec.destination.ip && observedDstIP && canonicalIP(spec.destination.ip) !== canonicalIP(observedDstIP));
        const dstPort = (!translatedDestination && capturedPorts?.dstPort) || ports?.dstPort || '*';
        const destination = endpointLabel(spec.destination, observedDstIP, observedPod);
        const delivered = nodes.some(node => lastObservation(node).action === 'Delivered');
        // The summary shows the requested endpoint. After DNAT the path ends at the backend.
        const backendIP = translatedDstIP ?? (delivered || spec.destination.ip ? capturedPacket?.dstIP : undefined);
        const backend = observedPod || backendIP ? endpointLabel({}, backendIP, observedPod) : undefined;
        const graphDestination = translatedDestination
            ? backend ?? (delivered ? 'Service backend' : destination)
            : destination;
        let failureReason = reason;
        if (spec.liveTraffic && reason === 'Traceflow timeout') {
            failureReason = rows.length || capturedPacket
                ? 'The trace timed out before completing.'
                : 'No matching traffic was observed before the trace timed out.';
        }
        return html`
            <main class="page-layout">
                <div class="bar heading">
                    <h1 id="traceflow-result-heading" class="page-title" tabindex="-1">Traceflow</h1>
                    ${startTime ? html`<time datetime=${startTime}>${new Date(startTime).toLocaleString()}</time>` : nothing}
                    <div class="btn-group">
                        <antrea-button @click=${this._submit}>Retrace</antrea-button>
                        <antrea-button action="outline" @click=${() => this._returnToForm(false)}>Edit</antrea-button>
                        <antrea-button action="outline" @click=${() => this._returnToForm(true)}>New Trace</antrea-button>
                    </div>
                </div>
                <div class="panel summary">
                    <div><small>Packet</small>
                        ${spec.liveTraffic ? 'Live' : 'Injected'}${spec.droppedOnly ? ' (dropped only)' : ''}
                        · ${spec.packet?.ipv6Header ? 'IPv6' : 'IPv4'} · ${this._proto}
                        ${ports ? html`${srcPort} → ${dstPort}` : nothing}
                    </div>
                    <div><small>Source</small>${source}</div>
                    <div><small>Destination</small>${destination}</div>
                </div>
                ${phase === 'Failed' ? html`<antrea-alert status="danger">Traceflow Failed · ${failureReason}</antrea-alert>`
                    : phase !== 'Succeeded' ? html`<p>Traceflow status: ${phase}</p>` : nothing}
                ${nodes.length ? html`
                    <section class="path" aria-label="Packet path">
                        <div class="viewport" tabindex="0" role="region" aria-label="Scrollable packet path">
                            <div class="drawing" style=${`width: ${graphWidth}px`}>
                                ${topology(nodes, source, graphDestination, linked, (event, index, action) =>
                                    this._showObservation(event, index, action))}
                            </div>
                        </div>
                        <div class="zoom" role="group" aria-label="Packet path controls">
                            <button type="button" aria-label="Zoom in" title="Zoom in" ?disabled=${this._zoom >= 2}
                                @click=${() => { this._zoom = Math.min(2, this._zoom + .25); }}>+</button>
                            <button type="button" aria-label="Zoom out" title="Zoom out" ?disabled=${this._zoom <= .5}
                                @click=${() => { this._zoom = Math.max(.5, this._zoom - .25); }}>−</button>
                            <button type="button" aria-label="Fit to view" title="Fit to view" @click=${() => this._fitToView()}>
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                                    stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                    <path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/>
                                    <rect x="9" y="9" width="6" height="6"/>
                                </svg>
                            </button>
                            <button type="button" class="reset-zoom" aria-label="Reset zoom" title="Actual size"
                                @click=${() => { this._zoom = 1; }}>1:1</button>
                        </div>
                    </section>
                    ${dashed ? html`<p class="path-note">Dashed paths indicate unobserved segments.</p>` : nothing}
                ` : nothing}
                <section>
                    <div class="bar filters">
                        <h2>Observations</h2>
                        ${filters.map(filter => html`
                            <button aria-pressed=${this._filter === filter} @click=${() => { this._filter = filter; }}>
                                ${filter} (${matches(filter).length})
                            </button>
                        `)}
                    </div>
                    <div class="scroll" tabindex="0" role="region" aria-label="Scrollable observations">
                        <table class="data-table" aria-label="Traceflow observations">
                            <thead><tr>
                                <th>#</th><th>Action</th><th>Node</th><th>Component</th><th>Node time</th><th>Details</th>
                            </tr></thead>
                            <tbody>
                                ${visible.map(({ index, node, obs }) => html`
                                    <tr id=${`observation-${index}`} tabindex="-1">
                                        <td>${index}</td>
                                        <td>${obs.action
                                            ? html`<span class="action" data-action=${obs.action}>${obs.action}</span>`
                                            : '—'}</td>
                                        <td>${node.node || '—'}</td>
                                        <td>${obs.component || '—'}<br><small>${obs.componentInfo}</small></td>
                                        <td>${node.timestamp ? new Date(node.timestamp * 1000).toLocaleTimeString() : '—'}</td>
                                        <td>${observationDetails(obs).map(([label, value]) => html`
                                            <div><small>${label}</small> ${value}</div>
                                        `)}</td>
                                    </tr>
                                `)}
                                ${visible.length ? nothing : html`
                                    <tr><td colspan="6">${rows.length ? 'No matching observations.' : 'No observations reported.'}</td></tr>
                                `}
                            </tbody>
                        </table>
                    </div>
                </section>
            </main>
        `;
    }

    override render() {
        if (this._resultSpec && this._resultStatus) return this._renderResult(this._resultSpec, this._resultStatus);
        const showPorts = this._proto !== 'ICMP';
        const showTcpFlags = this._proto === 'TCP' && !this._live;
        const dstPortRequired = !this._live && showPorts;
        const sourceIP = this._live && isIP(this._src);

        return html`
            <main class="page-layout">
                <div>
                    <h1 class="page-title">Traceflow</h1>
                    <p class="hint">Trace a packet through your cluster to see where Antrea forwards, delivers or drops it.</p>
                </div>
                ${this._formError ? html`
                    <antrea-alert status="danger">
                        ${this._formError.split('\n').map(line => html`<div>${line}</div>`)}
                    </antrea-alert>
                ` : nothing}
                ${this._running ? html`
                    <antrea-alert status="loading">
                        ${this._live ? `Waiting for matching traffic, up to ${this._timeout} s…` : 'Running Traceflow…'}
                    </antrea-alert>
                ` : html`
                    <form class="form-stack" @submit=${this._submit} @keydown=${this._submitOnEnter}>
                        <section class="packet panel form-stack">
                            <div class="bar heading">
                                <h2>Packet Information</h2>
                                <antrea-button action="flat" @click=${this._resetPacket}>Reset</antrea-button>
                            </div>
                            <div class="fields">
                                <div class="field-group">
                                    <label class="field-label" for="protocol">Protocol</label>
                                    <select id="protocol" class="field-select" .value=${this._proto} @change=${this._onProtoChange}>
                                        <option value="TCP" ?selected=${this._proto === 'TCP'}>TCP</option>
                                        <option value="UDP" ?selected=${this._proto === 'UDP'}>UDP</option>
                                        <option value="ICMP" ?selected=${this._proto === 'ICMP'}>ICMP</option>
                                    </select>
                                </div>
                                <div class="options">
                                    <label class="checkbox-label">
                                        <input type="checkbox" .checked=${this._ipv6}
                                            @change=${(e: Event) => { this._ipv6 = (e.target as HTMLInputElement).checked; }} />
                                        Use IPv6
                                    </label>
                                    <label class="checkbox-label">
                                        <input type="checkbox" .checked=${this._live} @change=${this._onLiveChange} />
                                        Live Traffic
                                    </label>
                                    ${this._live ? html`
                                        <label class="checkbox-label">
                                            <input type="checkbox" .checked=${this._droppedOnly}
                                                @change=${(e: Event) => { this._droppedOnly = (e.target as HTMLInputElement).checked; }} />
                                            Dropped Traffic Only
                                        </label>
                                    ` : nothing}
                                </div>
                                ${showPorts ? html`
                                    <div class="field-group">
                                        <label class="field-label" for="src-port">Source Port</label>
                                        <input id="src-port" class="field-input" type="number" min="0" max="65535"
                                            .value=${this._srcPort.toString()}
                                            @input=${(e: Event) => { this._srcPort = (e.target as HTMLInputElement).valueAsNumber || 0; }} />
                                        <span class="field-hint">${this._live ? 'use 0 to match any port' : 'use 0 for arbitrary port'}</span>
                                    </div>
                                    <div class="field-group">
                                        <label class="field-label" for="dst-port">
                                            Destination Port${dstPortRequired ? ' *' : ''}
                                        </label>
                                        <input id="dst-port" class="field-input" type="number"
                                            min=${dstPortRequired ? 1 : 0} max="65535" ?required=${dstPortRequired}
                                            .value=${this._dstPort.toString()}
                                            @input=${(e: Event) => { this._dstPort = (e.target as HTMLInputElement).valueAsNumber || 0; }} />
                                        ${this._live ? html`<span class="field-hint">use 0 to match any port</span>` : nothing}
                                    </div>
                                ` : nothing}
                            </div>
                        </section>
                        <div class="endpoints">
                            <section class="panel form-stack">
                                <div class="bar heading">
                                    <h2>Source</h2>
                                    <antrea-button action="flat" @click=${this._resetSource}>Reset</antrea-button>
                                </div>
                                <div class="field-group">
                                    <span class="field-label">Source Type</span>
                                    <span>${this._live ? 'Pod or IP address' : 'Pod'}</span>
                                </div>
                                ${!sourceIP ? html`
                                    <div class="field-group">
                                        <label class="field-label" for="src-ns">Source Namespace</label>
                                        <input id="src-ns" class="field-input" .value=${this._srcNs} @input=${(e: Event) => { this._srcNs = (e.target as HTMLInputElement).value; }} />
                                    </div>
                                ` : nothing}
                                <div class="field-group">
                                    <label class="field-label" for="src">Source${this._live ? '' : ' *'}</label>
                                    <input id="src" class="field-input" aria-required=${!this._live} .value=${this._src}
                                        placeholder=${this._live ? 'Pod name or IP address' : 'Pod name'}
                                        @input=${(e: Event) => { this._src = (e.target as HTMLInputElement).value; }} />
                                </div>
                            </section>
                            <section class="panel form-stack">
                                <div class="bar heading">
                                    <h2>Destination</h2>
                                    <antrea-button action="flat" @click=${this._resetDestination}>Reset</antrea-button>
                                </div>
                                <div class="field-group">
                                    <span class="field-label">Destination Type</span>
                                    <div class="radio-group">
                                        ${(['Pod', 'Service', 'IP'] as DstType[]).map(t => html`
                                            <label class="radio-label">
                                                <input type="radio" name="dst-type" value=${t}
                                                    .checked=${this._dstType === t}
                                                    @change=${() => { this._dstType = t; }} />
                                                ${t}
                                            </label>
                                        `)}
                                    </div>
                                </div>
                                ${this._dstType !== 'IP' ? html`
                                    <div class="field-group">
                                        <label class="field-label" for="dst-ns">Destination Namespace</label>
                                        <input id="dst-ns" class="field-input" .value=${this._dstNs}
                                            @input=${(e: Event) => { this._dstNs = (e.target as HTMLInputElement).value; }} />
                                    </div>
                                ` : nothing}
                                <div class="field-group">
                                    <label class="field-label" for="dst">Destination${this._live ? '' : ' *'}</label>
                                    <input id="dst" class="field-input" aria-required=${!this._live} .value=${this._dst}
                                        placeholder=${this._dstType === 'IP' ? 'IP address' : this._dstType + ' name'}
                                        @input=${(e: Event) => { this._dst = (e.target as HTMLInputElement).value; }} />
                                </div>
                            </section>
                        </div>
                        <details>
                            <summary>Advanced Settings</summary>
                            <div class="fields">
                                ${showTcpFlags ? html`
                                    <div class="field-group">
                                        <label class="field-label" for="tcp-flags">TCP Flags</label>
                                        <input id="tcp-flags" class="field-input" type="number" min="0" max="255"
                                            @invalid=${this._revealInvalidSetting}
                                            .value=${this._tcpFlags.toString()}
                                            @input=${(e: Event) => { this._tcpFlags = (e.target as HTMLInputElement).valueAsNumber || 0; }} />
                                        <span class="field-hint">use 2 for SYN flag</span>
                                    </div>
                                ` : nothing}

                                <div class="field-group">
                                    <label class="field-label" for="timeout">Request Timeout (s)</label>
                                    <input id="timeout" class="field-input" type="number" min="1" max="120"
                                        @invalid=${this._revealInvalidSetting}
                                        .value=${this._timeout.toString()}
                                        @input=${(e: Event) => { this._timeout = (e.target as HTMLInputElement).valueAsNumber || 20; }} />
                                </div>
                            </div>
                        </details>
                        <div class="btn-group">
                            <antrea-button type="submit">Run Traceflow</antrea-button>
                            <antrea-button action="outline" @click=${this._reset}>Reset All</antrea-button>
                        </div>
                    </form>
                `}
            </main>
        `;
    }
}

customElements.define('antrea-traceflow-page', AntreaTraceflowPage);

declare global {
    interface HTMLElementTagNameMap { 'antrea-traceflow-page': AntreaTraceflowPage; }
}
