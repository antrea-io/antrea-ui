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

import { html, css, nothing, svg } from 'lit';
import type { TemplateResult } from 'lit';
import { state, query, property } from 'lit/decorators.js';
import * as d3 from 'd3';
import { busiestMapEdges } from '../lib/service-map-edges.js';
import {
    captureMapDrop, clusterMapNodes, nodeBounds, pinMapNodes, reconcileMapNodes, restoreMapPositions,
    seedNamespaceTransition, separateAfterMapDrops, separateFromNamespaces,
} from '../lib/service-map-layout.js';
import type { MapDrop, NamespaceSeparation } from '../lib/service-map-layout.js';
import { loadNodeCardItems, type NodeCardProvider, type NodeSelection } from '../lib/node-card.js';
import { pageStyles, pickerStyles } from '../lib/styles.js';
import { SCOPE_ALL, scopeToValue, valueToScope } from '../lib/namespace-scope.js';
import { createNamespaceScope } from '../lib/namespace-scope-controller.js';
import type { NamespaceScopeHandle, NamespaceScopeState } from '../lib/namespace-scope-controller.js';
import { GATE_FLOWS_WATCH, GATE_FLOWS_LIST } from '../lib/access-api.js';
import type { ScopeSelectDetail } from '../antrea-namespace-picker.js';
import { SessionAwarePage } from '../lib/session-aware-page.js';
import { FlowStore, FlowEntry, FlowVerdict, rateWindowMs, entryBitRate } from '../lib/flow-store.js';
import { SeenNames } from '../lib/seen-names.js';
import {
    FlowType,
    NetworkPolicyRuleAction,
    flowTypeLabel,
    getProtocolName,
    formatPolicyInfo,
    formatBytes,
    destinationK8sServiceFilterKey,
    endpointView,
    destinationServiceView,
    endpointRedacted,
} from '../lib/flow-types.js';
import type { Flow } from '../lib/flow-types.js';
import type { EndpointView } from '../lib/flow-types.js';
import {
    FlowStreamClient,
    FlowStreamFilter,
    FlowPeerFilter,
    FlowStreamScope,
    FlowQuery,
    FlowQueryStateDetail,
    FLOW_QUERY_STATE_EVENT,
    FlowFilterDirection,
    FlowTypeName,
    NetworkPolicyOutcome,
    restrictedPolicyOutcomes,
    streamFilterKey,
} from '../lib/flow-stream.js';
import {
    mayNameNamespace, isValidNamespaceName, SELECTOR_PAGE_SIZE,
} from '../lib/namespace-access.js';
import type { NamespaceAccess, ScopeNote } from '../lib/namespace-access.js';
import '../antrea-button';
import '../antrea-alert';
import '../antrea-namespace-picker';

// ── Graph types & helpers ────────────────────────────────────────────────────

/**
 * Detail payload for the `antrea-edge-selected` event, dispatched whenever the
 * selected edge in the service map changes (or is cleared, as `null`). Also
 * passed to each registered `edgeExtraRenderers` function so plugins can
 * render content into the edge details card keyed off the selection. See
 * `@antrea/ui-plugin-sdk`'s `registerEdgeExtraRenderer`.
 */
export interface EdgeSelection {
    source: string;
    target: string;
    /** Endpoint IDs are opaque; namespace aggregates use `namespace:<name>`. */
    sourceKind?: NodeKind;
    targetKind?: NodeKind;
    destPorts: string;
    ingressPolicyNames: string[];
    egressPolicyNames: string[];
    protected: boolean;
}

/** A function a plugin registers (via `@antrea/ui-plugin-sdk`'s `registerEdgeExtraRenderer`)
 * to render extra content into the edge details card. Returns `null` to render nothing for
 * this selection. */
export type EdgeExtraRenderer = (selection: EdgeSelection) => Node | null;

/** A single column of the flow list table. `render` may return a Lit template as well as a
 * string — the built-in endpoint columns do, for an endpoint shown by name (its address goes on a
 * second line) as well as to mark a withheld cell — so a plugin returning a plain string keeps
 * working unchanged. */
export interface FlowTableColumn {
    key: string;
    label: string;
    render(entry: FlowEntry): string | TemplateResult;
}

/** A function a plugin registers (via `@antrea/ui-plugin-sdk`'s
 * `registerFlowTableColumnsProcessor`) to insert, remove, update, or reorder flow list table
 * columns — modeled on Headlamp's `registerResourceTableColumnsProcessor`. */
export type FlowTableColumnsProcessor = (columns: FlowTableColumn[]) => FlowTableColumn[];

// Where the RBAC a user needs for flows is documented, for the messages that tell them they lack it.
const FLOW_AUTHORIZATION_DOCS_URL =
    'https://github.com/antrea-io/antrea-ui/blob/main/docs/authentication.md#flow-data-is-per-user';
const flowAuthorizationDocsLink = () => html`(see <a href=${FLOW_AUTHORIZATION_DOCS_URL} target="_blank" rel="noopener noreferrer">the authorization docs</a>)`;

const FLOW_VISIBILITY_FORBIDDEN_MESSAGE = (follow = true) => html`${
    'You are not authorized to observe flows in this scope. The flow source authorizes each ' +
    `request with Kubernetes RBAC, against the "flows" resource in API group ` +
    `observability.antrea.io, with the "${follow ? 'watch' : 'list'}" verb`} ${flowAuthorizationDocsLink()}.`;

// The scope parameter, events and URL helpers are shared by every Namespace-aware page (see
// lib/namespace-scope.ts). The stream's own backend parameters (`observedNamespace` and
// `clusterWide`, see flow-stream.ts) stay as they are.

// Shown when no scope is selected. The page opens no stream at all in that state: the Flow
// Aggregator requires every stream to name exactly one scope, and defaulting to cluster-wide
// would ask for a grant most users do not hold.
const SELECT_SCOPE_MESSAGE =
    'Select a namespace to observe. Flows are authorized per namespace, so a stream has to name ' +
    'the one namespace — or the whole cluster — it observes.';

// Shown once the namespace list has resolved and turned out to be empty: a real answer, not a
// failure, so it is an explanation rather than an error toast.
const NO_OBSERVABLE_NAMESPACES_MESSAGE = (follow = true) => html`${
    `You are not authorized to observe flows in any namespace. Flow visibility needs "${follow ? 'watch' : 'list'}" on ` +
    'the "flows" resource in API group observability.antrea.io, in the namespace you want to ' +
    'observe'} ${flowAuthorizationDocsLink()}.`;

// Shown when the namespaces are empty, not known or cut: the access summary could not be fetched,
// it named none (a webhook authorizer may still grant one), it said "*" (the caller may list
// namespaces) and listing them failed, or listing stopped at its safeguard. A namespace's absence
// from the selector is then no proof the user cannot observe flows in it, so this says what to do
// instead. It is deliberately not shown merely because the candidates were derived from
// RoleBindings: that derivation is exhaustive for RBAC, since group subjects are resolved against
// the caller's own groups (matchesSubject) and the bindings are read with antrea-ui's credential
// rather than the caller's. Neither group membership nor a namespace the caller cannot list is a
// gap; do not "fix" either, and do not widen this note to cover them.
//
// The escape hatch is real: a scope from the URL is used whether or not it is listed, because the
// flow source authorizes the stream either way.
const UNKNOWN_NAMESPACES_NOTE =
    'The selector has no complete list of namespaces to offer: it is empty, could not be loaded, ' +
    'or was cut short. Use the "Namespace not listed" box to name one directly.';

// Said on the two controls that match on an identity the Flow tier clears. Not a limitation to
// engineer around: filters run on the redacted record, which is also what stops them being an
// existence oracle - guessing a hidden workload's name returns the same empty result as guessing
// wrong.
const IDENTIFIED_ONLY_HINT = 'Matches identified endpoints only.';

// Said in the Namespaces menu, which is built from the flows received since the scope was selected
// rather than from a cluster-wide list, so it fills in as they arrive.
const NAMESPACES_HINT = 'Namespaces seen in flows in this scope.';

// Said in a filter menu that has nothing to offer because no name of its kind was seen in this
// scope, rather than because the pending Endpoint narrows them away. The menus only offer names
// seen in flows, and
// the applied filters decide which flows arrive, so a menu can stay empty because of them: a scope
// selected with filters applied starts with no names but those of the filtered flows.
const NONE_SEEN_HINT = 'None seen in this scope yet.';
const NONE_SEEN_FILTERED_HINT = 'None seen in this scope yet. The applied filters limit the flows received: Reset may show more.';

// Said on the Endpoint group. The Flow Aggregator matches these filters against a single endpoint
// of a flow, so a Namespace and a Pod name, for example, select one Pod rather than a flow between
// a Pod and some endpoint in that Namespace. Grouping them is what tells them apart from the scope,
// which is also a Namespace but says whose traffic is shown.
const ENDPOINT_HINT = 'These filters all match the same endpoint of a flow: its source, its destination, or either one.';

const POLICY_OUTCOMES: { value: NetworkPolicyOutcome; label: string; edgeRole: EdgeRole; hint: string }[] = [
    { value: 'allowed', label: 'Allowed', edgeRole: 'allow', hint: 'A rule allowed the flow and neither side recorded a Drop or Reject.' },
    { value: 'denied', label: 'Denied', edgeRole: 'drop', hint: 'An ingress or egress rule dropped or rejected the flow.' },
    { value: 'unprotected', label: 'Unprotected', edgeRole: 'default', hint: 'Neither ingress nor egress recorded a rule for this flow.' },
];

// Said on whichever of the two controls is held back: a Service is only ever the destination of a
// flow, so the Flow Aggregator rejects a Service filter with the endpoint filters on the source.
// Holding one control back while the other is set keeps the page from offering a request that can
// only fail.
const SERVICES_UNDER_SOURCE_HINT = 'A Service is always the destination of a flow: not available while the endpoint is the source.';
const SOURCE_WITH_SERVICES_HINT = 'A Service is always the destination of a flow: Source is not available while a Service is selected.';

const NARROW_QUERY_HINT = 'Narrow the query with filters or a shorter time window.';

const WELL_KNOWN_APP_LABELS = ['app.kubernetes.io/name', 'app.kubernetes.io/instance', 'app', 'k8s-app', 'name'];

/**
 * The options a filter menu shows for a search: every selected option first, so that it can be
 * unticked whatever is typed, then the first SELECTOR_PAGE_SIZE others that match, in the order
 * given (alphabetical, see the menus' getters). It searches like the scope picker does: by name
 * prefix, ignoring case and surrounding spaces. A Service, shown as namespace/name, also matches
 * by its name alone.
 */
export function searchFilterOptions(options: string[], selected: string[], query: string): { items: string[], more: boolean } {
    const q = query.trim().toLowerCase();
    const matches = (option: string) => {
        const o = option.toLowerCase();
        return o.startsWith(q) || (o.includes('/') && o.slice(o.indexOf('/') + 1).startsWith(q));
    };
    const others = options.filter(o => !selected.includes(o) && matches(o));
    return {
        items: [...options.filter(o => selected.includes(o)), ...others.slice(0, SELECTOR_PAGE_SIZE)],
        more: others.length > SELECTOR_PAGE_SIZE,
    };
}

/** What a filter menu makes of a name typed in its search box: the value it would select, or why
 * there is none. */
export interface TypedName { value?: string; error?: string }

// What Kubernetes accepts as a Pod name (IsDNS1123Subdomain): at most 253 characters, with no
// limit on the parts between dots, unlike the 63 characters of a namespace name.
const DNS1123_SUBDOMAIN = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;

function isValidPodName(name: string): boolean {
    return name.length <= 253 && DNS1123_SUBDOMAIN.test(name);
}

export function typedNamespace(text: string): TypedName {
    return isValidNamespaceName(text) ? { value: text } : { error: 'Not a valid namespace name' };
}

export function typedPod(text: string): TypedName {
    return isValidPodName(text) ? { value: text } : { error: 'Not a valid Pod name' };
}

/**
 * A typed Service is namespace/name, or a bare name when a single namespace is observed, which
 * then supplies the namespace: the Service is shown and selected as namespace/name either way,
 * so the namespace it was given is never a surprise. Under All Namespaces a bare name has no
 * namespace to default to. The Flow Aggregator would also take a bare name, as a Service of that
 * name in any namespace, but that rarely means anything to a user, so the page never sends one.
 */
export function typedService(text: string, observedNs: string): TypedName {
    const slash = text.indexOf('/');
    if (slash < 0) {
        if (!observedNs) return { error: 'Type namespace/name to add a Service' };
        text = `${observedNs}/${text}`;
    }
    const [namespace, name, ...rest] = text.split('/');
    // A Service name is an RFC 1035 label, which isValidNamespaceName (RFC 1123) only loosens by
    // allowing a leading digit: close enough for a filter, which names nothing it can harm.
    return rest.length === 0 && isValidNamespaceName(namespace) && isValidNamespaceName(name)
        ? { value: text } : { error: 'Not a valid Service: type namespace/name' };
}

function getWorkloadName(ns: string, pod: string, labels?: Record<string, string>): string {
    if (labels) {
        for (const l of WELL_KNOWN_APP_LABELS) {
            if (labels[l]) return `${ns}/${labels[l]}`;
        }
    }
    return `${ns}/${pod.replace(/-[a-z0-9]{5,10}(-[a-z0-9]{5})?$/, '')}`;
}
function workloadShortName(id: string): string { return id.split('/').pop() ?? id; }

/**
 * What a node stands for. A boolean `isExternal` could not express the two collapsed forms, and
 * everything that branches on this has to handle each kind: `nodeHalfSize`, `nodeBoundary`,
 * `nodeCollideRadius`, the node-rendering branch and the three hull-membership filters. Missing
 * one is a layout bug, not a visual nit.
 *
 * - `namespace`         — an expandable aggregate of identified workloads and Services.
 * - `workload`          — a workload in this cluster, identified, or a destination's Service.
 *                         A Service node says nothing of the endpoint behind it, which can
 *                         be withheld or outside the Pod network.
 * - `external`          — an aggregate of peers outside the cluster. Nothing about the peers
 *                         themselves was withheld: there was never a Kubernetes identity to
 *                         withhold. A Service in front of one can be withheld, which only the
 *                         Flow List marks, as for any destination.
 * - `undisclosedNamespace` — a namespace whose name survived redaction but whose contents did
 *                         not. Rendered as an empty namespace hull, because in this map's
 *                         grammar a dashed outline is a namespace and a rounded rect is a
 *                         workload, so a box labelled `ns-c` would read as a workload called
 *                         `ns-c`.
 * - `undisclosed`       — a peer inside the cluster whose namespace was cleared too, which
 *                         happens only for the destination of a denied connection. One per
 *                         identified counterpart workload, never one shared node: a shared node
 *                         would assert that every denied flow reaching it went to the same place,
 *                         which is false and unknowable, and a force layout would pull the one
 *                         thing nobody can see into the centre of the graph.
 */
export type NodeKind = 'namespace' | 'workload' | 'external' | 'undisclosedNamespace' | 'undisclosed';

interface WorkloadNode {
    id: string;
    shortName: string;
    namespace: string;
    kind: NodeKind;
    /** The second line of the label. The namespace for a workload, and for a collapsed form the
     * distinct peer addresses behind it - a count that leaks nothing, since those addresses are
     * already in the records the client holds (addresses are kept at the Flow tier). */
    detail: string;
    /** Whether every end that produced this node was a destination Service, and none was a
     * workload: it was never the source of a flow, nor a destination reached without a Service.
     * Such a node stands for the Service alone and is drawn in its own shape. A Service whose
     * name matches a workload that does appear is one node, and so is not service-only. */
    serviceOnly: boolean;
    /** Distinct peer addresses collapsed into this node, which `detail` is derived from once the
     * graph is complete. Deliberately not a workload or Pod count: it is a lower bound, it
     * over-counts a Pod that restarted with a new address, and for a host-network Pod it is a
     * Node address. */
    addresses?: Set<string>;
    internal?: { connections: number; denied: number; unprotected: number; bytes: number; estimated?: boolean; historicalDenial?: boolean };
}
function nodeToSelection(node: D3Node): NodeSelection {
    switch (node.kind) {
        case 'workload':
            return node.serviceOnly
                ? { kind: 'service', name: node.shortName, namespace: node.namespace }
                : { kind: 'workload', label: node.shortName, namespace: node.namespace || undefined };
        case 'namespace':
        case 'undisclosedNamespace': return { kind: node.kind, namespace: node.namespace };
        default: return { kind: node.kind };
    }
}

/** The noun a node card's header puts before the node's name. */
function nodeKindLabel(node: NodeSelection): string {
    switch (node.kind) {
        case 'namespace':
        case 'undisclosedNamespace': return 'Namespace';
        case 'service': return 'Service';
        case 'workload': return 'Workload';
        default: return '';
    }
}

// Client rects include ancestor CSS scaling, while client and offset dimensions are in local CSS pixels.
function axisScale(visualSize: number, layoutSize: number): number {
    return layoutSize && visualSize ? visualSize / layoutSize : 1;
}

function clippingAncestors(container: Element | null) {
    const clips = /^(auto|scroll|overlay|hidden|clip)$/;
    const ancestors: { element: Element; clipsX: boolean; clipsY: boolean }[] = [];
    for (let element = container; element && element !== document.documentElement;) {
        const style = getComputedStyle(element);
        const clipsX = clips.test(style.overflowX || style.overflow);
        const clipsY = clips.test(style.overflowY || style.overflow);
        if (clipsX || clipsY) ancestors.push({ element, clipsX, clipsY });
        const root = element.getRootNode();
        element = element.assignedSlot ?? element.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
    }
    return ancestors;
}

function visibleMapBounds(map: DOMRect, clipping: ReturnType<typeof clippingAncestors>) {
    let left = Math.max(map.left, 0);
    let top = Math.max(map.top, 0);
    let right = Math.min(map.right, window.innerWidth);
    let bottom = Math.min(map.bottom, window.innerHeight);
    for (const { element, clipsX, clipsY } of clipping) {
        const rect = element.getBoundingClientRect();
        if (clipsX) {
            const scale = element instanceof HTMLElement ? axisScale(rect.width, element.offsetWidth) : 1;
            const x = rect.left + element.clientLeft * scale;
            left = Math.max(left, x);
            right = Math.min(right, x + element.clientWidth * scale);
        }
        if (clipsY) {
            const scale = element instanceof HTMLElement ? axisScale(rect.height, element.offsetHeight) : 1;
            const y = rect.top + element.clientTop * scale;
            top = Math.max(top, y);
            bottom = Math.min(bottom, y + element.clientHeight * scale);
        }
    }
    return { left, top, right, bottom };
}

interface OpenNodeCard {
    anchor: SVGGElement;
    id: string;
    label: string;
    /** What the card is about, shown in its header like a node tooltip's heading. */
    heading: string;
    kind: string;
    request: AbortController;
    slots: ReturnType<typeof loadNodeCardItems>;
    clipping: ReturnType<typeof clippingAncestors>;
}

interface WorkloadEdge {
    source: string; target: string;
    connections: FlowEntry[];
    connectionCount: number;
    denied: number;
    estimated: boolean;
    /** The outcome of every verdict that any of the edge's connections has been reported with. */
    outcomes: Set<ConnectionOutcome>;
    totalBytesForward: number; totalBytesReverse: number;
    protoPorts: Map<number, Set<number>>;
    // Plugins link to policies by their raw names.
    ingressPolicyNames: Set<string>; egressPolicyNames: Set<string>;
    flowTypes: Set<FlowType>;
}
interface GraphData {
    nodes: WorkloadNode[];
    edges: WorkloadEdge[];
    edgeMap: Map<string, WorkloadEdge>;
    nodeMap: Map<string, WorkloadNode>;
    internalEntries: Map<string, FlowEntry[]>;
}

// Use the whole graph, including edges hidden by the display limit. Collect only for the open card.
function nodeFlowEntries(graph: GraphData, id: string) {
    const incoming: FlowEntry[] = [];
    const outgoing: FlowEntry[] = [];
    for (const edge of graph.edges) {
        if (edge.source === id) outgoing.push(...edge.connections);
        else if (edge.target === id) incoming.push(...edge.connections);
    }
    return Object.freeze({
        incoming: Object.freeze(incoming),
        outgoing: Object.freeze(outgoing),
        internal: Object.freeze(graph.internalEntries.get(id) ?? []),
    });
}

/** One end of a flow, before it is turned into a node: a collapsed end's node id can depend on
 * the other end's, so the two have to be described before either is resolved. */
type EndpointDesc =
    | { kind: 'external' }
    | { kind: 'workload'; id: string; namespace: string; shortName: string; viaService?: boolean }
    | { kind: 'undisclosedNamespace'; namespace: string; address: string }
    | { kind: 'undisclosed'; address: string };

function describeEndpoint(flow: Flow, side: 'source' | 'destination'): EndpointDesc {
    const k8s = flow.k8s;
    const isSource = side === 'source';
    const flowType = k8s.flowType as FlowType;
    // A Service names the node whatever the destination behind it: outside the Pod network (the
    // API server behind default/kubernetes, a hostNetwork Pod, an external address) as well as
    // withheld, since the Service is disclosed by its own namespace. The node goes in the
    // Service's namespace, which its endpoints need not share, or may not have. That is the
    // namespace a Services filter entry is prefixed with; the Namespaces filter matches the
    // endpoint's instead, which is its Pod's when it has one.
    const svcKey = !isSource && k8s.destinationServicePortName
        ? destinationK8sServiceFilterKey(k8s.destinationServicePortName) : '';
    if (svcKey) {
        return { kind: 'workload', id: svcKey, namespace: svcKey.split('/')[0], shortName: workloadShortName(svcKey), viaService: true };
    }
    if (isSource ? flowType === FlowType.FromExternal : flowType === FlowType.ToExternal) {
        return { kind: 'external' };
    }
    const disclosure = isSource ? k8s.sourceDisclosure : k8s.destinationDisclosure;
    const namespace = isSource ? k8s.sourcePodNamespace : k8s.destinationPodNamespace;
    const address = isSource ? flow.ip.source : flow.ip.destination;
    if (endpointRedacted(disclosure)) {
        // The namespace survives, except for the destination of a denied connection the client
        // initiated: it is cleared there as well, which is what splits the two collapsed forms.
        // One real namespace can therefore appear twice in a graph - under its name for its
        // allowed flows, among the anonymous nodes for its denied ones - and must not be merged
        // back by correlating addresses, which would reconstruct the IP-to-namespace map
        // redaction exists to prevent.
        return namespace
            ? { kind: 'undisclosedNamespace', namespace, address }
            : { kind: 'undisclosed', address };
    }
    const podName = isSource ? k8s.sourcePodName : k8s.destinationPodName;
    const labels = isSource ? k8s.sourcePodLabels : k8s.destinationPodLabels;
    const workloadId = getWorkloadName(namespace, podName, labels);
    const shortName = workloadShortName(workloadId);
    if (shortName) return { kind: 'workload', id: workloadId, namespace, shortName };
    // No workload name to show: getWorkloadName returns "ns/" for an endpoint with no Pod name
    // and no labels, which used to give a node an empty label sized by textWidth("") - a
    // malformed sliver. The address is always there to fall back on, at every tier.
    return {
        kind: 'workload',
        id: namespace ? `${namespace}/${address}` : address,
        namespace,
        shortName: address || 'unknown',
    };
}

/** The node id of an end that is identified, or null for one that is collapsed and so has to be
 * keyed on its counterpart. */
function identifiedNodeId(desc: EndpointDesc): string | null {
    if (desc.kind === 'external') return 'external';
    if (desc.kind === 'workload') return desc.id;
    return null;
}

// ':' cannot appear in a workload node id, which is always "namespace/name", so neither prefix
// can collide with a real workload.
function collapsedNodeId(desc: EndpointDesc, counterpartId: string | null): string {
    if (desc.kind === 'undisclosedNamespace') return `undisclosed-namespace:${desc.namespace}`;
    // Keyed on the identified counterpart, which the caller holds at Full or Identity, so the
    // key itself discloses nothing about the far end. A record only ever reaches the client
    // because one of its ends is in scope, so the fallback is for a record that should not
    // exist rather than a case with a sensible grouping.
    return `undisclosed-peer:${counterpartId ?? (desc.kind === 'undisclosed' ? desc.address : '')}`;
}

function nodeFor(desc: EndpointDesc, id: string): WorkloadNode {
    switch (desc.kind) {
        case 'external':
            return { id, shortName: 'External', namespace: '', kind: 'external', detail: '', serviceOnly: false };
        case 'workload':
            return { id, shortName: desc.shortName, namespace: desc.namespace, kind: 'workload', detail: desc.namespace, serviceOnly: false };
        case 'undisclosedNamespace':
            return { id, shortName: desc.namespace, namespace: desc.namespace, kind: 'undisclosedNamespace', detail: '', serviceOnly: false, addresses: new Set() };
        case 'undisclosed':
            return { id, shortName: 'undisclosed', namespace: '', kind: 'undisclosed', detail: '', serviceOnly: false, addresses: new Set() };
    }
}

/** The second line of a collapsed node's label: the number of distinct peer addresses behind it.
 * "addresses" deliberately, not "endpoints" - Endpoints is a Kubernetes resource and upstream
 * uses "endpoint" for one end of a flow, so either reading of that word would be wrong here. */
function addressesLabel(addresses: Set<string>): string {
    if (addresses.size === 1) return Array.from(addresses)[0];
    return `${addresses.size} addresses`;
}

function buildGraph(entries: FlowEntry[], folded = false, expanded = new Set<string>()): GraphData {
    const nodeMap = new Map<string, WorkloadNode>();
    const edgeMap = new Map<string, WorkloadEdge>();
    const internalEntries = new Map<string, FlowEntry[]>();
    // Ids that some end reached as a workload rather than through a destination Service.
    const workloadIds = new Set<string>();
    for (const entry of entries) {
        const { flow } = entry;
        const flowType = flow.k8s.flowType as FlowType;
        const srcDesc = describeEndpoint(flow, 'source');
        const dstDesc = describeEndpoint(flow, 'destination');
        // Resolve redacted IDs against identified workload IDs before namespace folding.
        // This preserves each undisclosed peer's identity across expand/collapse without
        // asserting any relationship between peers whose membership was withheld.
        const srcIdentified = identifiedNodeId(srcDesc);
        const dstIdentified = identifiedNodeId(dstDesc);
        const fold = (desc: EndpointDesc, id: string) => folded && desc.kind === 'workload'
            && desc.namespace && !expanded.has(desc.namespace) ? `namespace:${desc.namespace}` : id;
        const srcId = fold(srcDesc, srcIdentified ?? collapsedNodeId(srcDesc, dstIdentified));
        const dstId = fold(dstDesc, dstIdentified ?? collapsedNodeId(dstDesc, srcIdentified));
        for (const [id, desc] of [[srcId, srcDesc], [dstId, dstDesc]] as [string, EndpointDesc][]) {
            let node = nodeMap.get(id);
            if (!node) {
                node = id.startsWith('namespace:') && desc.kind === 'workload'
                    ? { id, shortName: desc.namespace, namespace: desc.namespace, kind: 'namespace', detail: '', serviceOnly: false,
                        internal: { connections: 0, denied: 0, unprotected: 0, bytes: 0 } }
                    : nodeFor(desc, id);
                nodeMap.set(id, node);
            }
            if (desc.kind === 'workload' && !desc.viaService) workloadIds.add(id);
            if (node.addresses) {
                const address = desc.kind === 'undisclosedNamespace' || desc.kind === 'undisclosed' ? desc.address : '';
                if (address) node.addresses.add(address);
            }
        }
        const connections = entry.identities?.connections ?? 0;
        const denied = entry.identities?.denied ?? 0;
        const forward = forwardBytes(entry);
        const reverse = reverseBytes(entry);
        if (srcId === dstId) {
            // Same-node traffic has no edge to retain its entries.
            const group = internalEntries.get(srcId);
            if (group) group.push(entry);
            else internalEntries.set(srcId, [entry]);
            const internal = nodeMap.get(srcId)?.internal;
            if (internal) {
                internal.connections += connections;
                internal.bytes += forward + reverse;
                internal.denied += denied;
                internal.unprotected += entry.identities?.unprotected ?? 0;
                if (entry.identities?.estimated) internal.estimated = true;
                if (isDenied(entry)) internal.historicalDenial = true;
            }
            continue;
        }
        const edgeKey = `${srcId}|${dstId}`;
        let edge = edgeMap.get(edgeKey);
        if (!edge) {
            edge = {
                source: srcId, target: dstId, connections: [], outcomes: new Set(),
                connectionCount: 0, denied: 0, estimated: false,
                totalBytesForward: 0, totalBytesReverse: 0, protoPorts: new Map(),
                ingressPolicyNames: new Set(), egressPolicyNames: new Set(), flowTypes: new Set(),
            };
            edgeMap.set(edgeKey, edge);
        }
        // Keep the rows for paging. Each row can contribute multiple connections.
        edge.connectionCount += connections;
        edge.denied += denied;
        edge.estimated ||= !!entry.identities?.estimated;
        edge.connections.push(entry);
        for (const verdict of entry.verdicts) {
            edge.outcomes.add(verdictOutcome(verdict));
            if (verdict.ingress.name) edge.ingressPolicyNames.add(verdict.ingress.name);
            if (verdict.egress.name) edge.egressPolicyNames.add(verdict.egress.name);
        }
        edge.totalBytesForward += forward;
        edge.totalBytesReverse += reverse;
        addDestinationPort(edge.protoPorts, flow.transport);
        edge.flowTypes.add(flowType);
    }
    for (const node of nodeMap.values()) {
        node.serviceOnly = node.kind === 'workload' && !workloadIds.has(node.id);
        if (node.addresses) node.detail = addressesLabel(node.addresses);
        if (node.internal) {
            const { connections, denied, unprotected, estimated } = node.internal;
            node.detail = `${shownCount(connections, estimated)} internal · ${shownCount(denied, estimated)} denied · ${shownCount(unprotected, estimated)} unprotected`;
        }
    }
    return { nodes: Array.from(nodeMap.values()), edges: Array.from(edgeMap.values()), edgeMap, nodeMap, internalEntries };
}

function formatBitRate(bps: number): string {
    if (bps === 0) return '0 bps';
    const units = ['bps', 'Kbps', 'Mbps', 'Gbps'];
    const i = Math.max(0, Math.min(Math.floor(Math.log(bps) / Math.log(1000)), units.length - 1));
    return `${(bps / Math.pow(1000, i)).toFixed(i > 0 ? 1 : 0)} ${units[i]}`;
}

/** How an edge's endpoint reads in the details card and the edge tooltip. Node ids are internal
 * (a collapsed node's is prefixed to keep it from colliding with a workload's), so the node's own
 * label is what to show; the ids themselves stay on EdgeSelection, which is a plugin contract. */
function nodeLabel(graph: GraphData, id: string): string {
    const node = graph.nodeMap.get(id);
    if (!node) return workloadShortName(id);
    return node.addresses ? `${node.shortName} (${node.detail})` : node.shortName;
}

function edgeDestPorts(edge: WorkloadEdge): string {
    return formatProtoPorts(edge.protoPorts);
}

function addDestinationPort(protoPorts: Map<number, Set<number>>, { protocolNumber, destinationPort }: Flow['transport']) {
    let ports = protoPorts.get(protocolNumber);
    if (!ports) {
        ports = new Set();
        protoPorts.set(protocolNumber, ports);
    }
    if (destinationPort) ports.add(destinationPort);
}

function formatProtoPorts(protoPorts: ReadonlyMap<number, ReadonlySet<number>>): string {
    const destPortsList: string[] = [];
    protoPorts.forEach((ports, proto) => {
        const name = getProtocolName(proto);
        destPortsList.push(ports.size > 0 ? `${name}(${Array.from(ports).sort((a, b) => a - b).join(', ')})` : name);
    });
    return destPortsList.join(', ');
}

function edgeToSelection(edge: WorkloadEdge, graph: GraphData): EdgeSelection {
    return {
        source: edge.source,
        target: edge.target,
        sourceKind: graph.nodeMap.get(edge.source)?.kind,
        targetKind: graph.nodeMap.get(edge.target)?.kind,
        destPorts: edgeDestPorts(edge),
        ingressPolicyNames: Array.from(edge.ingressPolicyNames),
        egressPolicyNames: Array.from(edge.egressPolicyNames),
        protected: edge.ingressPolicyNames.size > 0 || edge.egressPolicyNames.size > 0 || edgeRole(edge) !== 'default',
    };
}

type EdgeRole = 'allow' | 'drop' | 'default';
const EDGE_ROLES: EdgeRole[] = ['allow', 'drop', 'default'];
// Set via .style()/inline style rather than .attr() so var() resolves through the normal CSS
// cascade (and through the shadow boundary, like the rest of this library's theming) — unlike
// the rest of the library, the service map (D3-driven SVG) had no theming surface at all before
// this; downstream shells can override these on the host to match their own palette.
const EDGE_COLOR_VAR: Record<EdgeRole, string> = {
    allow: 'var(--antrea-color-edge-allow, #3ebd93)',
    drop: 'var(--antrea-color-edge-drop, #e45454)',
    default: 'var(--antrea-color-edge-default, #6a9fb5)',
};
// Same rationale as EDGE_COLOR_VAR above: set via .style() so var() resolves.
const MAP_COLOR_VAR = {
    background: 'var(--antrea-color-bg-dark, #17242b)',
    nsHullFill: 'var(--antrea-color-map-ns-hull-fill, rgba(106,159,181,0.08))',
    nsHullStroke: 'var(--antrea-color-map-ns-hull-stroke, rgba(106,159,181,0.25))',
    nsLabel: 'var(--antrea-color-map-ns-label, rgba(106,159,181,0.5))',
    edgeLabelBg: 'var(--antrea-color-map-edge-label-bg, rgba(23,36,43,0.85))',
    edgeLabelText: 'var(--antrea-color-map-edge-label-text, #c5d1d8)',
    externalFill: 'var(--antrea-color-map-external-fill, #3d2c1e)',
    externalStroke: 'var(--antrea-color-map-external-stroke, #c4956a)',
    nodeFill: 'var(--antrea-color-map-node-fill, #1e3a4c)',
    nodeStroke: 'var(--antrea-color-map-node-stroke, #6a9fb5)',
    nodeText: 'var(--antrea-color-map-node-text, #e0e8ec)',
    nodeNamespaceText: 'var(--antrea-color-map-node-namespace-text, rgba(106,159,181,0.7))',
    // A colour of its own for the fully anonymous peer: it reuses External's circle because the
    // two are structurally the same, but they must not read as the same thing.
    undisclosedFill: 'var(--antrea-color-map-undisclosed-fill, #33283d)',
    undisclosedStroke: 'var(--antrea-color-map-undisclosed-stroke, #a98bc4)',
} as const;

// The tooltip and the connection rows keep Dropped and Rejected apart. The edge style and label
// use the categories that the legend and the outcome filter name.
const OUTCOME_ROLES = {
    Allowed: 'allow', Dropped: 'drop', Rejected: 'drop', Unprotected: 'default',
} as const;
type ConnectionOutcome = keyof typeof OUTCOME_ROLES;
const CONNECTION_OUTCOMES = Object.keys(OUTCOME_ROLES) as ConnectionOutcome[];
const CONNECTIONS_PER_PAGE = 25;
/** Rows the Flow List draws at once: laying out all 10,000 stored entries on every batch freezes the page. */
export const FLOWS_PER_PAGE = 100;

/** Whether a rule dropped or rejected the connection in any of the verdicts it was reported with. */
function isDenied(entry: FlowEntry): boolean {
    return entry.verdicts.some(v => OUTCOME_ROLES[verdictOutcome(v)] === 'drop');
}

// One outcome per verdict even when policies matched in both directions.
function verdictOutcome({ ingress, egress }: FlowVerdict): ConnectionOutcome {
    const actions = [ingress.action, egress.action];
    if (actions.includes(NetworkPolicyRuleAction.Drop)) return 'Dropped';
    if (actions.includes(NetworkPolicyRuleAction.Reject)) return 'Rejected';
    if (actions.includes(NetworkPolicyRuleAction.Allow)) return 'Allowed';
    return 'Unprotected';
}

/** Red when any outcome is a denial, as one drop anywhere is what the reader needs to see. */
function outcomesRole(outcomes: ReadonlySet<ConnectionOutcome>): EdgeRole {
    if (outcomes.has('Dropped') || outcomes.has('Rejected')) return 'drop';
    return outcomes.has('Allowed') ? 'allow' : 'default';
}

function edgeRole(edge: WorkloadEdge): EdgeRole {
    return outcomesRole(edge.outcomes);
}

/** The legend categories that outcomes span, in legend order. */
function outcomeCategories(outcomes: ReadonlySet<ConnectionOutcome>): typeof POLICY_OUTCOMES {
    return POLICY_OUTCOMES.filter(({ edgeRole }) => CONNECTION_OUTCOMES.some(o => outcomes.has(o) && OUTCOME_ROLES[o] === edgeRole));
}

function hasMixedOutcomes(edge: WorkloadEdge): boolean {
    return outcomeCategories(edge.outcomes).length > 1;
}

function edgeLabel(edge: WorkloadEdge, mixed: boolean): string {
    if (!edge.protoPorts.size) return '';
    const protocol = Math.min(...edge.protoPorts.keys());
    const ports = edge.protoPorts.get(protocol)!;
    const name = getProtocolName(protocol);
    let label = ports.size ? `${name}/${Math.min(...ports)}` : name;
    let combinations = 0;
    for (const destinations of edge.protoPorts.values()) combinations += Math.max(1, destinations.size);
    if (combinations > 1) label += ` +${combinations - 1}`;
    if (mixed) label += '\n' + outcomeCategories(edge.outcomes).map(c => c.label.toLowerCase()).join(' · ');
    return label;
}

/** A node's accessible name, unique in the graph: a folded and a withheld form of one Namespace
 * can both be drawn, and workloads with the same name can be in different Namespaces. */
function nodeName(node: D3Node): string {
    switch (node.kind) {
        case 'workload': return node.id;
        case 'namespace': return `namespace ${node.namespace}`;
        case 'undisclosedNamespace': return `undisclosed workloads in namespace ${node.namespace}`;
        case 'undisclosed': return `undisclosed peer (${node.id.slice('undisclosed-peer:'.length)})`;
        default: return node.shortName;
    }
}

/** The accessible name of a node body whose activation toggles its kept edge highlight. */
function nodeHighlightLabel(node: D3Node): string {
    return `Highlight edges of ${nodeName(node)}`;
}

function namespaceTrafficTooltip(internal: NonNullable<WorkloadNode['internal']>): string {
    const { connections, denied, unprotected, estimated, bytes } = internal;
    return `${countOf(connections, 'internal connection', estimated)}, ${shownCount(denied, estimated)} denied, ${shownCount(unprotected, estimated)} unprotected, ${formatBytes(bytes)}.`
        + (internal.historicalDenial && !denied ? ' Denied earlier.' : '')
        + (estimated ? ' ' + ESTIMATE_NOTE : '');
}

const ESTIMATE_NOTE = '~ indicates an estimated connection count (about 13% standard error per group).';

function shownCount(count: number, estimated = false): string {
    if (!estimated || !count) return count.toLocaleString('en-US');
    return count >= 1000 ? `~${(count / 1000).toFixed(1)}k` : `~${count}`;
}

function countOf(count: number, noun: string, estimated = false): string {
    return `${shownCount(count, estimated)} ${noun}${count === 1 ? '' : 's'}`;
}

function forwardBytes(entry: FlowEntry): number {
    return entry.flow.stats.octetTotalCount;
}

function reverseBytes(entry: FlowEntry): number {
    return entry.flow.reverseStats.octetTotalCount;
}

function connectionSummary(entries: FlowEntry[]) {
    const count = entries.reduce((total, entry) => total + (entry.identities?.connections ?? 0), 0);
    const estimated = entries.some(entry => entry.identities?.estimated);
    const summary = `${countOf(entries.length, 'group')} · ${countOf(count, 'connection', estimated)}`;
    return html`<span title=${estimated ? ESTIMATE_NOTE : nothing}>${summary}</span>`;
}

/**
 * The traffic a node card summarizes: every connection between the node and another node of the
 * graph, including edges the busiest-edges limit leaves undrawn (hovering the node draws them all).
 * A folded Namespace's internal connections have no edge, so they are counted only by its own
 * `internal` counters. Bytes are what the node sent and received: the forward bytes of the
 * connections it opened and the reverse bytes of those it accepted are sent, the rest received.
 */
function nodeTraffic(graph: GraphData, id: string) {
    const traffic = {
        incoming: 0, outgoing: 0, denied: 0, sent: 0, received: 0, estimated: false,
        hasEdges: false, incomingEstimated: false, outgoingEstimated: false,
        sources: new Set<string>(), destinations: new Set<string>(),
        incomingPorts: new Map<number, Set<number>>(),
    };
    for (const edge of graph.edges) {
        if (edge.source !== id && edge.target !== id) continue;
        traffic.estimated ||= edge.estimated;
        traffic.hasEdges = true;
        if (edge.source === id) traffic.outgoingEstimated ||= edge.estimated;
        else traffic.incomingEstimated ||= edge.estimated;
        if (edge.source === id) {
            traffic.outgoing += edge.connectionCount;
            if (edge.connectionCount) traffic.destinations.add(edge.target);
            traffic.sent += edge.totalBytesForward;
            traffic.received += edge.totalBytesReverse;
        } else {
            traffic.incoming += edge.connectionCount;
            if (edge.connectionCount) traffic.sources.add(edge.source);
            traffic.received += edge.totalBytesForward;
            traffic.sent += edge.totalBytesReverse;
            for (const entry of edge.connections) {
                if (entry.identities?.connections) addDestinationPort(traffic.incomingPorts, entry.flow.transport);
            }
        }
        traffic.denied += edge.denied;
    }
    return traffic;
}

function isNodeActivation(event: MouseEvent | KeyboardEvent): boolean {
    if (!(event instanceof KeyboardEvent)) return event.button === 0 && !event.ctrlKey;
    if (event.key !== 'Enter' && event.key !== ' ') return false;
    if (event.repeat) event.preventDefault();
    return !event.repeat;
}

function isShiftF10(event: KeyboardEvent): boolean {
    return event.key === 'F10' && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey;
}

// ── D3 node geometry ─────────────────────────────────────────────────────────

export interface D3Node extends d3.SimulationNodeDatum { internal?: WorkloadNode['internal']; userPinned?: boolean; hideNamespace?: boolean; id: string; shortName: string; namespace: string; kind: NodeKind; detail: string; serviceOnly: boolean; }

/** Whether this node is drawn as a circle: an aggregate of unbounded cardinality with no
 * namespace, excluded from the hulls and not drillable. `undisclosed` reuses External's shape
 * because it is structurally the same object - in a different colour, because External means
 * outside the cluster and this means inside it and withheld. */
function isCircular(d: { kind: NodeKind }): boolean {
    return d.kind === 'external' || d.kind === 'undisclosed';
}

/** Whether this node belongs to a namespace boundary. The boundary encloses its members,
 * so the collapsed namespace - which by definition has no members - is not
 * one of them: it is a fixed-size simulation node rendered in the hull's style, so that the
 * layout places it and edges terminate on it. */
function inNamespaceHull(d: { kind: NodeKind; namespace: string }): boolean {
    return d.kind === 'workload' && !!d.namespace;
}
interface D3Link extends d3.SimulationLinkDatum<D3Node> {
    source: D3Node;
    target: D3Node;
    edgeKey: string;
    mixed: boolean;
    role: EdgeRole;
    label: ReturnType<typeof layoutEdgeLabel>;
    bidirectional: boolean;
}

// A namespace boundary extends this far past its members, and has a header above them.
const NAMESPACE_PADDING = 24;
const NAMESPACE_HEADER = 18;
const NAMESPACE_BOUNDS_PADDING = { side: NAMESPACE_PADDING, top: NAMESPACE_PADDING + NAMESPACE_HEADER, bottom: NAMESPACE_PADDING };
// The clear space left after moving objects aside for a namespace expansion or drop.
const NAMESPACE_GAP = 40;

const EDGE_STROKE_WIDTH = 2;
const EDGE_HIT_WIDTH = 8;
const DEFAULT_EDGE_LIMIT = 50;
/** The factor one click of the zoom in/out buttons scales the map by. */
const MAP_ZOOM_STEP = 1.5;
const NODE_RX = 8;
const NAMESPACE_NODE_CLEARANCE = 2;
const NODE_PADDING_X = 14;
const NODE_PADDING_Y = 8;
const PEER_RADIUS = 42;
const MIN_LABEL_OFFSET = 15;
const LABEL_GAP = 6;
const LABEL_LINE_HEIGHT = 12;
/** How far beyond its own line a label may move to get clear of the nodes. */
const MAX_LABEL_DETOUR = 48;
// The collapsed namespace is a fixed-size node, not a hull over members it does not have, so it
// needs a size of its own: wide and shallow enough to read as a small, empty namespace outline
// rather than as an oversized workload.
const COLLAPSED_NS_MIN_WIDTH = 150;
// Reserve space for all three counters without resizing the graph on live updates.
const NS_COUNTER_WIDTH = 240;
const COLLAPSED_NS_HEIGHT = 56;
const DISCLOSURE_TARGET = 24;
const DISCLOSURE_TRIANGLE = 'M-3.5,-5 L4,0 L-3.5,5 Z';
const LOCK_SIZE = 11;

// Pointer travel below this distance is a click. Past it, a node or hull drag pins what it moves
// and D3 suppresses the click that ends it. A pan below it still moves the map and still counts as
// a click, so a slightly jittery click on the background releases the kept highlights.
const DRAG_CLICK_DISTANCE = 3;

type MapDragEvent = d3.D3DragEvent<Element, unknown, unknown>;

interface DragSlop {
    readonly active: boolean;
    clear(): void;
    start(event: MapDragEvent): void;
    end(event: MapDragEvent): void;
    /** The movement to apply for a drag event, or null while the gesture is still a click. Once
     * the pointer has left the click distance, the first movement includes the distance spent. */
    travel(event: MapDragEvent): { dx: number; dy: number } | null;
}

function newDragSlop(): DragSlop {
    // D3's clickDistance uses client pixels, while its drag coordinates already account for
    // the map zoom. Track the same screen distance, including the matching touch in a gesture.
    const clientPoint = (event: MapDragEvent) => {
        const source = event.sourceEvent as MouseEvent | TouchEvent;
        return 'changedTouches' in source
            ? Array.from(source.changedTouches).find(touch => touch.identifier === event.identifier)!
            : source;
    };
    // One entry per active gesture, since touches can drag several nodes at once.
    const gestures = new Map<string | number, { clientX: number; clientY: number; lastX: number; lastY: number; moved: boolean }>();
    return {
        get active() { return gestures.size > 0; },
        clear() { gestures.clear(); },
        start(event) {
            const { clientX, clientY } = clientPoint(event);
            gestures.set(event.identifier, { clientX, clientY, lastX: event.x, lastY: event.y, moved: false });
        },
        end(event) { gestures.delete(event.identifier); },
        travel(event) {
            const g = gestures.get(event.identifier);
            if (!g) return null;
            if (!g.moved) {
                const { clientX, clientY } = clientPoint(event);
                if (Math.hypot(clientX - g.clientX, clientY - g.clientY) <= DRAG_CLICK_DISTANCE) return null;
                g.moved = true;
            }
            const delta = { dx: event.x - g.lastX, dy: event.y - g.lastY };
            g.lastX = event.x; g.lastY = event.y;
            return delta.dx || delta.dy ? delta : null;
        },
    };
}

function textWidth(text: string, size: number): number { return text.length * size * 0.6; }

/** Updates a folded namespace's counters and denial colors without changing its geometry. */
function syncNamespaceCounts(svg: SVGSVGElement, graph: GraphData) {
    const counters: { text: SVGTextElement; hw: number }[] = [];
    d3.select(svg).selectAll<SVGGElement, D3Node>('g.node').filter(d => d.kind === 'namespace').each(function (d) {
        const node = graph.nodeMap.get(d.id);
        if (!node) return;
        d.detail = node.detail;
        d.internal = node.internal;
        const g = d3.select(this).select('g.node-body');
        const hasInternalDenials = (d.internal?.denied ?? 0) > 0 || d.internal?.historicalDenial;
        g.select('rect').style('stroke', hasInternalDenials ? EDGE_COLOR_VAR.drop : MAP_COLOR_VAR.nsHullStroke);
        const text = g.select<SVGTextElement>('text.node-detail').text(d.detail)
            .attr('textLength', null)
            .style('fill', hasInternalDenials ? EDGE_COLOR_VAR.drop : MAP_COLOR_VAR.nodeNamespaceText).node();
        if (text) counters.push({ text, hw: nodeHalfSize(d).hw });
        d3.select(this).select('g.namespace-expand').attr('aria-description', d.detail);
    });

    // Clear old constraints above so the batched measurements read the natural widths.
    const widths = counters.map(({ text }) => text.getComputedTextLength?.() || textWidth(text.textContent ?? '', 9));
    counters.forEach(({ text, hw }, i) => {
        // Counters can grow without a layout change. Long rows use the whole second line.
        const space = 2 * (hw - NODE_PADDING_X);
        const width = widths[i];
        const indent = Math.min(DISCLOSURE_TARGET, Math.max(0, space - width));
        text.setAttribute('x', String(-hw + NODE_PADDING_X + indent));
        if (width > space) text.setAttribute('textLength', String(space));
    });
}

function layoutEdgeLabel(text: string) {
    const lines = text.split('\n');
    return { text, lines, width: Math.max(...lines.map(line => textWidth(line, 9))) + 6, height: lines.length * LABEL_LINE_HEIGHT };
}

function renderEdgeLabel(this: SVGGElement, { label }: D3Link) {
    const group = d3.select(this);
    const { lines, width, height } = label;
    group.attr('aria-description', lines.join(', '));
    group.select('rect').attr('x', -width / 2).attr('y', -height / 2)
        .attr('width', width).attr('height', height);
    group.select('text').selectAll<SVGTSpanElement, string>('tspan').data(lines).join('tspan')
        .attr('x', 0).attr('y', (_, i) => (i + 0.5) * LABEL_LINE_HEIGHT - height / 2).text(line => line);
}

function nodeHalfSize(d: D3Node): { hw: number; hh: number } {
    if (isCircular(d)) {
        // A single undisclosed peer may show a full IPv6 address under the label.
        const radius = Math.max(PEER_RADIUS, textWidth(d.detail, 9) / 2 + 10);
        return { hw: radius, hh: radius };
    }
    const w = Math.max(textWidth(d.shortName, 12), d.hideNamespace || d.kind === 'namespace' ? 0 : textWidth(d.detail, 9)) + NODE_PADDING_X * 2 + (d.kind === 'undisclosedNamespace' ? LOCK_SIZE + 6 : 0);
    if (d.kind === 'undisclosedNamespace' || d.kind === 'namespace') {
        const width = d.kind === 'namespace'
            ? Math.max(w + DISCLOSURE_TARGET, NS_COUNTER_WIDTH)
            : Math.max(w, COLLAPSED_NS_MIN_WIDTH);
        return { hw: width / 2, hh: (COLLAPSED_NS_HEIGHT + NODE_PADDING_Y) / 2 };
    }
    const hh = ((d.hideNamespace ? 24 : 38) + NODE_PADDING_Y) / 2;
    // A pill is a rect with rx = hh. Narrower than a circle, SVG clamps rx to the half width and
    // draws an ellipse, which nodeBoundary does not model. Keep a pill at least as wide as one.
    return { hw: d.serviceOnly ? Math.max(w / 2, hh) : w / 2, hh };
}

export function nodeBoundary(d: D3Node, tx: number, ty: number, gap: number): [number, number] {
    const cx = d.x ?? 0; const cy = d.y ?? 0;
    const dx = tx - cx; const dy = ty - cy;
    const len = Math.sqrt(dx * dx + dy * dy) || 1;
    const ux = dx / len; const uy = dy / len;
    let { hw, hh } = nodeHalfSize(d);
    // Keep incident edges and their arrowheads outside the namespace's opaque backing.
    if (d.kind === 'namespace' || d.kind === 'undisclosedNamespace') {
        hw += NAMESPACE_NODE_CLEARANCE;
        hh += NAMESPACE_NODE_CLEARANCE;
    }
    let scale: number;
    if (isCircular(d)) scale = hw;
    else if (Math.abs(ux) * hh > Math.abs(uy) * hw) scale = hw / Math.abs(ux);
    else scale = hh / Math.abs(uy);
    if (d.serviceOnly) {
        // A pill's ends are semicircles of radius hh centred at (+/-ex, 0). Where the ray
        // crosses the bounding box beyond that centre it would stop short of the curve, so
        // leave through the semicircle instead.
        const ex = Math.sign(ux) * Math.max(hw - hh, 0);
        if (Math.abs(ux * scale) > Math.abs(ex)) {
            const proj = ux * ex;
            scale = proj + Math.sqrt(proj * proj - ex * ex + hh * hh);
        }
    }
    return [cx + ux * (scale + gap), cy + uy * (scale + gap)];
}

/** How far a label of the given size, centred on a line with unit direction (ux, uy), reaches
 * across that line on each side. */
function labelExtent(ux: number, uy: number, width: number, height: number): number {
    return (Math.abs(uy) * width + Math.abs(ux) * height) / 2;
}

/** Clip the edge to its nodes and leave room on each side for opposing labels. */
function edgeSegment({ source, target, label, bidirectional }: D3Link) {
    let dx = target.x! - source.x!;
    const dy = target.y! - source.y!;
    if (!dx && !dy) dx = source.id < target.id ? 1 : -1;
    const [sx, sy] = nodeBoundary(source, source.x! + dx, source.y! + dy, 1);
    const [tx, ty] = nodeBoundary(target, target.x! - dx, target.y! - dy, 3);
    const length = Math.hypot(dx, dy);
    const extent = labelExtent(dx / length, dy / length, label.width, label.height);
    const offset = bidirectional ? Math.max(MIN_LABEL_OFFSET, extent + LABEL_GAP / 2) : 0;
    return { sx, sy, tx, ty, offset };
}

function quadMidpoint(sx: number, sy: number, tx: number, ty: number, offset: number): [number, number] {
    const dx = tx - sx, dy = ty - sy;
    const length = Math.hypot(dx, dy) || 1;
    return [(sx + tx) / 2 - dy / length * offset, (sy + ty) / 2 + dx / length * offset];
}

function edgePath(link: D3Link): string {
    const { sx, sy, tx, ty, offset } = edgeSegment(link);
    // At the halfway point a quadratic reaches half of the control point's offset.
    const [cx, cy] = quadMidpoint(sx, sy, tx, ty, 2 * offset);
    return `M${sx},${sy} Q${cx},${cy} ${tx},${ty}`;
}

const NODE_INDEX_CELL = 128;

/** A grid over node centres, so that asking whether a label box overlaps a node looks at the few
 * nodes near it instead of every node. Built once per draw, as the nodes do not move within one. */
export class NodeIndex {
    private _cells = new Map<string, { node: D3Node; hw: number; hh: number }[]>();
    private _maxHalfWidth = 0;
    private _maxHalfHeight = 0;

    constructor(nodes: readonly D3Node[]) {
        for (const node of nodes) {
            const { hw, hh } = nodeHalfSize(node);
            this._maxHalfWidth = Math.max(this._maxHalfWidth, hw);
            this._maxHalfHeight = Math.max(this._maxHalfHeight, hh);
            const key = `${Math.floor(node.x! / NODE_INDEX_CELL)},${Math.floor(node.y! / NODE_INDEX_CELL)}`;
            const cell = this._cells.get(key);
            if (cell) cell.push({ node, hw, hh }); else this._cells.set(key, [{ node, hw, hh }]);
        }
    }

    /** Whether a width by height box centred at (px, py) overlaps any node. */
    covers(px: number, py: number, width: number, height: number): boolean {
        const reachX = this._maxHalfWidth + width / 2;
        const reachY = this._maxHalfHeight + height / 2;
        const x1 = Math.floor((px + reachX) / NODE_INDEX_CELL);
        const y1 = Math.floor((py + reachY) / NODE_INDEX_CELL);
        for (let cx = Math.floor((px - reachX) / NODE_INDEX_CELL); cx <= x1; cx++) {
            for (let cy = Math.floor((py - reachY) / NODE_INDEX_CELL); cy <= y1; cy++) {
                const cell = this._cells.get(`${cx},${cy}`);
                if (!cell) continue;
                for (const { node, hw, hh } of cell) {
                    if (Math.abs(px - node.x!) < hw + width / 2 && Math.abs(py - node.y!) < hh + height / 2) return true;
                }
            }
        }
        return false;
    }
}

/** Where an edge's label is centred. It starts at quadMidpoint and, where a node covers that
 * spot (an edge can pass behind a node that is not one of its ends), slides along the edge to the
 * nearest spot that no node covers. Failing that, it moves perpendicular to the edge, clear of its
 * own line and at most MAX_LABEL_DETOUR beyond it. With no clear spot there either, it stays at
 * the midpoint. */
export function edgeLabelPosition(
    s: Pick<D3Node, 'x' | 'y'>, t: Pick<D3Node, 'x' | 'y'>, offset: number, width: number,
    nodes: readonly D3Node[] | NodeIndex, height = LABEL_LINE_HEIGHT,
): [number, number] {
    const index = nodes instanceof NodeIndex ? nodes : new NodeIndex(nodes);
    const [mx, my] = quadMidpoint(s.x!, s.y!, t.x!, t.y!, offset);
    const covered = (px: number, py: number) => index.covers(px, py, width, height);
    if (!covered(mx, my)) return [mx, my];
    const dx = t.x! - s.x!; const dy = t.y! - s.y!; const len = Math.sqrt(dx * dx + dy * dy) || 1;
    const ux = dx / len; const uy = dy / len;
    const STEP = 4;
    for (let k = STEP; k <= len / 2; k += STEP) {
        for (const sign of [1, -1]) {
            const px = mx + ux * k * sign; const py = my + uy * k * sign;
            if (!covered(px, py)) return [px, py];
        }
    }
    // Search perpendicular to the edge, keeping opposing labels on their respective
    // sides. Start where the label clears its own line, which depends on the slope, and
    // limit the detour so a label still reads as belonging to this edge.
    const sides = offset ? [Math.sign(offset)] : [1, -1];
    const extent = labelExtent(ux, uy, width, height);
    for (let k = extent + LABEL_GAP; k <= extent + MAX_LABEL_DETOUR; k += STEP) {
        for (const sign of sides) {
            const px = mx - uy * k * sign; const py = my + ux * k * sign;
            if (!covered(px, py)) return [px, py];
        }
    }
    return [mx, my];
}

function labelTransform(link: D3Link, index: NodeIndex): string {
    const { sx, sy, tx, ty, offset } = edgeSegment(link);
    const [x, y] = edgeLabelPosition({ x: sx, y: sy }, { x: tx, y: ty }, offset, link.label.width, index, link.label.height);
    return `translate(${x},${y})`;
}

function nodeCollideRadius(d: D3Node): number {
    const { hw } = nodeHalfSize(d);
    return hw + 4;
}

// ── Sort / filter helpers (flow list) ────────────────────────────────────────

type SortField = 'lastSeen' | 'source' | 'destination' | 'destinationService' | 'protocol' | 'destPort' | 'bytesFwd' | 'bytesRev' | 'ingressPolicy' | 'egressPolicy' | 'flowType';
type SortDir = 'asc' | 'desc';

function flowSource(flow: Flow): EndpointView {
    return endpointView(flow.k8s.sourceDisclosure, flow.k8s.sourcePodNamespace, flow.k8s.sourcePodName, flow.ip.source, flow.k8s.flowType as FlowType === FlowType.FromExternal);
}

function flowDestination(flow: Flow): EndpointView {
    return endpointView(flow.k8s.destinationDisclosure, flow.k8s.destinationPodNamespace, flow.k8s.destinationPodName, flow.ip.destination, flow.k8s.flowType as FlowType === FlowType.ToExternal);
}

function ingressPolicyInfo(flow: Flow): string {
    return formatPolicyInfo(flow.k8s.ingressNetworkPolicyName, flow.k8s.ingressNetworkPolicyRuleAction, flow.k8s.destinationDisclosure, flow.k8s.ingressNetworkPolicyType);
}

function egressPolicyInfo(flow: Flow): string {
    return formatPolicyInfo(flow.k8s.egressNetworkPolicyName, flow.k8s.egressNetworkPolicyRuleAction, flow.k8s.sourceDisclosure, flow.k8s.egressNetworkPolicyType);
}

function sortValue(entry: FlowEntry, field: SortField): string | number {
    const { flow } = entry;
    switch (field) {
        case 'lastSeen': return new Date(flow.endTs).getTime();
        // The text the cell shows, so the order matches what the user reads: a withheld endpoint
        // shows "ns/<hidden>", not its address, and a policy that was withheld shows its action.
        case 'source': return flowSource(flow).text;
        case 'destination': return flowDestination(flow).text;
        case 'destinationService': return destinationServiceView(flow.k8s.destinationServiceDisclosure, flow.k8s.destinationServicePortName).text;
        case 'protocol': return flow.transport.protocolNumber;
        case 'destPort': return flow.transport.destinationPort;
        case 'bytesFwd': return forwardBytes(entry);
        case 'bytesRev': return reverseBytes(entry);
        case 'ingressPolicy': return ingressPolicyInfo(flow) || '-';
        case 'egressPolicy': return egressPolicyInfo(flow) || '-';
        case 'flowType': return flow.k8s.flowType;
    }
}

function matchesText(entry: FlowEntry, text: string): boolean {
    if (!text) return true;
    const lower = text.toLowerCase();
    const { flow } = entry;
    return [
        flow.k8s.sourcePodNamespace, flow.k8s.sourcePodName, flow.ip.source,
        flow.k8s.destinationPodNamespace, flow.k8s.destinationPodName, flow.ip.destination,
        flow.k8s.destinationServicePortName, destinationK8sServiceFilterKey(flow.k8s.destinationServicePortName),
        getProtocolName(flow.transport.protocolNumber), flow.transport.destinationPort.toString(),
        flowTypeLabel[flow.k8s.flowType as FlowType] ?? '',
        flow.k8s.ingressNetworkPolicyName, flow.k8s.egressNetworkPolicyName,
    ].some(s => s.toLowerCase().includes(lower));
}

// A padlock, drawn rather than set as a character: the codebase's own affordances are drawn or
// are plain glyphs, and the Unicode lock is an emoji in most fonts.
const LOCK_PATH = 'M5 7.2V5.4a3 3 0 0 1 6 0v1.8h.4c.6 0 1.1.5 1.1 1.1v4.6c0 .6-.5 1.1-1.1 1.1H4.6c-.6 0-1.1-.5-1.1-1.1V8.3c0-.6.5-1.1 1.1-1.1H5zm1.4 0h3.2V5.4a1.6 1.6 0 0 0-3.2 0v1.8z';

/** Draws the same padlock into an SVG node group, at (x, y) in the group's own coordinates. */
function appendLock(g: d3.Selection<SVGGElement, unknown, null, undefined>, x: number, y: number, color: string) {
    g.append('path').attr('d', LOCK_PATH)
        .attr('transform', `translate(${x},${y}) scale(${LOCK_SIZE / 16})`)
        .style('fill', color);
}

/** The one definition of what a collapsed namespace's tooltip says, so the visible tooltip, its
 * card and its accessible description cannot drift apart. Actionable on purpose: it names the
 * grant that would disclose the namespace, which is the whole reason this node gets a tooltip and
 * the fully anonymous one does not. */
function collapsedNamespaceTooltip(namespace: string): string {
    return `Workloads in ${namespace} are not shown. Seeing them requires watch on flows or get on flows/identity in ${namespace}.`;
}

/** The last line of an edge's tooltip. The tooltip shows only on pointer hover, and a click on
 * any part of the edge that shows it opens the edge's details. */
export const EDGE_TOOLTIP_HINT = 'Click or right-click for details.';
/** The first hint line of a folded or withheld Namespace's tooltip. A left click on the body that
 * shows it toggles the body's kept highlight. */
export const HIGHLIGHT_TOOLTIP_HINT = 'Click to keep its edges highlighted.';
/** The first hint line instead of HIGHLIGHT_TOOLTIP_HINT while the body's highlight is kept, when
 * a click releases it. */
export const RELEASE_HIGHLIGHT_TOOLTIP_HINT = 'Click to release its highlight.';
/** The last line of a folded or withheld Namespace's tooltip. A right-click on any node opens its card. */
const NAMESPACE_TOOLTIP_HINT = 'Right-click for details.';

/** A map tooltip's instruction line, styled apart from the data lines above it. */
function tooltipHint(text: string): HTMLDivElement {
    const hint = document.createElement('div');
    hint.className = 'map-tooltip-hint';
    hint.textContent = text;
    return hint;
}

/** Renders one cell of the list that redaction may have emptied. The mark goes in the cell and
 * not on the row: a row-level marker cannot say *which* field was withheld, and it leaves a
 * withheld Dest Service cell looking simply empty. A tooltip is attached only where the view
 * carries one, i.e. only where it is actionable. */
function renderRedactable(view: EndpointView): string | TemplateResult {
    const addr = view.detail ? html`<div class="endpoint-addr">${view.detail}</div>` : nothing;
    if (!view.redacted) return view.detail ? html`${view.text}${addr}` : view.text;
    const label = view.tooltip ?? 'Withheld: you are not authorized to identify this endpoint.';
    const mark = html`<span class="redacted" title=${label}
        >${view.text}<svg class="lock" viewBox="0 0 16 16" width="11" height="11" role="img" aria-label=${label}
            ><path d=${LOCK_PATH} fill="currentColor"></path></svg
    ></span>`;
    return html`${mark}${addr}`;
}

// `field` marks a column as sortable via the existing SortField/sortValue() machinery — columns
// a FlowTableColumnsProcessor inserts don't have one, so they render but aren't sortable.
const BASE_COLUMNS: (FlowTableColumn & { field?: SortField })[] = [
    { key: 'lastSeen', field: 'lastSeen', label: 'Last Seen', render: e => new Date(e.flow.endTs).toLocaleTimeString() },
    { key: 'source', field: 'source', label: 'Source', render: e => renderRedactable(flowSource(e.flow)) },
    { key: 'destination', field: 'destination', label: 'Destination', render: e => renderRedactable(flowDestination(e.flow)) },
    { key: 'destinationService', field: 'destinationService', label: 'Dest Service', render: e => renderRedactable(destinationServiceView(e.flow.k8s.destinationServiceDisclosure, e.flow.k8s.destinationServicePortName)) },
    { key: 'protocol', field: 'protocol', label: 'Protocol', render: e => getProtocolName(e.flow.transport.protocolNumber) },
    { key: 'destPort', field: 'destPort', label: 'Dest Port', render: e => String(e.flow.transport.destinationPort) },
    { key: 'bytesFwd', field: 'bytesFwd', label: 'Bytes (Fwd)', render: e => formatBytes(forwardBytes(e)) },
    { key: 'bytesRev', field: 'bytesRev', label: 'Bytes (Rev)', render: e => formatBytes(reverseBytes(e)) },
    { key: 'ingressPolicy', field: 'ingressPolicy', label: 'Ingress Policy', render: e => ingressPolicyInfo(e.flow) || '-' },
    { key: 'egressPolicy', field: 'egressPolicy', label: 'Egress Policy', render: e => egressPolicyInfo(e.flow) || '-' },
    { key: 'flowType', field: 'flowType', label: 'Flow Type', render: e => flowTypeLabel[e.flow.k8s.flowType as FlowType] ?? 'Unknown' },
];

function renderPager(start: number, pageSize: number, count: number, move: (step: number) => void) {
    if (count <= pageSize) return nothing;
    const end = Math.min(start + pageSize, count);
    return html`
        <div class="connection-pages">
            <button type="button" ?disabled=${start === 0} @click=${() => move(-1)}>Previous</button>
            <span>${start + 1}–${end} of ${count} groups</span>
            <button type="button" ?disabled=${end === count} @click=${() => move(1)}>Next</button>
        </div>`;
}

// ── Component ─────────────────────────────────────────────────────────────────

export class AntreaFlowVisibilityPage extends SessionAwarePage {
    static styles = [pageStyles, pickerStyles, css`
        .row, .flow-controls { flex-wrap: wrap; }
        .flow-controls { margin-inline-start: auto; display: flex; align-items: center; gap: 0.5rem; }
        .filter-bar { display: flex; flex-direction: column; gap: 0.75rem; }
        /* The groups of a line stretch to the same height, and each keeps its controls at the
           bottom, padded as the Endpoint fieldset pads its own, so that every control of a line
           sits on the same baseline whether or not its group is boxed. */
        .filter-row { display: flex; align-items: stretch; gap: 1rem; flex-wrap: wrap; }
        .filter-group, .filter-actions {
            display: flex; align-items: flex-end; gap: 1rem;
            padding-bottom: calc(0.75rem + 1px);
        }
        .filter-actions { gap: 0.5rem; flex-shrink: 0; }
        .endpoint-group, .outcome-group {
            display: flex; align-items: flex-end; gap: 1rem; flex-wrap: wrap;
            margin: 0; padding: 0.25rem 0.75rem 0.75rem; min-width: 0;
            border: 1px solid var(--antrea-color-border, #314351); border-radius: 4px;
        }
        .endpoint-group legend, .outcome-group legend { padding: 0 4px; margin-bottom: 0; }
        .outcome-group label {
            display: inline-flex; align-items: center; gap: 0.25rem; min-height: 2rem;
            font-size: var(--antrea-font-size-base, 0.875rem); cursor: pointer;
        }
        .outcome-group input { margin: 0; accent-color: var(--antrea-color-primary, #0079b8); }
        .flow-warnings:not(:has(.warn)) { display: none; }
        .flow-warnings, .status-row { display: flex; align-items: center; gap: 1.5rem; flex-wrap: wrap; font-size: 0.75rem; color: var(--antrea-color-text-muted, #adbbc4); }
        .status-dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; flex-shrink: 0; }

        .multiselect { position: relative; min-width: 160px; }
        /* The label matches .field-label, so that a menu lines up with the text fields and selects
           next to it. */
        .multiselect-label {
            display: block; margin-bottom: var(--antrea-space-xs, 0.25rem);
            font-size: var(--antrea-font-size-sm, 0.75rem); font-weight: var(--antrea-font-weight-medium, 500);
            color: var(--antrea-color-text-muted, #adbbc4);
        }
        /* The button is a .field-select, arrow included; this only aligns its text to the left and
           keeps a long selection on one line. */
        .multiselect-btn {
            line-height: normal; text-align: left;
            white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
        }
        .multiselect-dropdown {
            position: absolute; top: 100%; left: 0; right: 0;
            max-height: 360px; overflow-y: auto;
            background: var(--antrea-color-bg, #1b2a32);
            border: 1px solid var(--antrea-color-border, #314351);
            border-radius: 0 0 4px 4px; z-index: 50;
        }
        .multiselect-option {
            display: flex; align-items: center; gap: 8px;
            padding: 5px 10px; cursor: pointer; font-size: 12px;
            color: var(--antrea-color-text, #e9ecef);
        }
        .multiselect-option.selected { background: var(--antrea-color-bg-hover, #2e3f4d); }
        .multiselect-hint { padding: 5px 10px; font-size: 11px; color: var(--antrea-color-text-muted, #adbbc4); }
        .multiselect-search { display: block; width: calc(100% - 16px); margin: 8px; }
        .multiselect-add {
            display: block; width: 100%; padding: 5px 10px; text-align: left; cursor: pointer;
            background: none; border: none; font: inherit; font-size: 12px;
            color: var(--antrea-color-primary, #0079b8);
        }
        .multiselect-add:hover { background: var(--antrea-color-bg-hover, #2e3f4d); }

        .flow-list-header { display: flex; align-items: center; gap: 1rem; }
        .flow-list-scroll { max-height: 70vh; overflow-x: auto; overflow-y: auto; }
        /* Keep the header borders with the sticky row as the body scrolls. */
        .flow-list-scroll table { border-collapse: separate; border-spacing: 0; }
        .flow-list-scroll thead { position: sticky; top: 0; z-index: 1; }
        .flow-list-scroll :is(th, td):not(:first-child) { border-left: 0; }
        .flow-list-scroll td { border-top: 0; }
        .flow-filter-input {
            padding: 6px 12px;
            border: 1px solid var(--antrea-color-border, #314351);
            border-radius: 4px;
            background: var(--antrea-color-bg, #1b2a32);
            color: var(--antrea-color-text, #e9ecef);
            min-width: 300px;
            font-size: 0.875rem;
        }

        /* Grow with the map when it reaches its minimum height so the page's
           bottom padding stays below the map in short windows. */
        :host([viewmode="map"]) { min-height: 100%; }
        :host([viewmode="map"]), :host([viewmode="map"]) main {
            display: flex;
            flex-direction: column;
        }
        :host([viewmode="map"]) main, :host([viewmode="map"]) .page-layout { flex: 1; }

        .map-toolbar { margin-bottom: 8px; }
        .map-toolbar > label { display: block; margin-bottom: 4px; }
        .map-toolbar-controls { gap: 12px; flex-wrap: wrap; }
        .map-toolbar-controls > .field-select { width: 16rem; max-width: 100%; }
        .map-toolbar-controls > .field-select, .map-toolbar-controls > antrea-button, .map-edge-count { flex-shrink: 0; }
        .map-container {
            position: relative; width: 100%; min-width: 0; flex: 1 1 0; min-height: max(360px, 50dvh);
            display: grid; grid-template: minmax(0, 1fr) auto / minmax(0, 1fr); row-gap: 10px;
        }
        .map-svg { grid-area: 1 / 1 / -1 / -1; display: block; width: 100%; height: 100%; box-sizing: border-box; border: 1px solid var(--antrea-color-border, #314351); border-radius: 4px; background: var(--antrea-color-bg-dark, #17242b); }
        .map-svg, .map-svg text { -webkit-user-select: none; user-select: none; }
        .map-loading { position: absolute; inset: 0; display: grid; place-items: center; pointer-events: none; color: var(--antrea-color-text-muted, #8899a4); }
        .map-tooltip {
            position: fixed; opacity: 0;
            background: var(--antrea-color-map-tooltip-bg, rgba(20,32,40,0.95));
            border: 1px solid var(--antrea-color-map-tooltip-border, #555);
            border-radius: 4px; padding: 8px 10px; font-size: 11px;
            color: var(--antrea-color-map-tooltip-text, #d0dae0); line-height: 1.5;
            box-sizing: border-box; width: max-content; overflow-wrap: anywhere;
            display: flex; flex-direction: column; overflow: hidden;
            z-index: 100; transition: opacity 150ms ease; pointer-events: none;
        }
        /* Let the port list give way to counters and hints. The details card lists every port. */
        .map-tooltip-ports {
            display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 4; overflow: hidden;
        }
        .map-tooltip-hint { margin-top: 4px; font-style: italic; color: var(--antrea-color-map-tooltip-muted, #adbbc4); }
        /* Consecutive hints read as one block: only the first is set off from the lines above. */
        .map-tooltip-hint + .map-tooltip-hint { margin-top: 0; }
        .map-legend {
            position: absolute; bottom: 10px; left: 10px;
            background: var(--antrea-color-map-legend-bg, rgba(20,32,40,0.9));
            border: 1px solid var(--antrea-color-map-legend-border, rgba(86,86,86,0.5));
            border-radius: 4px; padding: 8px 12px; font-size: 10px;
            color: var(--antrea-color-map-legend-text, #adbbc4); line-height: 1.8;
        }
        .map-controls {
            grid-area: 2 / 1; justify-self: end; margin: 0 10px 10px 0;
            display: flex; flex-direction: column; gap: 4px;
        }
        .map-control-btn {
            display: flex; align-items: center; justify-content: center;
            width: 32px; height: 32px; padding: 0; cursor: pointer;
            background: var(--antrea-color-map-legend-bg, rgba(20,32,40,0.9));
            border: 1px solid var(--antrea-color-map-legend-border, rgba(86,86,86,0.5));
            border-radius: 4px; color: var(--antrea-color-map-legend-text, #adbbc4);
        }
        .map-control-btn:hover:not(:disabled):not([aria-disabled="true"]) { color: var(--antrea-color-text, #e9ecef); }
        .map-control-btn:focus-visible { outline: 2px solid var(--antrea-color-primary, #0079b8); outline-offset: 1px; }
        .map-control-btn:disabled, .map-control-btn[aria-disabled="true"] { opacity: 0.4; cursor: not-allowed; }
        /* Chromium's user agent stylesheet outlines an SVG element on :focus, so a focusable map
         * element clicked with the mouse, or given the focus back when its card or details are
         * closed with the mouse, would keep a focus ring. Outline these only on :focus-visible, as
         * the map controls are. */
        .map-svg:focus, .node-body:focus, .edge-hit-targets path:focus,
        .namespace-header:focus, .namespace-expand:focus { outline: none; }
        .map-svg:focus-visible, .node-body:focus-visible, .edge-hit-targets path:focus-visible,
        .namespace-header:focus-visible, .namespace-expand:focus-visible {
            outline: 2px solid var(--antrea-color-primary, #0079b8); outline-offset: 1px;
        }
        .map-legend-title {
            display: flex; align-items: center; gap: 4px; padding: 0; cursor: pointer;
            background: none; border: 0; border-radius: 2px;
            color: inherit; font: inherit; font-weight: 600; line-height: inherit;
        }
        .map-legend-title:hover { color: var(--antrea-color-text, #e9ecef); }
        .map-legend-title:focus-visible { outline: 2px solid var(--antrea-color-primary, #0079b8); outline-offset: 1px; }
        .map-legend-title svg { fill: currentColor; }
        .map-legend-rows { margin-top: 2px; }
        .legend-row { display: flex; align-items: center; gap: 6px; }
        .edge-details { grid-area: 1 / 1; place-self: start end; margin: 10px 10px 0 0; }
        .edge-details, .node-card {
            background: var(--antrea-color-bg, #1b2a32);
            border: 1px solid var(--antrea-color-border, #314351);
            border-radius: 4px; padding: 16px; width: min(380px, calc(100% - 20px)); overflow-wrap: anywhere; z-index: 10;
            box-sizing: border-box; max-height: calc(100% - 10px); overflow: auto;
        }
        .node-card {
            position: absolute; top: 0;
            min-width: min(12rem, var(--card-available-width, 100%));
            max-width: min(22rem, var(--card-available-width, 100%));
            max-height: 100%; width: max-content; padding: 10px 12px; overflow-wrap: anywhere;
        }
        .node-card a { color: var(--antrea-color-primary, #0079b8); }
        .node-card .edge-details-close { margin-left: 12px; }
        .node-card-heading { display: flex; flex-wrap: wrap; align-items: baseline; column-gap: 6px; margin-bottom: 0.5rem; }
        .node-card-name { font-weight: normal; }
        .node-card-section { margin-top: 0.5rem; font-weight: 600; }
        /* A divider sets off the rows below the heading, and the plugin rows below the map's own. */
        .node-card-heading + .edge-details-rows, .node-card-plugins {
            padding-top: 0.5rem; border-top: 1px solid var(--antrea-color-border, #314351);
        }
        .node-card-plugins { margin-top: 0.5rem; }
        /* The divider already spaces a traffic summary that starts the card. */
        .node-card-heading + .edge-details-rows > .node-card-section:first-child { margin-top: 0; }
        .edge-details-close {
            position: sticky; top: 0; float: right;
            background: none; border: none; color: var(--antrea-color-text-muted, #adbbc4);
            cursor: pointer; font-size: 14px; line-height: 1; padding: 2px;
        }
        .edge-details-title { margin: 0 1.5rem 0.4rem 0; font-size: 1rem; }
        .edge-details-rows { display: flex; flex-direction: column; gap: 0.25rem; font-size: 0.8125rem; }
        .edge-connections {
            display: grid; gap: 0.5rem; list-style: none; padding: 0; margin: 0.75rem 0 0;
            font-size: 0.8125rem; line-height: 1.5;
        }
        .edge-connection {
            border-inline-start: 3px solid var(--outcome-color); padding: 0.4rem 0.6rem;
            background: color-mix(in srgb, currentColor 6%, transparent);
        }
        .connection-verdicts { display: grid; gap: 0.25rem; list-style: none; padding: 0; margin: 0.25rem 0 0; }
        .connection-outcome { color: var(--outcome-color); font-weight: 600; }
        .connection-pages {
            display: flex; justify-content: center; align-items: center; gap: 0.5rem; font-size: 0.8125rem;
        }
        .edge-details .connection-pages { justify-content: space-between; margin-top: 0.75rem; }
        .edge-extra { margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--antrea-color-border, #314351); }
        .warn { color: var(--antrea-color-warning, #f5a623); }
        .redacted { display: inline-flex; align-items: center; gap: 4px; color: var(--antrea-color-text-muted, #adbbc4); }
        .redacted .lock { flex-shrink: 0; opacity: 0.8; }
        .endpoint-addr {
            font-family: var(--antrea-font-mono, ui-monospace, Menlo, monospace);
            font-size: 0.6875rem; color: var(--antrea-color-text-disabled, #6a7f8e);
        }
    `];

    // View. A property, not @state: Flow List and Service Map are second-level pages under Flow
    // Visibility in the sidebar (see antrea-nav-group in @antrea/ui-components and nav.tsx), so
    // the host drives this from the URL — there is no in-page control for it any more.
    @property({ reflect: true }) viewMode: 'list' | 'map' = 'list';
    @state() private _paused = false;
    /** What to show: unset is live data from the default source, with no source named in the
     * request. Set by the host, which owns the controls that choose it (see the `controls` slot),
     * and refreshed by handing over a new query: a new `since` for a finite one with a fixed
     * window, or a new `requestId` to re-run the same query, which is how to refresh one with
     * a `sinceSeconds` window. Only a query that differs from the one open changes the stream. */
    @property({ attribute: false }) flowQuery?: FlowQuery;
    // A finite query's progress, reported to the host in a FLOW_QUERY_STATE_EVENT. _resultLimit is
    // the query's limit as the backend reports it in the completion event (its resultLimit(), the
    // default when the query sets none), known only once the query completes. The source is asked
    // for one record more, to detect truncation.
    @state() private _queryState: FlowQueryStateDetail['state'] = 'idle';
    @state() private _snapshotCount = 0;
    @state() private _resultLimit = 0;
    @state() private _truncated = false;

    private get _following(): boolean { return this.flowQuery?.follow ?? true; }

    /** The page URL's query string, passed by a host whose router owns the location, so the page
     * follows it when it changes: Back, Forward, or switching between this page's own views. A
     * page without a host reads window.location instead. */
    @property() locationSearch?: string;

    // Scope: which namespace this page observes flows in, or the whole cluster. Exactly one of
    // these is ever set, and neither being set is the initial state - see _scope. Only _setScope
    // writes them, so that they cannot both be set.
    @state() private _observedNs = '';
    @state() private _clusterWide = false;
    @state() private _offerAll = false;
    // Why the scope is not what the user asked for: the URL carries an invalid one, or a name
    // they typed is not a valid Namespace name. Reported on the page.
    @state() private _scopeError: string | null = null;
    // A note on the selected namespace: that it is not in a complete list.
    @state() private _scopeNote: ScopeNote | null = null;
    private _scopeHandle?: NamespaceScopeHandle;
    private _unsubscribeScope?: () => void;
    // The selector's options, derived from the access summary. Null until it resolves; a fetch
    // that fails resolves to an answer with no candidates rather than to null, so the page is never
    // left without a way to choose a scope.
    @state() private _flowAccess: NamespaceAccess | null = null;
    @state() private _flowAccessLoaded = false;

    // Stream
    @state() private _entries: FlowEntry[] = [];
    @state() private _connected = false;
    // True between a retryable failure and the next successful connect: the client has scheduled
    // a retry, so the disconnect will resolve itself, unlike one where the client has stopped.
    @state() private _reconnecting = false;
    @state() private _error: string | TemplateResult | null = null;
    // Set to _filterKey on 403: the flow source refused this user the scope that request asked for.
    // Not terminal - authorization is per-scope, so it only needs to
    // block _startStream from retrying the exact same request that was just refused, not every
    // request forever. _refreshStream clears it whenever the request changes (a peer-filter edit
    // or a different scope), so coming back to a refused scope asks again: the refusal is
    // reported again if it still stands, and a grant added since is picked up without a reload.
    private _forbiddenFilterKey: string | null = null;
    // The source reports cumulative drops. Clear starts a new observation
    // period on the same stream, so retain the count at the last Clear.
    private _droppedBaseline = 0;
    @state() private _droppedCount = 0;
    @state() private _evictionWarning = false;

    // The applied peer filters, without a scope. The scope lives in _observedNs/_clusterWide and
    // is folded in by _composeFilter, which is the only thing that can build a FlowStreamFilter -
    // the type cannot express one without a scope, and the backend answers a scope-less request
    // with a 400.
    private _peerFilter: FlowPeerFilter = {};
    // The filter the open stream was built from, or null when no scope is selected and so no
    // stream is open. Not reactive: nothing renders it.
    private _filter: FlowStreamFilter | null = null;

    // Filter UI state
    @state() private _pendingNs: string[] = [];
    @state() private _pendingPods: string[] = [];
    @state() private _pendingServices: string[] = [];
    @state() private _pendingFlowType: FlowTypeName | '' = '';
    @state() private _pendingOutcomes: NetworkPolicyOutcome[] = [];
    @state() private _pendingDirection: FlowFilterDirection = 'both';
    // What is typed in the open filter menu's search box. Only one menu is open at a time, and
    // opening one starts a new search.
    @state() private _menuQuery = '';
    // The rows of the open filter menu, decided when it opens and when its search or the Endpoint
    // changes, so that they do not change under the keyboard focus or the pointer: ticking an
    // option only changes its checkbox, and an option unticked or no longer offered stays where it
    // was. Options arriving with new flows are shown once the menu is reopened or searched.
    // Cleared in willUpdate, taken by the next render, with the options and the selection they
    // were taken from.
    private _menuRows: { items: string[], more: boolean, options: string[], selected: string[] } | null = null;
    @state() private _pendingIps = '';
    @state() private _pendingPodLabel = '';
    @state() private _nsOpen = false;
    @state() private _podOpen = false;
    @state() private _svcOpen = false;

    // Flow list
    @state() private _sortField: SortField = 'lastSeen';
    @state() private _sortDir: SortDir = 'desc';
    @state() private _textFilter = '';
    @state() private _flowPage = 0;
    // The filtered and sorted list, kept until one of its inputs changes so that an unrelated
    // re-render does not sort every entry again.
    private _sortedFlows?: {
        entries: FlowEntry[]; text: string; field: SortField; dir: SortDir; sorted: FlowEntry[];
    };

    // Service map
    @state() private _svgWidth = 1100;
    @state() private _svgHeight = 900;
    @state() private _connectionPage = 0;
    @state() private _selectedEdgeKey: string | null = null;
    @state() private _edgeLimit = DEFAULT_EDGE_LIMIT;
    @state() private _shownEdgeCount = 0;
    @state() private _totalEdgeCount = 0;
    @state() private _expandedNamespaces = new Set<string>();
    // The legend opens expanded on every page load; collapsing it is not kept across page loads.
    @state() private _legendExpanded = true;
    private _keyboardToggleNamespace: string | null = null;
    private _busiestEdges = new Set<string>();
    private _pinnedNodes = new Set<string>();
    private _hoveredNode: string | null = null;
    private _mapViewKey = '';
    // The part of the view key that does not depend on the hovered node, and the function that
    // restyles the drawn map for a different one.
    private _mapShapeKey = '';
    // Expanded namespaces that gained members since the last layout. Their boundaries are only as large
    // as the settled layout makes them, so what they cover is moved aside once it has settled.
    private _expandingNamespaces = new Set<string>();
    // The edge under the pointer, and the nodes whose edges are emphasised, as of the last build.
    // An edge's port label is drawn only for these and for the selected edge.
    private _hoveredEdgeKey: string | null = null;
    private _lastHighlighted = new Set<string>();
    private _updateEdgeLabels: (() => void) | null = null;
    private _applyMapHighlight: ((highlighted: Set<string>, edges: WorkloadEdge[]) => void) | null = null;

    @state() private _nodeCard: OpenNodeCard | null = null;
    @query('.node-card') private _cardEl?: HTMLElement;
    @query('#graph-svg') private _svgEl?: SVGSVGElement;
    @query('#graph-tooltip') private _tooltipEl?: HTMLDivElement;

    // Plugin extension points — populated by the host from its plugin registry (see
    // `@antrea/ui-plugin-sdk`). Never set by manifest/attribute, so `attribute: false`.
    @property({ attribute: false }) nodeCardProviders: readonly NodeCardProvider[] = [];
    @property({ attribute: false }) edgeExtraRenderers: EdgeExtraRenderer[] = [];
    @property({ attribute: false }) flowTableColumnsProcessors: FlowTableColumnsProcessor[] = [];

    // Non-reactive refs
    private _store = new FlowStore();
    // The names the filter menus offer. They outlive the stream, so that applying a filter does not
    // take away the names the next filter needs, but not the scope: see _refreshStream.
    private _seenNames = new SeenNames();
    // The scope that _seenNames were seen in.
    private _seenNamesKey = '';
    private _client: FlowStreamClient | null = null;
    private _simulation: d3.Simulation<D3Node, D3Link> | null = null;
    // Automatic layout may be paused while the map is hidden.
    private _mapLayoutPending = false;
    // Whether the unfinished layout is a full one (centred, nothing pinned) rather than
    // additions settling around pinned nodes.
    @state() private _mapLayoutFull = false;
    // Initial layouts and namespace transitions publish only their settled positions.
    @state() private _mapLayoutStatic = false;
    private _mapLayoutSnapshot: SVGGElement | null = null;
    // Nodes pinned only to keep them still while additions settle. Unlike a node the user
    // dragged, they are released when the layout ends.
    private _settlePinned = new Set<D3Node>();
    // D3 stores active touch gestures on the behavior, so it must survive map updates.
    // Gesture callbacks use the latest draw function to include newly joined edges and labels.
    private _drawServiceMap: (() => void) | null = null;
    private _dragSlop = newDragSlop();
    private _dragStarts = new Map<string | number, { drop: MapDrop; order: number }>();
    private _pendingDrops: { drop: MapDrop; order: number }[] = [];
    private _dropOrder = 0;
    private _originalPositions = new Map<string, { x: number; y: number }>();
    private _mapDrag = d3.drag<SVGGElement, D3Node>()
        .clickDistance(DRAG_CLICK_DISTANCE)
        .on('start', event => this._dragSlop.start(event))
        .on('end', event => this._endMapDrag(event))
        .on('drag', (event, d) => {
            // Presses, touch taps and pointer jitter must not create drag pins or retain
            // temporary layout pins. The same distance decides whether D3 suppresses the click.
            if (!this._dragSlop.travel(event)) return;
            const nodes = this._simulation?.nodes() ?? [];
            if (!nodes.includes(d) || (d.x === event.x && d.y === event.y)) return;
            if (this._clusterWide && !this._dragStarts.has(event.identifier)) {
                const boundary = inNamespaceHull(d);
                this._recordMapDrag(event, boundary ? this._namespaceMembers(nodes, d.namespace) : [d], d);
            }
            this._moveDraggedNode(d, event.x, event.y);
            this._drawServiceMap?.();
        });
    private _namespaceDrag = d3.drag<SVGGElement, [string, D3Node[]]>()
        .subject(event => ({ x: event.x, y: event.y }))
        .clickDistance(DRAG_CLICK_DISTANCE)
        .on('start', event => this._dragSlop.start(event))
        .on('end', event => this._endMapDrag(event))
        .on('drag', (event, [namespace]) => {
            const travel = this._dragSlop.travel(event);
            if (!travel) return;
            // Read current members so a stream update during the gesture does not leave a
            // newly joined workload behind. D3's deltas already account for the map zoom.
            const members = this._namespaceMembers(this._simulation?.nodes() ?? [], namespace);
            if (!members.length) return;
            if (!this._dragStarts.has(event.identifier)) this._recordMapDrag(event, members);
            for (const n of members) this._moveDraggedNode(n, (n.x ?? 0) + travel.dx, (n.y ?? 0) + travel.dy);
            this._drawServiceMap?.();
        });
    // The SVG is recreated when returning from the list. Retain the user's viewport here,
    // independently of D3's per-element __zoom state and the simulation's node positions.
    private _mapTransform = d3.zoomIdentity;
    // The zoom behavior, which outlives the SVG so that a limit a fit widened still applies, and
    // the content group of the map currently drawn, for the zoom controls.
    private _mapZoom: d3.ZoomBehavior<SVGSVGElement, unknown> | null = null;
    private _mapContent: SVGGElement | null = null;
    // Whether the map is below and above its zoom limits, so the buttons can say when a click
    // would do nothing. Only changes when a limit is reached or left, not on every zoom event.
    @state() private _canZoomIn = true;
    @state() private _canZoomOut = true;
    // The key of the request the open stream was built from, or '' when there is none. Compared
    // against itself to decide whether a change actually needs a reconnect.
    private _filterKey = '';
    private _connectedAt = Date.now();
    private _pausedAt = 0;
    private _lastRateCheck = 0;
    private _windowMs?: number;

    private get _since() {
        return new Date(this._connectedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
    }

    private get _showRate() {
        return this._following && (this._connected || this._paused);
    }

    private get _rateLabel() {
        return this._windowMs ? `Throughput (${this._windowMs / 1000}s)` : 'Throughput';
    }

    private get _rateTime() {
        return this._paused ? this._pausedAt : Date.now();
    }

    private _expiryTimer?: ReturnType<typeof setInterval>;
    private _ro: ResizeObserver | null = null;
    private _roHost: HTMLElement | null = null;
    @state() private _graphRef = buildGraph([]);
    private _pendingResetPositions?: Map<string, { x: number; y: number }>;

    // Window listeners see a retargeted path when an embedding shadow root is closed.
    private _cardPointerEvents = new WeakSet<PointerEvent>();
    private _handleDocClick = (e: PointerEvent) => {
        const path = e.composedPath();
        if (this._nodeCard && !this._cardPointerEvents.delete(e)) this._closeNodeCard();
        if (!path.some(el => el instanceof Element && (el as Element).closest?.('.multiselect'))) {
            this._nsOpen = false; this._podOpen = false; this._svcOpen = false;
        }
    };

    // ── Lifecycle ─────────────────────────────────────────────────────────────

    override connectedCallback() {
        super.connectedCallback();
        window.addEventListener('pointerdown', this._handleDocClick);
        window.addEventListener('resize', this._onTooltipResize);
    }

    private _startExpiryTimer(windowMs: number) {
        clearInterval(this._expiryTimer);
        this._expiryTimer = setInterval(() => {
            if (!this._following || !this._connected || this._paused) return;
            const now = Date.now();
            if (this._entries.some(e => e.expiresAt !== undefined && e.expiresAt > this._lastRateCheck && e.expiresAt <= now)) {
                this._entries = this._store.getAll();
            }
            this._lastRateCheck = now;
        }, Math.min(5000, windowMs / 2));
    }

    protected override onSessionReady() {
        const handle = createNamespaceScope({
            target: this,
            resources: [this._following ? GATE_FLOWS_WATCH : GATE_FLOWS_LIST],
        });
        this._scopeHandle = handle;
        this._unsubscribeScope = handle.subscribe(state => this._onScopeState(state));
        handle.setLocationSearch(this.locationSearch);
        // Detaching stops the stream. Reopen it on reattach even when the scope is unchanged.
        this.requestUpdate();
    }

    private _onScopeState(state: NamespaceScopeState) {
        this._flowAccess = state.access;
        this._flowAccessLoaded = state.access !== null;
        this._offerAll = state.offerAll;
        this._scopeError = state.error;
        this._scopeNote = state.note;
        this._setScope(scopeToValue(state.scope));
    }

    /** Sets the scope: SCOPE_ALL, a namespace, or '' for none. The one place that does,
     * so that exactly one of the two fields is ever set. */
    private _setScope(value: string) {
        const clusterWide = value === SCOPE_ALL;
        const observedNs = clusterWide ? '' : value;
        if (clusterWide === this._clusterWide && observedNs === this._observedNs) return;
        this._closeNodeCard();
        this._clearMapDrags();
        this._clusterWide = clusterWide;
        this._observedNs = observedNs;
        // The open filter menu lists the old scope's names, which the new scope does not offer.
        this._nsOpen = false; this._podOpen = false; this._svcOpen = false;
    }

    /** The selected scope, or null when none is: the state in which this page deliberately opens
     * no stream at all rather than falling back to observing everything. */
    private get _scope(): FlowStreamScope | null {
        if (this._clusterWide) return { clusterWide: true };
        if (this._observedNs) return { observedNamespace: this._observedNs };
        return null;
    }

    private _composeFilter(): FlowStreamFilter | null {
        const scope = this._scope;
        const q = this.flowQuery;
        return scope ? {
            ...this._peerFilter, ...scope,
            ...(q ? {
                source: q.source, follow: q.follow, maxCount: q.maxCount, requestId: q.requestId,
                ...(q.sinceSeconds !== undefined ? { sinceSeconds: q.sinceSeconds } : { since: q.since }),
            } : {}),
        } : null;
    }

    /** The user chose a scope: a pick, or a name they typed. A name that is not a valid Namespace
     * name is rejected and the scope stays as it was. */
    private _onScopeChange(value: string, typed: boolean) {
        const scope = valueToScope(value);
        if (scope) this._scopeHandle?.select(scope, typed);
    }

    override disconnectedCallback() {
        super.disconnectedCallback();
        this._closeNodeCard();
        this._unsubscribeScope?.();
        this._scopeHandle?.dispose();
        this._scopeHandle = undefined;
        this._client?.stop();
        this._client = null;
        // The stream is gone, so the key that says which request is open no longer holds. Left in
        // place, a reattached element would find the key unchanged in _refreshStream and never
        // reopen its stream. The names the filter menus offer stay: they belong to the scope,
        // which a reattached element still has.
        this._filterKey = '';
        this._simulation?.stop();
        this._clearMapDrags();
        this._mapLayoutSnapshot?.remove();
        this._mapLayoutSnapshot = null;
        this._ro?.disconnect();
        this._ro = null;
        this._roHost = null;
        clearInterval(this._expiryTimer);
        window.removeEventListener('pointerdown', this._handleDocClick);
        window.removeEventListener('resize', this._onTooltipResize);
    }

    override willUpdate(changed: Map<string, unknown>) {
        super.willUpdate(changed);
        if (changed.has('viewMode')) this._closeNodeCard();
        // A host may change the query and URL together. Apply both before opening a request,
        // and invalidate permissions before a URL without a scope can choose a default.
        if (changed.has('flowQuery')) this._onFlowQueryChange(changed.get('flowQuery') as FlowQuery | undefined);
        if (changed.has('locationSearch')) this._scopeHandle?.setLocationSearch(this.locationSearch);
        if (this._scopeHandle) this._refreshStream();
        if (changed.has('_menuQuery') || changed.has('_pendingDirection') || changed.has('_nsOpen') || changed.has('_podOpen') || changed.has('_svcOpen')) {
            this._menuRows = null;
        }
        // A live batch can evict a matching flow and remove the page being viewed.
        if (this.viewMode === 'list' && this._flowPage > 0) {
            const pageCount = Math.ceil(this._filteredSortedFlows().length / FLOWS_PER_PAGE);
            this._flowPage = Math.max(0, Math.min(this._flowPage, pageCount - 1));
        }
        // The Lit details panel and the D3 paths must render the same stream snapshot.
        if (this.viewMode === 'map' && (changed.has('_entries') || changed.has('viewMode') ||
            changed.has('_expandedNamespaces') || changed.has('_clusterWide'))) {
            this._graphRef = buildGraph(this._entries, this._clusterWide, this._expandedNamespaces);
        }
        const providersChanged = changed.has('nodeCardProviders');
        if (this._nodeCard && (changed.has('_graphRef') || providersChanged)) {
            const old = (changed.get('_graphRef') as GraphData | undefined)?.nodeMap.get(this._nodeCard.id);
            const node = this._graphRef.nodeMap.get(this._nodeCard.id);
            if (providersChanged || !node || old?.kind !== node.kind || old.shortName !== node.shortName ||
                old.namespace !== node.namespace || old.serviceOnly !== node.serviceOnly) {
                if (this._cardEl?.contains(this.shadowRoot?.activeElement ?? null)) {
                    (node ? this._nodeCard.anchor : this._svgEl)?.focus({ preventScroll: true });
                }
                this._closeNodeCard();
            }
        }
        if (changed.has('_selectedEdgeKey')) this._connectionPage = 0;
        if (this._selectedEdgeKey && (changed.has('_graphRef') || changed.has('_selectedEdgeKey'))) {
            const edge = this._graphRef.edgeMap.get(this._selectedEdgeKey);
            if (edge) {
                // The store moves refreshed connections to the end. Keep the rows on a page stable.
                edge.connections.sort((a, b) => a.key.localeCompare(b.key));
                this._connectionPage = Math.min(this._connectionPage, Math.ceil(edge.connections.length / CONNECTIONS_PER_PAGE) - 1);
            } else {
                this._selectedEdgeKey = null;
            }
        }
    }

    protected override update(changed: Map<string, unknown>) {
        // Disabling or removing a focused native button can send focus back to the document.
        const button = this.shadowRoot?.activeElement?.closest<HTMLButtonElement>('.connection-pages button');
        super.update(changed);
        if (button && (button.disabled || !button.isConnected)) {
            const target = this.renderRoot.querySelector<HTMLElement>('.connection-pages button:enabled')
                ?? this.renderRoot.querySelector<HTMLElement>('.flow-filter-input, .edge-details .edge-details-close')
                ?? this.renderRoot.querySelector<SVGSVGElement>('#graph-svg')
                ?? this.renderRoot.querySelector<HTMLInputElement>('#observed-ns');
            target?.focus();
        }
    }

    override updated(changed: Map<string, unknown>) {
        super.updated(changed);
        if (changed.has('_flowPage')) {
            const scroll = this.renderRoot.querySelector('.flow-list-scroll');
            if (scroll) scroll.scrollTop = 0;
        }
        if ((changed.has('_nsOpen') || changed.has('_podOpen') || changed.has('_svcOpen'))) {
            this.renderRoot.querySelector<HTMLInputElement>('.multiselect-search')?.focus();
        }
        if (changed.has('_queryState') || changed.has('_snapshotCount') || changed.has('_resultLimit') ||
            changed.has('_truncated') ||
            (!this._following && (changed.has('_evictionWarning') || changed.has('_droppedCount')))) {
            this.dispatchEvent(new CustomEvent<FlowQueryStateDetail>(FLOW_QUERY_STATE_EVENT, {
                detail: {
                    state: this._queryState, snapshotCount: this._snapshotCount, maxCount: this._resultLimit,
                    truncated: this._truncated, evicted: !this._following && this._evictionWarning,
                    droppedCount: this._following ? 0 : this._droppedCount,
                },
                bubbles: true, composed: true,
            }));
        }
        // The map DOM is created when either its view or its scope becomes available.
        const mapVisibilityChanged = changed.has('viewMode') || changed.has('_observedNs') || changed.has('_clusterWide');
        const newMap = mapVisibilityChanged && this.viewMode === 'map' && this._scope && this._setupResizeObserver();
        // Leaving the map or clearing its scope removes the SVG; stop work on the detached DOM.
        if (mapVisibilityChanged && (this.viewMode !== 'map' || !this._scope)) {
            this._simulation?.stop();
            // Only active gestures belong to the old SVG. Released drops stay with the layout.
            this._cancelMapGestures();
            this._applyMapSeparation(this._simulation?.nodes() ?? []);
            this._mapLayoutSnapshot?.remove();
            this._mapLayoutSnapshot = null;
            this._ro?.disconnect();
            this._ro = null;
            this._roHost = null;
            this._hideTooltip();
        }
        if (this.viewMode === 'map' && (newMap || changed.has('_graphRef') || changed.has('_svgWidth') ||
            changed.has('_svgHeight') || changed.has('_edgeLimit') || changed.has('_selectedEdgeKey'))) {
            this._buildServiceMap(false, this._pendingResetPositions, changed.get('_graphRef') as GraphData | undefined);
            this._pendingResetPositions = undefined;
        }
        if (this._hoveredEdgeKey && (changed.has('_graphRef') || changed.has('_connected') || changed.has('_paused'))) {
            const hovered = this._graphRef.edgeMap.get(this._hoveredEdgeKey);
            if (hovered) this._showEdgeTooltip(hovered);
            else this._hideTooltip();
        }
        if (this._nodeCard) {
            this._positionNodeCard();
            if (changed.has('_nodeCard')) this._cardEl?.querySelector('button')?.focus({ preventScroll: true });
        }
        if (changed.has('_selectedEdgeKey')) {
            this._dispatchEdgeSelected();
        }
    }

    private _dispatchEdgeSelected() {
        const edge = this._selectedEdgeKey ? this._graphRef.edgeMap.get(this._selectedEdgeKey) : undefined;
        const detail = edge ? edgeToSelection(edge, this._graphRef) : null;
        this.dispatchEvent(new CustomEvent<EdgeSelection | null>('antrea-edge-selected', { detail, bubbles: true, composed: true }));
    }

    // ── Stream management ─────────────────────────────────────────────────────

    private _startStream() {
        // Fail closed on no scope: an unscoped stream is not "everything", it is a request the
        // backend rejects, and defaulting to cluster-wide would silently ask for a grant this
        // user probably does not hold. The page shows an empty state instead - see
        // _renderScopeEmptyState.
        if (!this._filter) return;
        if (this._paused || this._filterKey === this._forbiddenFilterKey) return;
        this._client?.stop();
        this._queryState = this._following ? 'idle' : 'loading';
        this._client = new FlowStreamClient(this._filter, {
            onFlows: (flows, settings, receivedAt) => {
                const windowMs = rateWindowMs(settings?.exportIntervalMs);
                if (this._following && (!this._expiryTimer || windowMs !== this._windowMs)) {
                    this._windowMs = windowMs;
                    // A terminal error can flush the final batch after onDisconnected.
                    if (this._connected) this._startExpiryTimer(windowMs);
                }
                this._store.upsertBatch(flows, !this._following, settings, receivedAt);
                this._seenNames.recordBatch(flows);
                if (!this._following) this._snapshotCount += flows.length;
                this._entries = this._store.getAll();
                this._evictionWarning = this._store.hasEvicted();
            },
            // A live stream reports its failure through _error and reconnects; _queryState only
            // describes a finite query, and nothing on reconnect would clear it.
            onError: err => { this._error = err.message; if (!this._following) this._queryState = 'error'; },
            onCompleted: result => {
                this._snapshotCount = result.snapshotCount;
                this._resultLimit = result.maxCount;
                this._truncated = result.truncated;
                this._queryState = 'complete';
            },
            onDropped: count => { this._droppedCount = count - this._droppedBaseline; },
            onConnected: () => {
                this._connectedAt = Date.now();
                this._lastRateCheck = this._connectedAt;
                this._droppedBaseline = 0;
                this._droppedCount = 0;
                this._connected = true; this._reconnecting = false; this._error = null;
                // A live stream that connects again may be sent records it already received.
                if (this._following && this._store.restartSums()) this._entries = this._store.getAll();
            },
            // onReconnectScheduled follows onDisconnected for a retryable failure, so it sets the
            // flag back; a terminal failure and stop() fire onDisconnected alone, which clears it.
            onDisconnected: () => {
                clearInterval(this._expiryTimer);
                this._expiryTimer = undefined;
                this._connected = false;
                this._reconnecting = false;
            },
            onReconnectScheduled: () => { this._reconnecting = true; },
            onAuthError: () => {
                // A 401 means the session is over; there is no refresh left to attempt. The
                // client has already stopped itself, and the host will log the user out.
                this.dispatchSessionExpired();
            },
            onForbidden: () => {
                // A 403 means the flow source refused this user the scope _filter asked for. The client has
                // already stopped itself; record which request was refused so _startStream does
                // not retry it, without blocking a later request for a different scope (there is
                // no route guard upstream of this page - authorization is entirely the source's, so this
                // is the only place that can react to it).
                this._forbiddenFilterKey = this._filterKey;
                this._client = null;
                this._connected = false;
                if (!this._following) this._queryState = 'error';
                this._error = FLOW_VISIBILITY_FORBIDDEN_MESSAGE(this._following);
            },
        });
        this._client.start();
    }

    private _stopStream() {
        this._client?.stop();
        this._client = null;
        this._connected = false;
    }

    private _applyFilter(filter: FlowPeerFilter) {
        this._peerFilter = filter;
        this._refreshStream();
    }

    /** Reopens the stream if the request the scope and the peer filters now describe differs from
     * the one that is open. The single chokepoint for both, since either can change it: callers
     * only ever build peer filters, which FlowStreamFilter's own type cannot express without a
     * scope, and the scope is state of the page rather than of any filter. */
    private _refreshStream() {
        const filter = this._composeFilter();
        const newKey = filter ? streamFilterKey(filter) : '';
        if (newKey === this._filterKey) return;
        this._filterKey = newKey;
        this._filter = filter;
        // A different request is a new question for the flow source, including one that
        // returns to a scope it refused earlier. Left in place, the refusal would make that
        // request silently do nothing - no stream, and no error, since the banner went with
        // the stream that replaced it.
        this._forbiddenFilterKey = null;
        // The old client goes first: stopping it flushes its pending batch into onFlows, and that
        // would write the previous scope's records into the store that was just cleared, to stay
        // there under the new scope.
        this._client?.stop();
        this._client = null;
        this._clearFlows();
        this._windowMs = undefined;
        // The names the filter menus offer survive a new filter or a new mode, but are those of
        // one scope: another scope starts with none, even if its stream is refused or never opens.
        // No scope at all leaves them alone, though the menus do not offer them then: it mostly
        // lasts while a mode switch decides its default scope, which is usually the same one again.
        if (filter) {
            const seenNamesKey = JSON.stringify([filter.observedNamespace ?? '', filter.clusterWide ?? false]);
            if (seenNamesKey !== this._seenNamesKey) {
                this._seenNames.reset();
                this._seenNamesKey = seenNamesKey;
            }
        }
        this._snapshotCount = 0;
        this._resultLimit = 0;
        this._truncated = false;
        this._queryState = 'idle';
        this._connected = false;
        // The banner went with the stream, which is what it described: a refusal of the old
        // scope says nothing about the new one.
        this._error = null;
        if (!this._paused) this._startStream();
    }

    /** The host handed over a different query. A change of mode needs the selector's options
     * again, because watching and listing flows use different permissions. */
    private _onFlowQueryChange(previous: FlowQuery | undefined) {
        if (!this._scopeHandle) return;
        const modeChanged = (previous?.follow ?? true) !== this._following;
        const filter = this._composeFilter();
        // A new question starts afresh, so a pause belongs to the one it replaces.
        if ((filter ? streamFilterKey(filter) : '') !== this._filterKey) this._paused = false;
        if (modeChanged) {
            this._scopeHandle.setResources([this._following ? GATE_FLOWS_WATCH : GATE_FLOWS_LIST]);
        }
    }

    // ── Filter actions ────────────────────────────────────────────────────────

    private _onApplyFilters() {
        this._nsOpen = false; this._podOpen = false; this._svcOpen = false;
        const filter: FlowPeerFilter = {};
        if (this._pendingNs.length) filter.namespaces = this._pendingNs;
        if (this._pendingPods.length) filter.pods = this._pendingPods;
        if (this._pendingPodLabel.trim()) filter.podLabelSelector = this._pendingPodLabel.trim();
        if (this._pendingServices.length) {
            const svcNames = this._pendingServices.map(s => destinationK8sServiceFilterKey(s)).filter(Boolean);
            if (svcNames.length) filter.services = svcNames;
        }
        if (this._pendingFlowType) filter.flowTypes = [this._pendingFlowType];
        const outcomes = restrictedPolicyOutcomes(this._pendingOutcomes);
        if (outcomes.length) filter.networkPolicyOutcomes = outcomes;
        const ips = this._pendingIps.split(',').map(s => s.trim()).filter(Boolean);
        if (ips.length) filter.ips = ips;
        if (this._pendingDirection !== 'both') filter.direction = this._pendingDirection;
        this._applyFilter(filter);
    }

    private _onResetFilters() {
        this._nsOpen = false; this._podOpen = false; this._svcOpen = false;
        this._pendingNs = []; this._pendingPods = []; this._pendingServices = [];
        this._pendingFlowType = ''; this._pendingDirection = 'both';
        this._pendingOutcomes = [];
        this._pendingIps = ''; this._pendingPodLabel = '';
        this._applyFilter({});
    }

    private _onPauseToggle() {
        this._paused = !this._paused;
        if (this._paused) {
            this._pausedAt = Date.now();
            this._stopStream();
            this._entries = this._store.getAll();
        } else this._startStream();
    }

    private _clearFlows() {
        this._client?.discardPendingFlows();
        this._resetMapChoices();
        // The list can receive the next batch before the map is mounted again. Discard the
        // old layout here so matching IDs in the new data cannot inherit a drag or a pin.
        this._simulation?.stop();
        this._simulation = null;
        this._settlePinned.clear();
        this._mapLayoutPending = false;
        this._mapLayoutFull = false;
        this._mapLayoutStatic = false;
        this._mapLayoutSnapshot?.remove();
        this._mapLayoutSnapshot = null;
        this._mapContent = null;
        this._drawServiceMap = null;
        this._updateEdgeLabels = null;
        this._applyMapHighlight = null;
        this._graphRef = buildGraph([]);

        this._store.clear();
        this._entries = [];
        this._flowPage = 0;
        this._evictionWarning = false;
        this._connectedAt = Date.now();
        this._droppedBaseline += this._droppedCount;
        this._droppedCount = 0;
    }

    // ── Available filter options (derived from the names seen) ────────────────

    /**
     * The Namespaces menu's options: the namespaces seen at either end of the flows received in
     * the scope (for a destination without a Pod namespace, its Service's), which is why the menu
     * fills in as they arrive. The observed namespace
     * is one of them: with the endpoint on the source or the destination, it selects the traffic
     * leaving or entering it.
     *
     * Deliberately not intersected with the namespaces this user may read Kubernetes objects in,
     * the way it was while this control doubled as a scope. Those are a different grant from
     * flows/identity, and the records are already disclosed per user: a namespace appears on a
     * record only where the flow source chose to disclose it to this user, so re-checking
     * could only wrongly hide a legitimate option.
     */
    private get _availableNs(): string[] {
        // With no scope, the names kept are those of the last one (see _refreshStream).
        const ns = new Set(this._scope ? this._seenNames.namespaces() : []);
        // A selection stays in the menu even if no flow showed it, so that it does not vanish from
        // under the user while still being applied.
        for (const selected of this._pendingNs) ns.add(selected);
        return Array.from(ns).sort();
    }

    /**
     * The Pods menu's options. The endpoint filters all describe one endpoint, so only the Pods
     * that can be that endpoint are suggested: seen on the end the pending direction picks, and in
     * one of the pending namespaces when any is selected. A selection is always offered, whether
     * or not it fits: the flows received are filtered by what is applied, so they cannot show that
     * a Pod does not fit. Under Destination, for example, a Pod is never seen as a source.
     */
    private get _availablePods(): string[] {
        const pods = new Set<string>();
        for (const pod of this._scope ? this._seenNames.pods() : []) {
            const onEnd = (this._pendingDirection !== 'to' && pod.source) || (this._pendingDirection !== 'from' && pod.destination);
            if (onEnd && (this._pendingNs.length === 0 || this._pendingNs.includes(pod.namespace))) pods.add(pod.name);
        }
        for (const selected of this._pendingPods) pods.add(selected);
        return Array.from(pods).sort();
    }

    private get _availableServices(): string[] {
        const svcs = new Set(this._scope ? this._seenNames.services() : []);
        // A selection stays in the menu even if no flow showed it, or if it was typed.
        for (const selected of this._pendingServices) svcs.add(selected);
        return Array.from(svcs).sort();
    }

    // ── Service map ───────────────────────────────────────────────────────────

    // Returns true when the observer was bound to a container it was not already observing.
    private _setupResizeObserver(): boolean {
        const host = this.shadowRoot?.querySelector<HTMLElement>('.map-container');
        if (!host || (host === this._roHost && this._ro)) return false;
        this._ro?.disconnect();
        this._roHost = host;
        const resize = (width: number, height: number) => {
            if (width > 0) this._svgWidth = Math.floor(width);
            if (height > 0) this._svgHeight = Math.floor(height);
        };
        this._ro = new ResizeObserver(entries => {
            const { width, height } = entries[0]?.contentRect ?? host.getBoundingClientRect();
            resize(width, height);
        });
        this._ro.observe(host);
        resize(host.clientWidth, host.clientHeight);
        return true;
    }

    private _zoomMap(factor: number) {
        if (!this._svgEl || !this._mapZoom) return;
        d3.select(this._svgEl).call(this._mapZoom.scaleBy, factor);
    }

    private _fitServiceMap() {
        const svgEl = this._svgEl;
        const content = this._mapContent;
        const zoom = this._mapZoom;
        if (!svgEl || !content || !zoom) return;
        // Measured once per click, never during simulation ticks. getBBox is in the content
        // group's own coordinates, so it excludes the group's zoom transform.
        const { x, y, width, height } = content.getBBox();
        if (![x, y, width, height].every(Number.isFinite) || (!width && !height)) return;
        const padding = Math.min(40, this._svgWidth / 4, this._svgHeight / 4);
        // Never enlarge a small map above its natural size.
        const scale = Math.min(1,
            (this._svgWidth - padding * 2) / Math.max(width, 1),
            (this._svgHeight - padding * 2) / Math.max(height, 1));
        if (!Number.isFinite(scale) || scale <= 0) return;
        // A large map may need less than the normal minimum. Widen the limit so that the next
        // wheel zoom does not jump back to it.
        const [minimum, maximum] = zoom.scaleExtent();
        zoom.scaleExtent([Math.min(minimum, scale), maximum]);
        d3.select(svgEl).call(zoom.transform, d3.zoomIdentity
            .translate(this._svgWidth / 2, this._svgHeight / 2)
            .scale(scale)
            .translate(-x - width / 2, -y - height / 2));
    }

    private _updateMapEdgeData(svg: SVGSVGElement, graph: GraphData) {
        const changedLabels = new Map<D3Link, SVGPathElement>();
        const changedRoles = new Set<D3Link>();
        d3.select(svg).selectAll<SVGPathElement, D3Link>('.edges path').each(function (d) {
            const edge = graph.edgeMap.get(d.edgeKey)!;
            const mixed = hasMixedOutcomes(edge);
            if (d.mixed !== mixed) {
                d.mixed = mixed;
                d3.select(this).attr('stroke-dasharray', mixed ? '6 4' : null);
            }
            const role = edgeRole(edge);
            if (d.role !== role) {
                d.role = role;
                changedRoles.add(d);
                d3.select(this).style('stroke', EDGE_COLOR_VAR[role]).attr('marker-end', `url(#arrowhead-${role})`);
            }
            const label = edgeLabel(edge, mixed);
            if (d.label.text !== label) {
                d.label = layoutEdgeLabel(label);
                changedLabels.set(d, this);
            }
        });
        if (!changedLabels.size && !changedRoles.size) return;
        d3.select(svg).selectAll<SVGPathElement, D3Link>('.edge-hit-targets path')
            .filter(d => d.bidirectional && changedLabels.has(d))
            .each(function (d) {
                const path = edgePath(d);
                this.setAttribute('d', path);
                changedLabels.get(d)!.setAttribute('d', path);
            });
        let nodeIndex: NodeIndex | undefined;
        d3.select(svg).selectAll<SVGGElement, D3Link>('.edge-labels g')
            .filter(d => changedLabels.has(d) || changedRoles.has(d))
            .each(function (d) {
                const group = d3.select(this);
                if (changedRoles.has(d)) group.select('rect').style('stroke', EDGE_COLOR_VAR[d.role]);
                if (changedLabels.has(d)) {
                    renderEdgeLabel.call(this, d);
                    if (group.attr('display') !== 'none') {
                        nodeIndex ??= new NodeIndex(d3.select(svg).selectAll<SVGGElement, D3Node>('.nodes .node').data());
                        group.attr('transform', labelTransform(d, nodeIndex));
                    }
                }
            });
    }

    private _namespaceMinWidth = (namespace: string) =>
        textWidth(namespace, 10) + 24 + (this._clusterWide ? DISCLOSURE_TARGET : 0);

    private _namespaceSeparation: NamespaceSeparation<D3Node> = {
        inBoundary: inNamespaceHull, halfSize: nodeHalfSize, gap: NAMESPACE_GAP,
        padding: NAMESPACE_BOUNDS_PADDING, minBoundaryWidth: this._namespaceMinWidth,
        beforeMove: node => this._rememberPosition(node),
    };

    private _namespaceMembers(nodes: D3Node[], namespace: string): D3Node[] {
        return nodes.filter(node => inNamespaceHull(node) && node.namespace === namespace);
    }

    private _recordMapDrag(event: MapDragEvent, members: D3Node[], member?: D3Node) {
        const drop = captureMapDrop(members, this._namespaceSeparation, member);
        this._dragStarts.set(event.identifier, { drop, order: this._dropOrder++ });
    }

    private _moveDraggedNode(node: D3Node, x: number, y: number) {
        this._rememberPosition(node);
        this._settlePinned.delete(node);
        node.userPinned = true;
        node.x = node.fx = x; node.y = node.fy = y;
        node.vx = 0; node.vy = 0;
    }

    private _endMapDrag(event: MapDragEvent) {
        this._dragSlop.end(event);
        const start = this._dragStarts.get(event.identifier);
        this._dragStarts.delete(event.identifier);
        if (start && (event.sourceEvent as Event).type !== 'touchcancel') this._pendingDrops.push(start);
        if (this._applyMapSeparation(this._simulation?.nodes() ?? [])) this._drawServiceMap?.();
    }

    private _applyMapSeparation(nodes: D3Node[]): boolean {
        // Namespace expansion also checks pairs outside the expanded boundary. Wait until a
        // drag has its final position so passing over a neighbour cannot move it aside.
        if (this._mapLayoutPending || this._dragSlop.active) return false;
        // Resolve drops first. Expansion can push a covered neighbour just to the boundary's
        // edge, hiding the overlap that calls for the full drop clearance.
        let moved = false;
        if (this._pendingDrops.length) {
            const drops = this._pendingDrops.sort((a, b) => a.order - b.order).map(entry => entry.drop);
            this._pendingDrops = [];
            moved = separateAfterMapDrops(nodes, drops, this._namespaceSeparation);
        }
        if (!this._expandingNamespaces.size) return moved;
        separateFromNamespaces(nodes, this._expandingNamespaces, this._namespaceSeparation);
        this._expandingNamespaces.clear();
        return true;
    }

    private _cancelMapGestures() {
        this._dragSlop.clear();
        this._dragStarts.clear();
    }

    private _clearMapDrags() {
        this._cancelMapGestures();
        this._pendingDrops = [];
        this._dropOrder = 0;
    }

    private _rememberPosition(node: D3Node) {
        // Expanded workloads fold back into their namespace when the user resets the map.
        if (this._clusterWide && inNamespaceHull(node)) return;
        if (node.x != null && node.y != null && !this._originalPositions.has(node.id)) {
            this._originalPositions.set(node.id, { x: node.x, y: node.y });
        }
    }

    private _resetMapChoices() {
        this._keyboardToggleNamespace = null;
        this._originalPositions = new Map();
        this._busiestEdges.clear();
        this._pinnedNodes.clear();
        this._hoveredNode = null;
        this._hoveredEdgeKey = null;
        this._selectedEdgeKey = null;
        this._closeNodeCard();
        this._hideTooltip();
        this._expandingNamespaces.clear();
        this._clearMapDrags();
        this._expandedNamespaces = new Set();
    }

    private _toggleNamespace(namespace: string, fromKeyboard = false) {
        // The active control is replaced while the new layout is hidden.
        this._keyboardToggleNamespace = fromKeyboard ? namespace : null;
        if (fromKeyboard) this._svgEl?.focus({ preventScroll: true });
        this._hoveredNode = null;
        this._hideTooltip();
        const expanded = new Set(this._expandedNamespaces);
        if (expanded.has(namespace)) expanded.delete(namespace);
        else {
            const parent = this._simulation?.nodes().find(n => n.id === `namespace:${namespace}`);
            if (parent) this._rememberPosition(parent);
            expanded.add(namespace);
        }
        this._busiestEdges.clear();
        this._expandedNamespaces = expanded;
    }

    private _resetMap() {
        this._pendingResetPositions = this._originalPositions;
        this._resetMapChoices();
        this._edgeLimit = DEFAULT_EDGE_LIMIT;
    }

    private _collapseAllNamespaces() {
        this._keyboardToggleNamespace = null;
        this._hoveredNode = null;
        this._hideTooltip();
        this._busiestEdges.clear();
        this._expandedNamespaces = new Set();
    }

    /** A node hover can update just the highlights when the drawn edges stay the same. */
    private _buildServiceMap(highlightOnly = false, resetPositions?: Map<string, { x: number; y: number }>, previousGraph = this._graphRef) {
        const svg = this._svgEl;
        if (!svg) return;

        const graph = this._graphRef;
        if (!highlightOnly && this._hoveredNode) {
            const hovered = graph.nodeMap.get(this._hoveredNode);
            if (!hovered) {
                this._hoveredNode = null;
                this._hideTooltip();
            } else if (hovered.internal) {
                const body = this._tooltipEl?.querySelector('.node-tooltip-body');
                const text = namespaceTrafficTooltip(hovered.internal);
                if (body && body.textContent !== text) {
                    body.textContent = text;
                    this._positionTooltip();
                }
            }
        }
        const previousPinCount = this._pinnedNodes.size;
        for (const id of this._pinnedNodes) if (!graph.nodeMap.has(id)) this._pinnedNodes.delete(id);
        if (this._pinnedNodes.size !== previousPinCount) this.requestUpdate();
        this._busiestEdges = busiestMapEdges(graph.edges, this._edgeLimit, this._busiestEdges);
        const expandedEndpoint = (id: string) => {
            const node = graph.nodeMap.get(id);
            return this._clusterWide && node?.kind === 'workload' && this._expandedNamespaces.has(node.namespace);
        };
        const structural = graph.edges.filter(e => this._busiestEdges.has(`${e.source}|${e.target}`)
            || expandedEndpoint(e.source) || expandedEndpoint(e.target));
        const structuralKeys = new Set(structural.map(e => `${e.source}|${e.target}`));
        const highlightedNodes = new Set(this._pinnedNodes);
        if (this._hoveredNode) highlightedNodes.add(this._hoveredNode);
        this._lastHighlighted = highlightedNodes;
        const shownEdges = graph.edges.filter(e => structuralKeys.has(`${e.source}|${e.target}`)
            || highlightedNodes.has(e.source) || highlightedNodes.has(e.target)
            || `${e.source}|${e.target}` === this._selectedEdgeKey);
        // Streaming counts can replace a hovered edge in the visible top edges. Removing its
        // path/label does not send mouseleave, so clear the hover before applying node backing.
        if (this._hoveredEdgeKey && !shownEdges.some(e => `${e.source}|${e.target}` === this._hoveredEdgeKey)) {
            this._hoveredEdgeKey = null;
            this._hideTooltip();
        }
        this._shownEdgeCount = shownEdges.length;
        this._totalEdgeCount = graph.edges.length;

        // Which edges are drawn, and the hover and kept highlights they are drawn with, are part of
        // what the joins below render. Unchanged, the shortcut is safe; changed, it is not.
        const shapeKey = JSON.stringify([shownEdges.map(e => `${e.source}|${e.target}`).sort(),
            [...structuralKeys].sort(), [...this._pinnedNodes].sort(),
            this._clusterWide, [...this._expandedNamespaces].sort()]);
        const viewKey = `${shapeKey}|${this._hoveredNode}`;
        const sameShape = shapeKey === this._mapShapeKey;
        this._mapShapeKey = shapeKey;
        // Hover that leaves the same edges drawn only changes which of them are emphasised.
        if (highlightOnly && sameShape && this._applyMapHighlight && this._mapContent?.ownerSVGElement === svg) {
            this._mapViewKey = viewKey;
            this._applyMapHighlight(highlightedNodes, shownEdges);
            this._updateEdgeLabels?.();
            return;
        }
        const sameView = viewKey === this._mapViewKey;
        this._mapViewKey = viewKey;

        // Stable topology needs no joins, force initialization or geometry writes. Still refresh
        // edge metadata: the same endpoints can acquire a new port, verdict or connection count.
        // Node appearance changes take the full path because they can change edge boundaries and
        // collision radii. A recreated SVG must also be populated, even with identical data.
        if (!resetPositions && sameView && this._mapContent?.ownerSVGElement === svg &&
            graph.nodes.length === previousGraph.nodes.length &&
            graph.edges.length === previousGraph.edges.length &&
            graph.nodes.every(node => {
                const old = previousGraph.nodeMap.get(node.id);
                return old && node.kind === old.kind && node.namespace === old.namespace &&
                    node.shortName === old.shortName && node.serviceOnly === old.serviceOnly &&
                    // A folded namespace's counters change with traffic and are updated in place.
                    (node.kind === 'namespace' || node.detail === old.detail);
            }) && graph.edges.every(edge => previousGraph.edgeMap.has(`${edge.source}|${edge.target}`))) {
            this._updateMapEdgeData(svg, graph);
            syncNamespaceCounts(svg, graph);
            this._updateEdgeLabels?.();
            this._mapZoom?.extent([[0, 0], [this._svgWidth, this._svgHeight]]);
            return;
        }

        const d3svg = d3.select(svg);
        const previousNodes = this._simulation?.nodes() ?? [];
        // Eviction can replace an address count with a much wider IPv6 address. Check
        // for growth before reconciliation overwrites the old labels.
        const growing = previousNodes.filter(node => {
            const next = graph.nodeMap.get(node.id);
            return next?.addresses && nodeCollideRadius(next) > nodeCollideRadius(node);
        });
        const { nodes: d3Nodes, added } = reconcileMapNodes<D3Node>(
            previousNodes, graph.nodes.map(node => ({ ...node, hideNamespace: expandedEndpoint(node.id) })),
            structural, { x: this._svgWidth / 2, y: this._svgHeight / 2 },
            n => n.hideNamespace ? n.namespace : undefined,
        );
        const settling = new Set(added);
        for (const node of growing) {
            const radius = nodeCollideRadius(node);
            for (const other of d3Nodes) {
                if (other === node) continue;
                const distance = Math.hypot(other.x! - node.x!, other.y! - node.y!);
                if (distance >= radius + nodeCollideRadius(other)) continue;
                // Preserve a dragged peer's position by moving its overlapping neighbours.
                if (!node.userPinned) {
                    settling.add(node);
                    break;
                }
                if (!other.userPinned) settling.add(other);
            }
        }
        const previousWorkloadNamespaces = new Set(previousNodes.filter(n => n.kind === 'workload').map(n => n.namespace));
        const namespaceTransition = !resetPositions && added.some(n =>
            (n.kind === 'workload' && previousGraph.nodeMap.has(`namespace:${n.namespace}`)) ||
            (n.kind === 'namespace' && previousWorkloadNamespaces.has(n.namespace)));
        for (const node of added) {
            if (node.hideNamespace) {
                this._expandingNamespaces.add(node.namespace);
            }
        }
        if (namespaceTransition && !this._mapLayoutSnapshot && this._mapContent?.ownerSVGElement === svg &&
            this._mapContent.getAttribute('visibility') !== 'hidden') {
            // Keep the last painted view while the replacement settles. This inert snapshot
            // has no selectors or focus targets belonging to the live, interactive graph.
            const snapshot = this._mapContent.cloneNode(true) as SVGGElement;
            for (const element of [snapshot, ...Array.from(snapshot.querySelectorAll('*'))]) {
                element.removeAttribute('class');
                element.removeAttribute('id');
                element.removeAttribute('tabindex');
                element.removeAttribute('role');
                element.removeAttribute('pointer-events');
            }
            snapshot.setAttribute('class', 'map-layout-snapshot');
            snapshot.setAttribute('aria-hidden', 'true');
            snapshot.setAttribute('pointer-events', 'none');
            svg.append(snapshot);
            this._mapLayoutSnapshot = snapshot;
        }
        seedNamespaceTransition(previousNodes, added);
        const nodeById = new Map(d3Nodes.map(n => [n.id, n]));

        if (resetPositions) {
            // A new aggregate without a saved position starts at its children's centroid.
            for (const n of added) {
                if (!resetPositions.has(n.id) && n.x != null && n.y != null) {
                    resetPositions.set(n.id, { x: n.x, y: n.y });
                }
            }
            for (const n of d3Nodes) {
                if (n.userPinned) { n.userPinned = false; n.fx = null; n.fy = null; }
            }
            restoreMapPositions(d3Nodes, resetPositions, node => nodeBounds([node], nodeHalfSize));
            // A batch of new flows may already be settling when Reset is clicked.
            if (this._mapLayoutPending) {
                for (const n of d3Nodes) {
                    if (!resetPositions.has(n.id)) continue;
                    n.fx = n.x; n.fy = n.y;
                    this._settlePinned.add(n);
                }
            }
        } else if (this._originalPositions.size) {
            const active = new Set(nodeById.keys());
            // Keep the folded position while expanded, even if the last member is evicted.
            for (const ns of this._expandedNamespaces) active.add(`namespace:${ns}`);
            for (const id of this._originalPositions.keys()) {
                if (!active.has(id)) this._originalPositions.delete(id);
            }
        }

        const defs = d3svg.selectAll<SVGDefsElement, null>('defs').data([null]).join('defs');
        for (const role of EDGE_ROLES) {
            defs.selectAll<SVGMarkerElement, EdgeRole>(`#arrowhead-${role}`).data([role]).join('marker')
                .attr('id', `arrowhead-${role}`)
                .attr('viewBox', '-10 -5 10 10').attr('refX', 0).attr('refY', 0)
                .attr('markerUnits', 'userSpaceOnUse')
                .attr('markerWidth', 7.5).attr('markerHeight', 7.5).attr('orient', 'auto')
                .selectAll<SVGPathElement, EdgeRole>('path').data([role]).join('path').attr('d', 'M-10,-4L0,0L-10,4').style('fill', EDGE_COLOR_VAR[role]);
        }

        const toLink = (e: WorkloadEdge): D3Link => {
            const mixed = hasMixedOutcomes(e);
            return {
                source: nodeById.get(e.source)!,
                target: nodeById.get(e.target)!,
                edgeKey: `${e.source}|${e.target}`,
                mixed,
                role: edgeRole(e),
                label: layoutEdgeLabel(edgeLabel(e, mixed)),
                bidirectional: graph.edgeMap.has(`${e.target}|${e.source}`),
            };
        };
        const d3Links = shownEdges.map(toLink);
        // Kept highlights change visibility, while the same structural edges keep the layout stable.
        const layoutLinks = structural.map(toLink);

        const newViewport = d3svg.select('g.map-content').empty();
        const transform = newViewport ? this._mapTransform : d3.zoomTransform(svg);
        const container = d3svg.selectAll<SVGGElement, null>('g.map-content').data([null]).join('g')
            .attr('class', 'map-content').attr('transform', transform.toString());
        const zoom = this._mapZoom ?? d3.zoom<SVGSVGElement, unknown>().scaleExtent([0.3, 3])
            .clickDistance(DRAG_CLICK_DISTANCE);
        zoom.extent([[0, 0], [this._svgWidth, this._svgHeight]])
            .on('zoom', event => {
                this._mapTransform = event.transform;
                container.attr('transform', event.transform);
                this._mapLayoutSnapshot?.setAttribute('transform', event.transform.toString());
                this._positionNodeCard();
                const [minimum, maximum] = zoom.scaleExtent();
                this._canZoomIn = event.transform.k < maximum - 1e-9;
                this._canZoomOut = event.transform.k > minimum + 1e-9;
            });
        this._mapZoom = zoom;
        this._mapContent = container.node();
        // Double-clicking a namespace expands it on the first click, which replaces the node under
        // the cursor. The second click can then land on empty background, and the double-click
        // would zoom the map in. Nothing on the map is meant to be activated by a double-click.
        d3svg.call(zoom).on('dblclick.zoom', null);
        if (newViewport) d3svg.call(zoom.transform, transform);

        // Namespace boundaries
        const nsMap = new Map<string, D3Node[]>();
        for (const n of d3Nodes) {
            if (!inNamespaceHull(n)) continue;
            let arr = nsMap.get(n.namespace);
            if (!arr) { arr = []; nsMap.set(n.namespace, arr); }
            arr.push(n);
        }
        const layer = (name: string) => container.selectAll<SVGGElement, null>(`g.${name}`)
            .data([null]).join('g').attr('class', name);
        const namespaces = Array.from(nsMap);
        const nsHulls = layer('ns-hulls');
        const hullGroups = nsHulls.selectAll<SVGGElement, [string, D3Node[]]>('g.namespace')
            .data(namespaces, d => d[0]).join('g').attr('class', 'namespace')
            .style('cursor', () => this._clusterWide ? 'grab' : null);
        if (this._clusterWide) hullGroups.call(this._namespaceDrag);
        else hullGroups.on('.drag', null);
        hullGroups.selectAll('rect.namespace-boundary').data(d => [d]).join('rect').attr('class', 'namespace-boundary').attr('rx', 12).attr('ry', 12)
            .style('fill', MAP_COLOR_VAR.nsHullFill).style('stroke', MAP_COLOR_VAR.nsHullStroke)
            .attr('stroke-width', 1).attr('stroke-dasharray', '4,2');
        // Edge paths
        // A wider invisible stroke makes thin edges selectable, including when zoomed out.
        // Draw it behind the visible paths so nearby targets cannot obscure the actual lines.
        const edgeHitPaths = layer('edge-hit-targets').selectAll<SVGPathElement, D3Link>('path')
            .data(d3Links, d => d.edgeKey).join('path')
            .attr('fill', 'none').attr('stroke', 'transparent').attr('stroke-width', EDGE_HIT_WIDTH)
            .attr('vector-effect', 'non-scaling-stroke').attr('pointer-events', 'visibleStroke');
        const linkPaths = layer('edges').selectAll<SVGPathElement, D3Link>('path')
            .data(d3Links, d => d.edgeKey).join('path')
            .attr('fill', 'none')
            .style('stroke', d => EDGE_COLOR_VAR[d.role])
            .attr('stroke-dasharray', d => d.mixed ? '6 4' : null)
            .attr('stroke-width', EDGE_STROKE_WIDTH)
            .attr('stroke-opacity', 0.6)
            .attr('marker-end', d => `url(#arrowhead-${d.role})`);
        const edgePathsByKey = new Map(linkPaths.nodes().map(path => [
            d3.select<SVGPathElement, D3Link>(path).datum().edgeKey, path,
        ]));
        const edgeHitPathsByKey = new Map(edgeHitPaths.nodes().map(path => [
            d3.select<SVGPathElement, D3Link>(path).datum().edgeKey, path,
        ]));
        const edgeLabelByKey = new Map<string, SVGGElement>();
        const bindEdgeEvents = (elements: SVGElement[]) => d3.selectAll<SVGElement, D3Link>(elements)
            .style('cursor', 'pointer')
            .on('mouseenter', (event, d) => {
                this._hoveredEdgeKey = d.edgeKey;
                this._applyMapHighlight?.(this._lastHighlighted, shownEdges);
                this._updateEdgeLabels?.();
                d3.select(edgePathsByKey.get(d.edgeKey)!)
                    .attr('stroke-opacity', 1)
                    .attr('stroke-width', EDGE_STROKE_WIDTH + 0.5);
                const edge = this._graphRef.edgeMap.get(d.edgeKey);
                if (edge) this._showEdgeTooltip(edge, event);
            })
            .on('mousemove', event => this._positionTooltip(event))
            .on('mouseleave', (event: MouseEvent, d) => {
                // Moving between an edge, its wider target and its label keeps the same hover.
                const to = event.relatedTarget;
                if (to instanceof Node && (to === edgePathsByKey.get(d.edgeKey) || to === edgeHitPathsByKey.get(d.edgeKey)
                    || edgeLabelByKey.get(d.edgeKey)?.contains(to))) return;
                this._hoveredEdgeKey = null;
                this._applyMapHighlight?.(this._lastHighlighted, shownEdges);
                this._updateEdgeLabels?.();
                d3.select(edgePathsByKey.get(d.edgeKey)!)
                    .attr('stroke-opacity', 0.6)
                    .attr('stroke-width', EDGE_STROKE_WIDTH);
                this._hideTooltip();
            })
            .on('click contextmenu', (event: MouseEvent, d) => {
                if (event.type === 'contextmenu') event.preventDefault();
                void this._openEdgeDetails(d.edgeKey);
            });
        bindEdgeEvents(linkPaths.nodes());
        bindEdgeEvents(edgeHitPaths.nodes())
            .attr('role', 'button').attr('tabindex', 0)
            .attr('aria-keyshortcuts', 'Shift+F10')
            .attr('aria-label', d => {
                const edge = graph.edgeMap.get(d.edgeKey)!;
                return `Show connections from ${nodeLabel(graph, edge.source)} to ${nodeLabel(graph, edge.target)}`;
            })
            .on('keydown', (event: KeyboardEvent, d) => {
                const contextMenu = isShiftF10(event);
                if (!contextMenu && event.key !== 'Enter' && event.key !== ' ') return;
                event.preventDefault();
                if (contextMenu) {
                    if (event.repeat) return;
                    this._swallowKeyboardContextMenu();
                }
                void this._openEdgeDetails(d.edgeKey);
            });

        // Edge labels
        const edgeLabelGroups = layer('edge-labels').selectAll<SVGGElement, D3Link>('g')
            .data(d3Links.filter(d => d.label.text), d => d.edgeKey).join('g');
        bindEdgeEvents(edgeLabelGroups.nodes());
        for (const group of edgeLabelGroups.nodes()) edgeLabelByKey.set(d3.select<SVGGElement, D3Link>(group).datum().edgeKey, group);
        edgeLabelGroups.selectAll('rect').data(d => [d]).join('rect')
            .attr('rx', 3).attr('ry', 3).style('fill', MAP_COLOR_VAR.edgeLabelBg).style('stroke', d => EDGE_COLOR_VAR[d.role]).attr('stroke-width', 0.5).attr('stroke-opacity', 0.5);
        edgeLabelGroups.selectAll('text').data(d => [d]).join('text').attr('text-anchor', 'middle').attr('dominant-baseline', 'central').style('fill', MAP_COLOR_VAR.edgeLabelText).attr('font-size', '9px').attr('pointer-events', 'none');
        edgeLabelGroups.each(renderEdgeLabel);

        // Headers sit above edges so their collapse buttons win hit testing at crossings.
        const headers = layer('namespace-headers').selectAll<SVGGElement, [string, D3Node[]]>('g.namespace-header')
            .data(namespaces, d => d[0]).join('g').attr('class', 'namespace-header')
            .attr('pointer-events', this._clusterWide ? null : 'none')
            .style('cursor', () => this._clusterWide ? 'pointer' : null)
            .attr('role', this._clusterWide ? 'button' : null).attr('tabindex', this._clusterWide ? 0 : null)
            .attr('aria-label', ([ns]) => this._clusterWide ? `Collapse namespace ${ns}` : null)
            .attr('aria-expanded', this._clusterWide ? 'true' : null)
            .on('click keydown', (event, [ns]) => {
                if (!this._clusterWide || !isNodeActivation(event)) return;
                event.preventDefault();
                this._toggleNamespace(ns, event instanceof KeyboardEvent);
            });
        if (this._clusterWide) headers.call(this._namespaceDrag);
        else headers.on('.drag', null);
        headers.selectAll('rect').data(d => this._clusterWide ? [d] : []).join('rect')
            .attr('width', d => this._namespaceMinWidth(d[0]) - 12).attr('height', DISCLOSURE_TARGET).attr('fill', 'transparent');
        headers.selectAll('path').data(d => this._clusterWide ? [d] : []).join('path')
            .attr('d', DISCLOSURE_TRIANGLE).attr('transform', 'translate(10,12) rotate(90)').style('fill', MAP_COLOR_VAR.nodeStroke);
        headers.selectAll('text').data(d => [d]).join('text')
            .text(d => d[0]).attr('x', this._clusterWide ? DISCLOSURE_TARGET : 4).attr('y', 16)
            .style('fill', this._clusterWide ? MAP_COLOR_VAR.nodeText : MAP_COLOR_VAR.nsLabel).attr('font-size', '10px').attr('font-weight', '600');
        const headerNodes = headers.nodes();
        const nsGroups = hullGroups.nodes().map((element, index) => {
            const group = d3.select<SVGGElement, [string, D3Node[]]>(element);
            return { namespace: group.datum()[0], nodes: group.datum()[1], boundary: group.select('.namespace-boundary'), header: d3.select(headerNodes[index]) };
        });

        // Opaque backing hides passing edges through folded namespace bodies and leaves a
        // narrow gap around their borders. Highlighting hides unrelated backings to reveal the
        // full edge paths through those nodes. Expanded hulls stay translucent.
        const namespaceBackings = layer('namespace-backings').attr('pointer-events', 'none')
            .selectAll<SVGRectElement, D3Node>('rect')
            .data(d3Nodes.filter(d => d.kind === 'namespace' || d.kind === 'undisclosedNamespace'), d => d.id)
            .join('rect')
            .attr('x', d => -nodeHalfSize(d).hw).attr('y', d => -nodeHalfSize(d).hh)
            .attr('width', d => nodeHalfSize(d).hw * 2).attr('height', d => nodeHalfSize(d).hh * 2)
            .attr('rx', NODE_RX).attr('ry', NODE_RX)
            .style('fill', MAP_COLOR_VAR.background).style('stroke', MAP_COLOR_VAR.background)
            .attr('stroke-width', NAMESPACE_NODE_CLEARANCE * 2);

        // Nodes
        const nodeGroup = layer('nodes').selectAll<SVGGElement, D3Node>('g.node')
            .data(d3Nodes, d => d.id).join('g').attr('class', 'node')
            .style('cursor', 'grab')
            .call(this._mapDrag)
            .on('mouseenter', (_event, d) => {
                this._hoveredNode = d.id;
                this._buildServiceMap(true);
            })
            .on('mouseleave', () => {
                this._hoveredNode = null;
                this._buildServiceMap(true);
                this._hideTooltip();
            });

        // Keep the expand arrow beside the body, in the same translated group, rather than inside
        // it. This keeps it after the body in tab order and out of a button-role body, whose
        // children assistive technology does not expose.
        const nodeBodies = nodeGroup.selectAll<SVGGElement, D3Node>('g.node-body')
            .data(d => [d]).join(enter => enter.append('g').attr('class', 'node-body'));
        nodeBodies.filter(d => d.kind === 'namespace' || d.kind === 'undisclosedNamespace')
            .on('mouseenter', (event, d) => {
                if (this._nodeCard) return;
                // Rebuilt from the current state when a click toggles the highlight under the pointer.
                const show = (at?: MouseEvent) => {
                    const body = d.kind === 'namespace'
                        ? namespaceTrafficTooltip(this._graphRef.nodeMap.get(d.id)!.internal!)
                        : collapsedNamespaceTooltip(d.shortName);
                    const hints = [this._pinnedNodes.has(d.id) ? RELEASE_HIGHLIGHT_TOOLTIP_HINT : HIGHLIGHT_TOOLTIP_HINT,
                        NAMESPACE_TOOLTIP_HINT];
                    this._showNodeTooltip(at, d.shortName, body, hints);
                };
                show(event);
                this._refreshNodeTooltip = show;
            })
            .on('mousemove', event => this._positionTooltip(event))
            .on('mouseleave', () => this._hideTooltip());
        const foldedTitles: { text: SVGTextElement; width: number }[] = [];
        nodeBodies.each(function (this: SVGGElement, d: D3Node) {
            const g = d3.select(this);
            // Metadata changes update the glyph, but preserve its group, handlers and position.
            // serviceOnly picks the shape, and a flow can turn a Service node into a workload one
            // with neither the node nor any edge changing.
            const appearance = JSON.stringify([d.kind, d.shortName, d.kind === 'namespace' ? null : d.detail,
                d.serviceOnly, d.hideNamespace]);
            if (g.attr('data-appearance') === appearance) return;
            g.attr('data-appearance', appearance);
            // A touch keeps its original target until release. Update Service and workload
            // glyphs in place so touchend still bubbles to the node's drag listener.
            if (d.kind !== 'workload') g.selectAll('*').remove();
            if (d.kind === 'external' || d.kind === 'undisclosed') {
                const { hw: radius } = nodeHalfSize(d);
                const stroke = d.kind === 'external' ? MAP_COLOR_VAR.externalStroke : MAP_COLOR_VAR.undisclosedStroke;
                const fill = d.kind === 'external' ? MAP_COLOR_VAR.externalFill : MAP_COLOR_VAR.undisclosedFill;
                g.append('circle').attr('r', radius).style('fill', fill).style('stroke', stroke).attr('stroke-width', 2);
                const label = g.append('text').attr('dy', 4).attr('text-anchor', 'middle').style('fill', stroke).attr('font-size', '11px').attr('font-weight', '600');
                if (d.kind === 'undisclosed') {
                    // A static marker only: there is no namespace to name, so there is nothing
                    // actionable to say and no tooltip behind it. The label already carries the
                    // meaning.
                    appendLock(g, -6, -24, stroke);
                    label.text(d.shortName);
                    g.append('text').text(d.detail).attr('dy', 19).attr('text-anchor', 'middle').style('fill', stroke).attr('font-size', '9px');
                } else {
                    label.text(d.shortName);
                }
                return;
            }
            const { hw, hh } = nodeHalfSize(d);
            if (d.kind === 'undisclosedNamespace' || d.kind === 'namespace') {
                // Both folded and withheld namespaces use the hull style. The lock marks
                // withheld contents; identified namespaces can expand into a real hull.
                g.append('rect').attr('x', -hw).attr('y', -hh).attr('width', hw * 2).attr('height', hh * 2)
                    .attr('rx', NODE_RX).attr('ry', NODE_RX)
                    .style('fill', MAP_COLOR_VAR.nsHullFill)
                    .style('stroke', MAP_COLOR_VAR.nsHullStroke)
                    .attr('stroke-width', 1).attr('stroke-dasharray', '4,2');
                const folded = d.kind === 'namespace';
                const titleX = -hw + NODE_PADDING_X + DISCLOSURE_TARGET;
                const title = g.append('text').text(d.shortName).attr('dy', -3)
                    .attr('x', folded ? titleX : LOCK_SIZE / 2 + 3).attr('text-anchor', folded ? 'start' : 'middle')
                    .style('fill', d.kind === 'namespace' ? MAP_COLOR_VAR.nodeText : MAP_COLOR_VAR.nsLabel)
                    .attr('font-size', '11px').attr('font-weight', '600');
                if (folded) foldedTitles.push({ text: title.node()!, width: hw - NODE_PADDING_X - titleX });
                if (d.kind === 'undisclosedNamespace') appendLock(g, -textWidth(d.shortName, 11) / 2 - LOCK_SIZE / 2 + 3, -13, MAP_COLOR_VAR.nsLabel);
                g.append('text').attr('class', d.kind === 'namespace' ? 'node-detail' : null).text(d.detail)
                    .attr('dy', 15).attr('text-anchor', folded ? 'start' : 'middle').attr('lengthAdjust', 'spacingAndGlyphs')
                    .style('fill', MAP_COLOR_VAR.nodeNamespaceText).attr('font-size', '9px');
                return;
            }
            // A node that is only ever a destination Service is a pill, where a workload is a
            // rounded rectangle. Same bounding box, so collision and hulls need no case; edges get
            // one in nodeBoundary, because they end on the curve.
            const rx = d.serviceOnly ? hh : NODE_RX;
            g.selectAll('rect').data([d]).join('rect')
                .attr('x', -hw).attr('y', -hh).attr('width', hw * 2).attr('height', hh * 2).attr('rx', rx).attr('ry', rx)
                .style('fill', MAP_COLOR_VAR.nodeFill).style('stroke', MAP_COLOR_VAR.nodeStroke).attr('stroke-width', 1.5);
            g.selectAll('text').data(d.hideNamespace ? [d.shortName] : [d.shortName, d.detail]).join('text')
                .text(label => label).attr('dy', (_, i) => i ? 13 : d.hideNamespace ? 0 : -3)
                .attr('dominant-baseline', d.hideNamespace ? 'central' : null).attr('text-anchor', 'middle')
                .style('fill', (_, i) => i ? MAP_COLOR_VAR.nodeNamespaceText : MAP_COLOR_VAR.nodeText)
                .attr('font-size', (_, i) => i ? '9px' : '12px').attr('font-weight', (_, i) => i ? null : '600');
        });

        // Measure newly drawn titles together, before writing any lengths or starting the simulation.
        const titleLengths = foldedTitles.map(({ text, width }) =>
            Math.min(text.getComputedTextLength?.() || textWidth(text.textContent ?? '', 11), width));
        foldedTitles.forEach(({ text }, i) => {
            text.setAttribute('lengthAdjust', 'spacingAndGlyphs');
            text.setAttribute('textLength', String(titleLengths[i]));
        });

        nodeGroup.each((d, index, groups) => {
            const group = d3.select(groups[index]);
            // The arrow is the only expand control. The rest of the folded body drags the node,
            // toggles its kept highlight on a click, shows its traffic tooltip and opens its card on a
            // right-click.
            if (d.kind === 'namespace') {
                group.selectAll<SVGGElement, D3Node>('g.namespace-expand').data([d]).join(enter => {
                    const button = enter.append('g').attr('class', 'namespace-expand')
                        .attr('role', 'button').attr('tabindex', 0).attr('aria-expanded', 'false')
                        .style('cursor', 'pointer');
                    button.append('title').text(`Expand namespace ${d.namespace}`);
                    button.append('rect').attr('x', -DISCLOSURE_TARGET / 2).attr('y', -DISCLOSURE_TARGET / 2)
                        .attr('width', DISCLOSURE_TARGET).attr('height', DISCLOSURE_TARGET).attr('fill', 'transparent');
                    button.append('path').attr('d', DISCLOSURE_TRIANGLE).style('fill', MAP_COLOR_VAR.nodeStroke);
                    return button;
                })
                    .attr('aria-label', `Expand namespace ${d.namespace}`)
                    .attr('transform', `translate(${-nodeHalfSize(d).hw + NODE_PADDING_X + DISCLOSURE_TARGET / 2},-7)`)
                    .on('click keydown', (event: MouseEvent | KeyboardEvent) => {
                        if (!isNodeActivation(event)) return;
                        event.preventDefault();
                        event.stopPropagation();
                        this._toggleNamespace(d.namespace, event instanceof KeyboardEvent);
                    });
            }
        });
        // After the arrows exist, since they carry the counts for assistive technology.
        syncNamespaceCounts(svg, graph);
        this._bindNodeActions();
        const applyHighlight = (highlighted: Set<string>, edges: WorkloadEdge[]) => {
            const connected = new Set(highlighted);
            for (const e of edges) {
                if (highlighted.has(e.source) || highlighted.has(e.target)) {
                    connected.add(e.source); connected.add(e.target);
                }
            }
            const hoveredEdge = this._hoveredEdgeKey ? this._graphRef.edgeMap.get(this._hoveredEdgeKey) : undefined;
            if (hoveredEdge) {
                connected.add(hoveredEdge.source); connected.add(hoveredEdge.target);
            }
            const hasHighlight = highlighted.size > 0 || !!hoveredEdge;
            nodeGroup.attr('opacity', d => !hasHighlight || connected.has(d.id) ? 1 : 0.2);
            namespaceBackings.attr('opacity', d => !hasHighlight || connected.has(d.id) ? 1 : 0);
            const edgeOpacity = (d: D3Link) => !hasHighlight || d.edgeKey === this._hoveredEdgeKey
                || highlighted.has((d.source as D3Node).id) || highlighted.has((d.target as D3Node).id) ? 1 : 0.1;
            linkPaths.attr('opacity', edgeOpacity);
            edgeLabelGroups.attr('opacity', edgeOpacity);
        };
        this._applyMapHighlight = applyHighlight;
        applyHighlight(highlightedNodes, shownEdges);

        const updateHulls = () => {
            for (const { namespace, nodes, boundary, header } of nsGroups) {
                const { left, top, right, bottom } = nodeBounds(
                    nodes, nodeHalfSize, NAMESPACE_BOUNDS_PADDING, this._namespaceMinWidth(namespace),
                );
                boundary.attr('x', left).attr('y', top)
                    .attr('width', right - left).attr('height', bottom - top);
                header.attr('transform', `translate(${left + 8},${top + 2})`);
            }
        };

        const shownLabels = () => edgeLabelGroups.filter(function () { return this.getAttribute('display') !== 'none'; });
        const placeLabels = (groups: d3.Selection<SVGGElement, D3Link, SVGGElement, null>, nodeIndex: NodeIndex) => {
            groups.attr('transform', d => labelTransform(d, nodeIndex));
        };
        // A label is a detail of its edge: drawn while the edge is hovered or selected, or while
        // either end is highlighted. Hidden ones are not placed, which also keeps them out of the
        // per-tick cost of a large map.
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        const self = this;
        const updateLabels = () => {
            const highlighted = this._lastHighlighted;
            const revealed: SVGGElement[] = [];
            edgeLabelGroups.each(function (d) {
                const shown = highlighted.has((d.source as D3Node).id) || highlighted.has((d.target as D3Node).id)
                    || d.edgeKey === self._selectedEdgeKey || d.edgeKey === self._hoveredEdgeKey;
                const hidden = this.getAttribute('display') === 'none';
                if (shown === !hidden) return;
                if (shown) { this.removeAttribute('display'); revealed.push(this); } else this.setAttribute('display', 'none');
            });
            if (revealed.length) placeLabels(edgeLabelGroups.filter(function () { return revealed.includes(this); }), new NodeIndex(d3Nodes));
        };
        this._updateEdgeLabels = updateLabels;
        const draw = () => {
            const nodeIndex = new NodeIndex(d3Nodes);
            linkPaths.each(function (d) {
                const path = edgePath(d);
                this.setAttribute('d', path);
                edgeHitPathsByKey.get(d.edgeKey)!.setAttribute('d', path);
            });
            placeLabels(shownLabels(), nodeIndex);
            namespaceBackings.attr('transform', d => `translate(${d.x},${d.y})`);
            nodeGroup.attr('transform', d => `translate(${d.x},${d.y})`);
            this._positionNodeCard();
            updateHulls();
        };
        this._drawServiceMap = draw;
        const finishLayout = () => {
            this._mapLayoutPending = false;
            this._mapLayoutFull = false;
            this._mapLayoutStatic = false;
            this._applyMapSeparation(d3Nodes);
            for (const n of this._settlePinned) { n.fx = null; n.fy = null; }
            this._settlePinned.clear();
            draw();
            container.attr('visibility', null);
            this._mapLayoutSnapshot?.remove();
            this._mapLayoutSnapshot = null;
            const namespace = this._keyboardToggleNamespace;
            this._keyboardToggleNamespace = null;
            if (namespace && this.shadowRoot?.activeElement === svg) {
                const control = this._expandedNamespaces.has(namespace)
                    ? headers.filter(([ns]) => ns === namespace).node()
                    : nodeGroup.filter(d => d.kind === 'namespace' && d.namespace === namespace).select<SVGGElement>('.namespace-expand').node();
                control?.focus({ preventScroll: true });
            }
        };

        const simulation = this._simulation ?? d3.forceSimulation<D3Node>();
        // Without a node to keep still there is nothing to settle around, so the layout is a
        // full one. So is an addition arriving while the previous full layout is still
        // running: pinning half-settled nodes would leave the map that way.
        const initial = d3Nodes.length === added.length;
        const full = !resetPositions && !namespaceTransition && (initial || (this._mapLayoutFull && simulation.alpha() >= simulation.alphaMin()));
        const continuingLayout = this._mapLayoutPending && simulation.alpha() >= simulation.alphaMin();
        for (const n of this._settlePinned) if (!nodeById.has(n.id)) this._settlePinned.delete(n);
        if (settling.size) simulation.force('anchorX', null).force('anchorY', null);
        const layoutLink = d3.forceLink<D3Node, D3Link>(layoutLinks).id(d => d.id).distance(link => {
            const source = link.source as D3Node, target = link.target as D3Node;
            // A distant peer must not pull a new member out of an established namespace.
            // Keep the cross-namespace span at its seeded length while the members settle.
            if (source.namespace !== target.namespace &&
                ((source.hideNamespace && previousWorkloadNamespaces.has(source.namespace)) ||
                 (target.hideNamespace && previousWorkloadNamespaces.has(target.namespace)))) {
                return Math.max(120, Math.hypot(source.x! - target.x!, source.y! - target.y!));
            }
            return 120;
        });
        // Remove old links before nodes: forceLink otherwise initializes stale endpoints.
        simulation.force('link', null).nodes(d3Nodes)
            .force('link', layoutLink)
            .force('charge', d3.forceManyBody<D3Node>().strength(-400).distanceMin(60).distanceMax(400))
            .force('collision', d3.forceCollide<D3Node>().radius(d => nodeCollideRadius(d) + 20))
            .force('cluster', (alpha: number) => clusterMapNodes(
                d3Nodes, n => inNamespaceHull(n) ? n.namespace : undefined, alpha,
            ))
            .on('tick', () => {
                if (this._mapLayoutStatic) {
                    // Compute a static layout without showing its intermediate positions.
                    // Batch ticks, but yield each frame so large maps keep the UI responsive.
                    const deadline = performance.now() + 8;
                    for (let i = 0; i < 32 && simulation.alpha() >= simulation.alphaMin() && performance.now() < deadline; i++) {
                        simulation.tick();
                    }
                    return;
                }
                draw();
            })
            .on('end', finishLayout);
        if (full) {
            simulation.force('center', d3.forceCenter<D3Node>(this._svgWidth / 2, this._svgHeight / 2))
                .force('anchorX', null).force('anchorY', null);
        } else if (settling.size) {
            // Fixed nodes cannot absorb forceCenter's correction. Anchor only the free nodes
            // near their seeds while bounded charge and collision separate overlaps.
            const anchors = new Map(d3Nodes.map(n => [n.id, { x: n.x!, y: n.y! }]));
            simulation.force('center', null)
                .force('anchorX', d3.forceX<D3Node>(n => anchors.get(n.id)!.x).strength(0.2))
                .force('anchorY', d3.forceY<D3Node>(n => anchors.get(n.id)!.y).strength(0.2));
        }
        if (!d3Nodes.length) {
            simulation.stop();
            finishLayout();
        } else if (settling.size && !resetPositions) {
            // Let hidden layouts and layouts with queued drops finish even under steady arrivals.
            if (full && initial) simulation.alpha(1);
            else if (namespaceTransition || !continuingLayout || (!this._mapLayoutStatic && !this._pendingDrops.length)) simulation.alpha(0.15);
            this._mapLayoutPending = true;
            this._mapLayoutFull = full;
            this._mapLayoutStatic = this._mapLayoutStatic || full || namespaceTransition;
            // A growing peer may still be temporarily pinned from a previous batch.
            for (const n of settling) {
                if (this._settlePinned.delete(n)) { n.fx = null; n.fy = null; }
            }
            // New arrivals must not freeze nodes that are still settling, including expanded workloads.
            if (!full && !continuingLayout) {
                for (const n of pinMapNodes(d3Nodes.filter(n => !settling.has(n)))) this._settlePinned.add(n);
            }
            simulation.alphaTarget(0).restart();
        } else if (newViewport && this._mapLayoutPending && simulation.alpha() >= simulation.alphaMin()) {
            // Continue an interrupted layout at its existing alpha and node positions.
            simulation.restart();
        }
        this._simulation = simulation;
        updateLabels();
        container.attr('visibility', this._mapLayoutStatic ? 'hidden' : null);
        draw();
    }

    // Live updates can change the tooltip size without moving the pointer.
    private _tooltipPointer?: { x: number; y: number };

    private _onTooltipResize = () => this._positionTooltip();

    private _positionTooltip(event?: MouseEvent) {
        const tip = this._tooltipEl;
        if (event) this._tooltipPointer = { x: event.clientX, y: event.clientY };
        if (!tip || !this._tooltipPointer) return;
        const { x, y } = this._tooltipPointer;
        // Exclude classic scrollbars before measuring the wrapped content.
        const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
        const viewportHeight = document.documentElement.clientHeight || window.innerHeight;
        tip.style.maxWidth = `${Math.min(320, viewportWidth)}px`;
        tip.style.maxHeight = `${viewportHeight}px`;
        const { width, height } = tip.getBoundingClientRect();
        const offset = (point: number, size: number, limit: number) =>
            point + 12 + size <= limit ? point + 12 : Math.max(0, Math.min(point - 12 - size, limit - size));
        tip.style.left = `${offset(x, width, viewportWidth)}px`;
        tip.style.top = `${offset(y, height, viewportHeight)}px`;
    }

    // A tooltip can open between timer ticks. Apply the deadline at render time.
    private _entryRate(entry: FlowEntry) {
        if (entry.samples.length < 2) return '—';
        return formatBitRate(entryBitRate(entry, this._rateTime));
    }

    private _edgeRate(edge: WorkloadEdge) {
        if (!edge.connections.some(entry => entry.samples.length >= 2)) return '—';
        const now = this._rateTime;
        return formatBitRate(edge.connections.reduce((sum, entry) => sum + entryBitRate(entry, now), 0));
    }

    private _showEdgeTooltip(edge: WorkloadEdge, event?: MouseEvent) {
        const tip = this._tooltipEl;
        if (!tip) return;
        const div = (text: string) => {
            const e = document.createElement('div');
            e.textContent = text;
            return e;
        };
        tip.replaceChildren();
        const header = div(`${nodeLabel(this._graphRef, edge.source)} → ${nodeLabel(this._graphRef, edge.target)}`);
        header.style.fontWeight = '600';
        header.style.marginBottom = '4px';
        tip.append(header);
        const ports = div(edgeDestPorts(edge) || '-');
        ports.className = 'map-tooltip-ports';
        tip.append(ports);
        tip.append(div(countOf(edge.connectionCount, 'connection', edge.estimated)));
        tip.append(div(`↑ ${formatBytes(edge.totalBytesForward)}   ↓ ${formatBytes(edge.totalBytesReverse)}`));
        if (this._showRate) tip.append(div(`${this._rateLabel}: ${this._edgeRate(edge)}`));
        if (edge.denied) tip.append(div(`${shownCount(edge.denied, edge.estimated)} denied`));
        else if (edge.connections.some(isDenied)) tip.append(div('Denied earlier'));
        if (edge.estimated) tip.append(div(ESTIMATE_NOTE));
        tip.append(div(CONNECTION_OUTCOMES.filter(o => edge.outcomes.has(o)).join(' · ')));
        tip.append(tooltipHint(EDGE_TOOLTIP_HINT));
        this._positionTooltip(event);
        tip.style.opacity = '1';
    }

    /**
     * The collapsed-node tooltip, in the same panel the edge tooltip uses.
     *
     * Not an SVG <title>, which is what this was first built with: the browser's native tooltip
     * looks nothing like the edge panel a few pixels away, and it takes about a second to appear.
     * Assistive technology gets a description instead, from aria-description: a withheld
     * Namespace's body carries its tooltip text, and a folded Namespace's expand arrow carries
     * only its internal connection and verdict counts, not the byte count or the hints. A <title>
     * as well would pop a native tooltip on top of this one.
     */
    private _showNodeTooltip(event: MouseEvent | undefined, heading: string, body: string, hints: string[]) {
        const tip = this._tooltipEl;
        if (!tip) return;
        // textContent, not innerHTML: a namespace name is server-supplied data, not markup.
        tip.replaceChildren();
        const header = document.createElement('div');
        header.textContent = heading;
        header.style.fontWeight = '600';
        header.style.marginBottom = '4px';
        const text = document.createElement('div');
        text.textContent = body;
        text.className = 'node-tooltip-body';
        text.style.maxWidth = '260px';
        tip.append(header, text);
        tip.append(...hints.map(tooltipHint));
        this._hoveredEdgeKey = null;
        this._positionTooltip(event);
        tip.style.opacity = '1';
    }

    // Redraws the visible Namespace tooltip in place, or is unset while none is shown.
    private _refreshNodeTooltip?: () => void;

    private _hideTooltip() {
        this._hoveredEdgeKey = null;
        this._refreshNodeTooltip = undefined;
        this._tooltipPointer = undefined;
        if (this._tooltipEl) this._tooltipEl.style.opacity = '0';
    }

    // ── Render helpers ────────────────────────────────────────────────────────

    private _renderMultiSelect(
        label: string,
        options: string[],
        selected: string[],
        open: boolean,
        onToggleOpen: () => void,
        onToggle: (v: string) => void,
        hint?: string,
        resolveTyped?: (text: string) => TypedName,
        noneSeen = false,
    ) {
        const displayText = selected.length === 0 ? 'All' : selected.length <= 2 ? selected.join(', ') : `${selected.slice(0, 2).join(', ')} +${selected.length - 2}`;
        if (open && !this._menuRows) {
            this._menuRows = { ...searchFilterOptions(options, selected, this._menuQuery), options, selected: [...selected] };
        }
        const shown = open && this._menuRows ? this._menuRows : { items: [], more: false, options: [], selected: [] };
        // A name typed in the search box can be selected even if no flow shows it yet: the Flow
        // Aggregator applies the filter, so it matches traffic that has not arrived. Offered unless
        // it is already an option; a reason is given for an invalid one only when nothing matches,
        // so that typing towards an existing option is not interrupted.
        const text = this._menuQuery.trim();
        const typed: TypedName = open && text && resolveTyped ? resolveTyped(text) : {};
        const addable = typed.value !== undefined && !shown.options.includes(typed.value) ? typed.value : undefined;
        const add = (value: string) => {
            if (!selected.includes(value)) onToggle(value);
            this._menuQuery = '';
            // Adding by the button removes it, which would leave the keyboard focus nowhere.
            void this.updateComplete.then(() => this.renderRoot.querySelector<HTMLInputElement>('.multiselect-search')?.focus());
        };
        return html`
            <div class="multiselect">
                <span class="multiselect-label">${label}</span>
                <button type="button" class="field-select multiselect-btn" title=${hint ?? nothing} @click=${() => { this._menuQuery = ''; onToggleOpen(); }}>
                    ${displayText}
                </button>
                ${open && (hint || shown.options.length > 0 || resolveTyped) ? html`
                    <div class="multiselect-dropdown">
                        ${hint ? html`<div class="multiselect-hint">${hint}</div>` : nothing}
                        ${shown.options.length > 0 || resolveTyped ? html`
                            <input class="field-input multiselect-search" type="text" placeholder=${resolveTyped ? 'Search or type a name' : 'Search'} aria-label=${`Search ${label}`}
                                .value=${this._menuQuery} @input=${(e: Event) => { this._menuQuery = (e.target as HTMLInputElement).value; }}
                                @keydown=${(e: KeyboardEvent) => { if (e.key === 'Enter' && typed.value !== undefined) { e.preventDefault(); add(typed.value); } }} />
                        ` : nothing}
                        ${addable !== undefined ? html`
                            <button type="button" class="multiselect-add" @click=${() => add(addable)}>+ Add "${addable}"</button>
                        ` : typed.error && shown.items.every(i => shown.selected.includes(i)) ? html`<div class="multiselect-hint">${typed.error}</div>` : nothing}
                        ${resolveTyped && noneSeen && shown.options.length === 0 && !text ? html`
                            <div class="multiselect-hint">${Object.keys(this._peerFilter).length > 0 ? NONE_SEEN_FILTERED_HINT : NONE_SEEN_HINT}</div>
                        ` : nothing}
                        ${shown.items.map(opt => html`
                            <label class="multiselect-option ${selected.includes(opt) ? 'selected' : ''}">
                                <input type="checkbox" .checked=${selected.includes(opt)} @change=${() => onToggle(opt)} style="accent-color: var(--antrea-color-primary, #0079b8)" />
                                ${opt}
                            </label>
                        `)}
                        ${shown.more ? html`<div class="multiselect-hint">${this._menuQuery.trim() ? 'More matches, keep typing' : 'More options, type to search'}</div>` : nothing}
                    </div>
                ` : nothing}
            </div>
        `;
    }

    /** Whether a scope is selected and no name of a kind was seen in it. */
    private _noneSeen(names: unknown[]): boolean {
        return this._scope !== null && names.length === 0;
    }

    private _toggleSelection<T extends string>(current: T[], value: T): T[] {
        return current.includes(value) ? current.filter(v => v !== value) : [...current, value];
    }

    private _closeScopeMenu() {
        this.renderRoot.querySelector('antrea-namespace-picker')?.close();
    }

    /** Both flow views share the observed Namespace picker. It shows a placeholder while the
     * page has no scope. */
    private _renderScopeSelect() {
        return html`
            <antrea-namespace-picker
                label="Show flows of" inputId="observed-ns"
                .access=${this._flowAccess}
                .scope=${this._clusterWide ? SCOPE_ALL : this._observedNs}
                .offerAll=${this._offerAll}
                .note=${this._scopeNote?.text ?? ''}
                @antrea-scope-select=${(e: CustomEvent<ScopeSelectDetail>) => this._onScopeChange(e.detail.value, e.detail.typed)}>
            </antrea-namespace-picker>
        `;
    }

    /** What the page shows in place of the flow list or the map while no scope is selected: an
     * explanation, including for the user who may observe no namespace at all, whose empty list
     * is a real answer rather than a failure. */
    private _renderScopeEmptyState() {
        if (!this._flowAccessLoaded && !this._scopeError) {
            return html`<p class="text-muted">Loading the namespaces you may observe flows in…</p>`;
        }
        // Only when the candidates are known and there are none: unknown candidates are not proof
        // the user holds nothing.
        const none = this._flowAccess !== null && this._flowAccess.candidates?.length === 0
            && this._flowAccess.clusterWide === 'denied';
        return html`
            <p class="text-muted">${none ? NO_OBSERVABLE_NAMESPACES_MESSAGE(this._following) : SELECT_SCOPE_MESSAGE}</p>
            ${mayNameNamespace(this._flowAccess) ? html`<p class="text-muted">${UNKNOWN_NAMESPACES_NOTE}</p>` : nothing}
        `;
    }

    private _renderStatus() {
        const success = 'var(--antrea-color-success, #60b515)';
        const warning = 'var(--antrea-color-warning, #f5a623)';
        const danger = 'var(--antrea-color-danger, #f54f47)';
        // A finite query's dot follows the query state, like its text: _connected only says the
        // response has started, while the query is still loading.
        const statusColor = this._following
            ? (this._connected ? success : this._reconnecting ? warning : danger)
            : ({ idle: warning, loading: warning, complete: success, error: danger }[this._queryState]);
        const statusText = this._following
            ? (this._connected ? 'Connected' : this._paused ? 'Paused' : this._reconnecting ? 'Reconnecting' : 'Disconnected')
            : ({ idle: 'Select a scope', loading: 'Loading', complete: 'Query complete', error: 'Query failed' }[this._queryState]);
        return html`
            <div class="status-row">
                <span style="display:inline-flex;align-items:center;gap:6px">
                    <span class="status-dot" style="background-color:${statusColor}"></span>
                    ${statusText}
                </span>
                ${connectionSummary(this._entries)}
                <span class="text-muted">${this._following ? `Records received since ${this._since}` : 'Query results'}</span>
                ${!this._following ? html`<span>${this._snapshotCount} snapshots received</span>` : nothing}
            </div>
        `;
    }

    private _renderFilters() {
        return html`
            <div class="filter-bar">
                <div class="filter-row">
                    <div class="filter-group">${this._renderScopeSelect()}</div>
                    <fieldset class="endpoint-group">
                        <legend class="field-label" title=${ENDPOINT_HINT}>Endpoint</legend>
                        <div class="field-group" style="min-width:170px">
                            <select class="field-select" aria-label="Which endpoint" title=${this._pendingServices.length > 0 ? SOURCE_WITH_SERVICES_HINT : ENDPOINT_HINT} .value=${this._pendingDirection} @change=${(e: Event) => { this._pendingDirection = (e.target as HTMLSelectElement).value as FlowFilterDirection; }}>
                                <option value="both">Source or destination</option>
                                <option value="from" ?disabled=${this._pendingServices.length > 0} title=${this._pendingServices.length > 0 ? SOURCE_WITH_SERVICES_HINT : nothing}>Source</option>
                                <option value="to">Destination</option>
                            </select>
                        </div>
                        ${this._renderMultiSelect('Namespaces', this._availableNs, this._pendingNs, this._nsOpen, () => { this._nsOpen = !this._nsOpen; this._podOpen = false; this._svcOpen = false; this._closeScopeMenu(); }, v => { this._pendingNs = this._toggleSelection(this._pendingNs, v); }, NAMESPACES_HINT, typedNamespace, this._noneSeen(this._seenNames.namespaces()))}
                        ${this._renderMultiSelect('Pods', this._availablePods, this._pendingPods, this._podOpen, () => { this._podOpen = !this._podOpen; this._nsOpen = false; this._svcOpen = false; this._closeScopeMenu(); }, v => { this._pendingPods = this._toggleSelection(this._pendingPods, v); }, IDENTIFIED_ONLY_HINT, typedPod, this._noneSeen(this._seenNames.pods()))}
                        <div class="field-group" style="min-width:180px">
                            <label class="field-label" title=${IDENTIFIED_ONLY_HINT}>Pod labels</label>
                            <input class="field-input" type="text" .value=${this._pendingPodLabel} placeholder="app=frontend,version!=v2" @input=${(e: Event) => { this._pendingPodLabel = (e.target as HTMLInputElement).value; }} />
                        </div>
                        <div class="field-group" style="min-width:160px">
                            <label class="field-label">IPs</label>
                            <input class="field-input" type="text" .value=${this._pendingIps} placeholder="10.0.0.1, 10.0.0.0/24" @input=${(e: Event) => { this._pendingIps = (e.target as HTMLInputElement).value; }} />
                        </div>
                    </fieldset>
                    <div class="filter-group">
                        ${this._renderMultiSelect('Services', this._pendingDirection === 'from' ? [] : this._availableServices, this._pendingServices, this._svcOpen, () => { this._svcOpen = !this._svcOpen; this._nsOpen = false; this._podOpen = false; this._closeScopeMenu(); }, v => { this._pendingServices = this._toggleSelection(this._pendingServices, v); }, this._pendingDirection === 'from' ? SERVICES_UNDER_SOURCE_HINT : undefined, this._pendingDirection === 'from' ? undefined : text => typedService(text, this._observedNs), this._noneSeen(this._seenNames.services()))}
                        <div class="field-group" style="min-width:140px">
                            <label class="field-label">Flow Type</label>
                            <select class="field-select" .value=${this._pendingFlowType} @change=${(e: Event) => { this._pendingFlowType = (e.target as HTMLSelectElement).value as FlowTypeName | ''; }}>
                                <option value="">All</option>
                                <option value="intra-node">${flowTypeLabel[FlowType.IntraNode]}</option>
                                <option value="inter-node">${flowTypeLabel[FlowType.InterNode]}</option>
                                <option value="to-external">${flowTypeLabel[FlowType.ToExternal]}</option>
                                <option value="from-external">${flowTypeLabel[FlowType.FromExternal]}</option>
                            </select>
                        </div>
                    </div>

                    <fieldset class="outcome-group">
                        <legend class="field-label" title="Leave all unchecked to include every verdict.">Policy verdict</legend>
                        ${POLICY_OUTCOMES.map(({ value, label, hint }) => html`
                            <label title=${hint}>
                                <input type="checkbox" .value=${value} .checked=${this._pendingOutcomes.includes(value)}
                                    @change=${() => { this._pendingOutcomes = this._toggleSelection(this._pendingOutcomes, value); }} />
                                ${label}
                            </label>
                        `)}
                    </fieldset>

                    <div class="filter-actions">
                        <antrea-button type="button" @click=${this._onApplyFilters}>Apply Filters</antrea-button>
                        <antrea-button type="button" action="outline" @click=${this._onResetFilters}>Reset</antrea-button>
                    </div>
                </div>
                <div class="flow-warnings">
                    ${this._droppedCount > 0 ? html`<span class="warn">${countOf(this._droppedCount, 'flow record')} dropped by the source. Bytes and counts may be partial.</span>` : nothing}
                    ${this._evictionWarning && this._following ? html`<span class="warn">Store limit reached, oldest entries evicted. Bytes and counts may be partial.</span>` : nothing}
                    ${!this._following && this._truncated ? html`<span class="warn">Result truncated at ${this._resultLimit} records. Counts may be partial and some connections may show partial totals. ${NARROW_QUERY_HINT}</span>` : nothing}
                    ${!this._following && this._evictionWarning ? html`<span class="warn">Store limit reached, so counts may be partial and the oldest connections are missing or show partial totals. ${NARROW_QUERY_HINT}</span>` : nothing}
                </div>
            </div>
        `;
    }

    private _renderFlowList() {
        const sorted = this._filteredSortedFlows();
        const start = this._flowPage * FLOWS_PER_PAGE;
        const onSort = (field: SortField) => {
            if (this._sortField === field) this._sortDir = this._sortDir === 'asc' ? 'desc' : 'asc';
            else { this._sortField = field; this._sortDir = 'asc'; }
            this._flowPage = 0;
        };
        // Plugin-inserted columns (via registerFlowTableColumnsProcessor) have no `field`, so
        // they render but aren't sortable — see BASE_COLUMNS' comment. Each processor is
        // isolated: a throwing plugin drops its own contribution instead of breaking the page.
        const baseColumns: FlowTableColumn[] = this._following ? [...BASE_COLUMNS] : BASE_COLUMNS.map(col => col.key === 'lastSeen'
            ? { ...col, render: (entry: FlowEntry) => new Date(entry.flow.endTs).toLocaleString() }
            : col);
        const metrics: FlowTableColumn[] = [
            { key: 'connections', label: 'Connections', render: ({ identities }) => identities?.estimated
                ? html`<span title=${ESTIMATE_NOTE}>${shownCount(identities.connections, true)}</span>`
                : shownCount(identities?.connections ?? 0) },
            { key: 'packetsFwd', label: 'Packets (Fwd)', render: e => String(e.flow.stats.packetTotalCount) },
            { key: 'packetsRev', label: 'Packets (Rev)', render: e => String(e.flow.reverseStats.packetTotalCount) },
        ];
        if (this._showRate) metrics.push({
            key: 'throughput', label: this._rateLabel, render: e => this._entryRate(e),
        });
        baseColumns.splice(baseColumns.findIndex(col => col.key === 'bytesRev') + 1, 0, ...metrics);
        const columns: (FlowTableColumn & { field?: SortField })[] =
            this.flowTableColumnsProcessors.reduce((cols, fn) => {
                try {
                    return fn(cols);
                } catch (e) {
                    console.error('plugin flow table columns processor threw, skipping it', e);
                    return cols;
                }
            }, baseColumns);
        return html`
            <div style="display:flex;flex-direction:column;gap:1rem;max-width:100%">
                <div class="flow-list-header">
                    <input class="flow-filter-input" type="text" placeholder="Filter flows…" .value=${this._textFilter}
                        @input=${(e: Event) => { this._textFilter = (e.target as HTMLInputElement).value; this._flowPage = 0; }} />
                    <span class="text-muted">${countOf(sorted.length, 'group')}</span>
                </div>
                <div class="flow-list-scroll">
                    <table class="data-table" part="table" style="min-width:1200px">
                        <thead><tr>${columns.map(col => html`
                            <th part="table-header-cell" class=${col.field ? 'sortable' : ''} @click=${() => { if (col.field) onSort(col.field); }}>
                                ${col.label}${col.field && this._sortField === col.field ? (this._sortDir === 'asc' ? ' ▲' : ' ▼') : ''}
                            </th>`)}</tr></thead>
                        <tbody>${sorted.slice(start, start + FLOWS_PER_PAGE).map(entry => html`<tr>
                            ${columns.map(col => html`<td part="table-cell">${col.render(entry)}</td>`)}
                        </tr>`)}</tbody>
                    </table>
                </div>
                ${renderPager(start, FLOWS_PER_PAGE, sorted.length, step => { this._flowPage += step; })}
            </div>
        `;
    }

    /** The entries that match the text filter, in sort order. Paging slices this, never _entries. */
    private _filteredSortedFlows(): FlowEntry[] {
        const m = this._sortedFlows;
        if (m && m.entries === this._entries && m.text === this._textFilter &&
            m.field === this._sortField && m.dir === this._sortDir) {
            return m.sorted;
        }
        const text = this._textFilter;
        const entries = text ? this._entries.filter(e => matchesText(e, text)) : this._entries;
        // Computing a key is costly for the endpoint columns, so it is done once per entry, not
        // once per comparison.
        const sign = this._sortDir === 'asc' ? 1 : -1;
        const sorted = entries.map(entry => ({ entry, key: sortValue(entry, this._sortField) }))
            .sort((a, b) => {
                const order = typeof a.key === 'number' && typeof b.key === 'number'
                    ? a.key - b.key : String(a.key).localeCompare(String(b.key));
                // Refreshing a connection moves it to the end of the store, even if its sort value is unchanged.
                return sign * order || a.entry.key.localeCompare(b.entry.key);
            })
            .map(k => k.entry);
        this._sortedFlows = { entries: this._entries, text, field: this._sortField, dir: this._sortDir, sorted };
        return sorted;
    }

    private _bindNodeActions() {
        if (!this._svgEl) return;
        d3.select(this._svgEl).selectAll<SVGGElement, D3Node>('g.node-body').each((node, index, elements) => {
            const anchor = elements[index];
            // A member of an expanded Namespace has every edge drawn already, so it keeps no highlight.
            const highlightable = !node.hideNamespace;
            // A folded Namespace's arrow sits beside its body, so neither a highlight nor a card
            // ever takes over expanding. A withheld Namespace's tooltip names the grant that would
            // disclose it, which its description carries for assistive technology.
            let description: string | null = null;
            if (node.kind === 'undisclosedNamespace') description = collapsedNamespaceTooltip(node.shortName);
            if (node.kind === 'undisclosed') description = node.detail;
            d3.select<SVGGElement, D3Node>(anchor)
                .attr('role', 'button').attr('tabindex', 0)
                .attr('aria-label', highlightable ? nodeHighlightLabel(node) : nodeName(node))
                .attr('aria-pressed', highlightable ? String(this._pinnedNodes.has(node.id)) : null)
                .attr('aria-description', description)
                .attr('aria-haspopup', highlightable ? null : 'dialog')
                .attr('aria-keyshortcuts', 'Shift+F10')
                // A left click, Enter, Space, and a click with detail 0, which is what a screen reader
                // sends to activate a button, toggle the node's kept highlight. A drag does not: D3
                // swallows the click that ends it. A card opens on a right-click, on the ContextMenu
                // key, which sends contextmenu itself, and on Shift+F10, handled here because not every
                // browser sends contextmenu for it. That keydown is cancelled, and the contextmenu that
                // a browser still sends for it is swallowed wherever it lands, since focus has already
                // moved to the card. If focus returns to the node while its card is open, the
                // ContextMenu key keeps that card. A right-click closes it on pointerdown and opens
                // it again on contextmenu. A node that keeps no highlight opens its card on Enter,
                // Space or a click with detail 0, while a real left click is left to the node's drag.
                // A finger tap is a click, and iOS and iPadOS Safari send no contextmenu on long-press,
                // so touch users there cannot open a card.
                .on('click.nodeAction keydown.nodeAction contextmenu.nodeAction', (event: MouseEvent | KeyboardEvent, d) => {
                    if (event.type === 'contextmenu') {
                        if (this._nodeCard?.anchor === anchor) event.preventDefault();
                        else this._openNodeCard(event, anchor, d);
                        return;
                    }
                    if (event instanceof KeyboardEvent && isShiftF10(event)) {
                        event.preventDefault();
                        if (!event.repeat) {
                            this._openNodeCard(event, anchor, d);
                            this._swallowKeyboardContextMenu();
                        }
                        return;
                    }
                    if (!isNodeActivation(event)) return;
                    if (highlightable) {
                        event.preventDefault();
                        this._toggleKeptHighlight(d.id);
                    } else if (event instanceof KeyboardEvent || event.detail === 0) {
                        this._openNodeCard(event, anchor, d);
                    }
                });
        });
    }

    private _swallowMenuAbort?: AbortController;

    // Cancels the one contextmenu event that a browser may send after Shift+F10, wherever it lands.
    // The listeners end at that contextmenu, or at the next pointer press or key other than the
    // Shift+F10 chord, so a later right-click opens a card normally.
    private _swallowKeyboardContextMenu() {
        this._swallowMenuAbort?.abort();
        const abort = new AbortController();
        this._swallowMenuAbort = abort;
        const root = this.shadowRoot!;
        const opts = { capture: true, signal: abort.signal };
        root.addEventListener('contextmenu', event => {
            event.preventDefault();
            event.stopPropagation();
            abort.abort();
        }, opts);
        root.addEventListener('pointerdown', () => abort.abort(), opts);
        root.addEventListener('keydown', event => {
            const { key } = event as KeyboardEvent;
            if (key !== 'F10' && key !== 'Shift') abort.abort();
        }, opts);
    }

    private _toggleKeptHighlight(id: string) {
        if (this._pinnedNodes.has(id)) this._pinnedNodes.delete(id);
        else this._pinnedNodes.add(id);
        this._buildServiceMap();
        this._refreshNodeTooltip?.();
        this.requestUpdate();
    }

    private _clearKeptHighlights() {
        if (!this._pinnedNodes.size) return;
        this._pinnedNodes.clear();
        this._buildServiceMap();
        this._refreshNodeTooltip?.();
        this.requestUpdate();
    }

    // Empty map space is the background and an expanded Namespace's hull. A click there releases
    // every kept highlight; nodes, edges and Namespace controls handle their own clicks, and D3
    // swallows the click that ends a pan or a drag.
    private _onMapClick = (event: MouseEvent) => {
        const target = event.target as Element;
        if (target !== event.currentTarget && !target.closest('.ns-hulls')) return;
        if (isNodeActivation(event)) this._clearKeptHighlights();
    };

    // One Escape does one thing. An open node card closes first, through its own listener, then
    // the edge details, and only then the kept highlights.
    private _onMapKeydown = (event: KeyboardEvent) => {
        if (event.key !== 'Escape' || this._nodeCard) return;
        if (!this._selectedEdgeKey) {
            this._clearKeptHighlights();
            return;
        }
        const focused = this.shadowRoot?.activeElement;
        this._selectedEdgeKey = null;
        // An edge drawn only while selected goes with its details, and may take the focus with it.
        void this.updateComplete.then(() => {
            if (focused && !focused.isConnected) this._svgEl?.focus({ preventScroll: true });
        });
    };

    private _openNodeCard(event: Event, anchor: SVGGElement, node: D3Node) {
        this._closeNodeCard();
        event.preventDefault();
        event.stopPropagation();
        const request = new AbortController();
        const selection = Object.freeze({
            ...nodeToSelection(node),
            flowEntries: this.nodeCardProviders.length ? nodeFlowEntries(this._graphRef, node.id) : undefined,
        });
        const reportSessionExpired = () => {
            if (!request.signal.aborted) this.dispatchSessionExpired();
        };
        const slots = loadNodeCardItems(this.nodeCardProviders, selection, request.signal, reportSessionExpired, () => this.requestUpdate());
        this._hideTooltip();
        this._selectedEdgeKey = null;
        const clipping = clippingAncestors(this._roHost);
        this._panNodeIntoView(anchor, node, clipping);
        this._nodeCard = {
            anchor, id: node.id, label: nodeName(node), heading: node.shortName, kind: nodeKindLabel(selection), slots, request, clipping,
        };
        // A scrolling ancestor can clip the anchor while it is still inside the viewport.
        const visibility = new IntersectionObserver(entries => {
            if (!request.signal.aborted && !entries[entries.length - 1].isIntersecting) this._closeNodeCard();
        });
        visibility.observe(anchor);
        const options = { passive: true, signal: request.signal };
        const resize = new ResizeObserver(this._positionNodeCard);
        for (const { element } of clipping) {
            resize.observe(element);
            // Scroll events inside a shadow root do not reach the window.
            element.addEventListener('scroll', this._positionNodeCard, options);
        }
        request.signal.addEventListener('abort', () => { visibility.disconnect(); resize.disconnect(); }, { once: true });
        window.addEventListener('scroll', this._positionNodeCard, options);
        window.addEventListener('resize', this._positionNodeCard, options);
        window.addEventListener('keydown', this._onNodeCardKey, options);
    }

    /** Focus never pans the map, so a key that opens a card can reach a node that is panned or
     * zoomed out of view: Shift+F10 or the ContextMenu key on any node, or Enter or Space on a
     * member of an expanded Namespace. Center a hidden node in the visible part of the map at the
     * current zoom. A node already in view leaves the map as it is. */
    private _panNodeIntoView(anchor: SVGGElement, node: D3Node, clipping: OpenNodeCard['clipping']) {
        if (!this._svgEl || !this._mapZoom || node.x === undefined || node.y === undefined) return;
        const { left, top, right, bottom } = visibleMapBounds(this._svgEl.getBoundingClientRect(), clipping);
        if (right <= left || bottom <= top) return;
        const body = anchor.getBoundingClientRect();
        if (body.right >= left && body.left <= right && body.bottom >= top && body.top <= bottom) return;
        const center = d3.pointer({ clientX: (left + right) / 2, clientY: (top + bottom) / 2 }, this._svgEl);
        d3.select(this._svgEl).call(this._mapZoom.translateTo, node.x, node.y, center);
    }

    private _onNodeCardKey = (event: KeyboardEvent) => {
        if (event.key === 'Escape') this._closeNodeCard(this._cardEl?.contains(this.shadowRoot?.activeElement ?? null));
    };

    private _closeNodeCard(restoreFocus = false) {
        if (!this._nodeCard) return;
        const { request, anchor } = this._nodeCard;
        this._nodeCard = null;
        request.abort();
        if (restoreFocus && anchor.isConnected) anchor.focus({ preventScroll: true });
    }

    private _positionNodeCard = () => {
        if (!this._nodeCard) return;
        const card = this._cardEl;
        const container = card?.parentElement;
        if (!card || !container) return;
        const map = container.getBoundingClientRect();
        const node = this._nodeCard.anchor.getBoundingClientRect();
        const { left, top, right, bottom } = visibleMapBounds(map, this._nodeCard.clipping);
        if (right < left || bottom < top || node.right < left || node.left > right || node.bottom < top || node.top > bottom) {
            this._closeNodeCard();
            return;
        }
        const scaleX = axisScale(map.width, container.offsetWidth);
        const scaleY = axisScale(map.height, container.offsetHeight);
        card.style.setProperty('--card-available-width', `${(right - left) / scaleX}px`);
        card.style.maxHeight = `${(bottom - top) / scaleY}px`;
        const width = card.offsetWidth * scaleX;
        const height = card.offsetHeight * scaleY;
        const gap = 8 * scaleX;
        const nextToNode = node.right + gap + width <= right ? node.right + gap : node.left - width - gap;
        const x = Math.max(left, Math.min(nextToNode, right - width));
        const y = Math.max(top, Math.min(node.top, bottom - height));
        card.style.left = `${(x - map.left) / scaleX - container.clientLeft}px`;
        card.style.top = `${(y - map.top) / scaleY - container.clientTop}px`;
    };

    /** The rows the map itself puts on a node's card, from the graph it already holds. They
     * re-render with the graph, so they follow live traffic while the card is open. */
    private _renderNodeCardDetails(node: WorkloadNode) {
        const row = (label: string, value: string) => html`<div><strong>${label}:</strong> ${value}</div>`;
        let about: TemplateResult | typeof nothing = nothing;
        switch (node.kind) {
            case 'namespace':
                about = html`<div>${namespaceTrafficTooltip(node.internal!)}</div>`;
                break;
            case 'undisclosedNamespace':
                about = html`<div>${collapsedNamespaceTooltip(node.shortName)}</div>`;
                break;
            case 'external':
                about = html`<div>Addresses outside the cluster, which have no Kubernetes identity to show.</div>`;
                break;
            case 'undisclosed':
                about = html`<div>Endpoints in the cluster that you are not authorized to identify.</div>`;
                break;
        }
        const { incoming, outgoing, sources, destinations, denied, sent, received, incomingPorts, estimated, incomingEstimated, outgoingEstimated, hasEdges } = nodeTraffic(this._graphRef, node.id);
        const ports = formatProtoPorts(incomingPorts);
        const total = incoming + outgoing;
        return html`
            ${about}
            <div class="node-card-section">All traffic with other nodes</div>
            ${total === 0 ? html`<div>${hasEdges ? `No records since ${this._since}` : 'None.'}</div>` : html`
                ${incoming ? row('Incoming', `${countOf(incoming, 'connection', incomingEstimated)} from ${countOf(sources.size, 'peer')}`) : nothing}
                ${outgoing ? row('Outgoing', `${countOf(outgoing, 'connection', outgoingEstimated)} to ${countOf(destinations.size, 'peer')}`) : nothing}
                ${row('Denied', `${shownCount(denied, estimated)} of ${countOf(total, 'connection', estimated)}`)}
                ${row('Bytes', `${formatBytes(sent)} sent · ${formatBytes(received)} received`)}`}
            ${ports && node.kind !== 'namespace' ? row('Incoming ports', ports) : nothing}
            ${estimated ? html`<div>${ESTIMATE_NOTE}</div>` : nothing}`;
    }

    private _renderNodeCard() {
        const card = this._nodeCard;
        const node = card && this._graphRef.nodeMap.get(card.id);
        if (!card || !node) return nothing;
        const pending = card.slots.includes(undefined);
        return html`<div class="node-card" role="dialog" aria-label=${`Details for ${card.label}`}
            @pointerdown=${(event: PointerEvent) => this._cardPointerEvents.add(event)}>
            <button type="button" class="edge-details-close" aria-label="Close node details"
                @keydown=${(event: KeyboardEvent) => {
                    if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
                }}
                @click=${() => this._closeNodeCard(true)}>✕</button>
            <div class="node-card-heading">
                ${card.kind ? html`<div class="node-card-kind">${card.kind}:</div>` : nothing}
                <div class="node-card-name">${card.heading}</div>
            </div>
            <div class="edge-details-rows">${this._renderNodeCardDetails(node)}</div>
            ${pending || card.slots.some(items => items?.length) ? html`
                <div class="edge-details-rows node-card-plugins">
                    ${card.slots.map(items => items?.map(item => item.kind === 'link'
                        ? html`<a href=${item.href}>${item.label}</a>`
                        : html`<div><strong>${item.label}:</strong> ${item.value}</div>`))}
                    ${pending ? html`<span role="status">Loading…</span>` : nothing}
                </div>` : nothing}
        </div>`;
    }

    private _renderEdgeExtra(edge: WorkloadEdge) {
        if (this.edgeExtraRenderers.length === 0) return nothing;
        const selection = edgeToSelection(edge, this._graphRef);
        const nodes = this.edgeExtraRenderers
            .map(fn => {
                try {
                    return fn(selection);
                } catch (e) {
                    console.error('plugin edge extra renderer threw, skipping it', e);
                    return null;
                }
            })
            .filter((n): n is Node => n !== null);
        return nodes.length ? html`<div class="edge-extra">${nodes}</div>` : nothing;
    }

    /** One destination-port group with its observed policy history. */
    private _renderConnection(entry: FlowEntry) {
        const { flow, verdicts, identities } = entry;
        const outcomes = verdicts.map(verdictOutcome);
        const { protocolNumber, destinationPort } = flow.transport;
        return html`
            <li class="edge-connection" style="--outcome-color:${EDGE_COLOR_VAR[outcomesRole(new Set(outcomes))]}">
                <strong>${getProtocolName(protocolNumber)}${destinationPort ? `/${destinationPort}` : ''}</strong>
                <div>Source: ${renderRedactable(flowSource(flow))}</div>
                <div>Destination: ${renderRedactable(flowDestination(flow))}</div>
                <div title=${identities?.estimated ? ESTIMATE_NOTE : nothing}>${countOf(identities?.connections ?? 0, 'connection', identities?.estimated)}
                    · ${shownCount(identities?.denied ?? 0, identities?.estimated)} denied
                    ${isDenied(entry) && !identities?.denied ? '(denied earlier)' : nothing}</div>
                <div>${formatBytes(forwardBytes(entry))} forward · ${formatBytes(reverseBytes(entry))} reverse</div>
                <div>${flow.stats.packetTotalCount} packets forward · ${flow.reverseStats.packetTotalCount} packets reverse</div>
                ${this._showRate ? html`<div>${this._rateLabel}: ${this._entryRate(entry)}</div>` : nothing}
                <ul class="connection-verdicts" aria-label="Policy verdicts">
                    ${verdicts.map(({ ingress, egress }, i) => {
                        const ingressInfo = formatPolicyInfo(ingress.name, ingress.action, flow.k8s.destinationDisclosure, ingress.type);
                        const egressInfo = formatPolicyInfo(egress.name, egress.action, flow.k8s.sourceDisclosure, egress.type);
                        return html`
                            <li style="--outcome-color:${EDGE_COLOR_VAR[OUTCOME_ROLES[outcomes[i]]]}">
                                <span class="connection-outcome">${outcomes[i]}</span>
                                ${ingressInfo ? html`<div>Ingress: ${ingressInfo}</div>` : nothing}
                                ${egressInfo ? html`<div>Egress: ${egressInfo}</div>` : nothing}
                            </li>`;
                    })}
                </ul>
            </li>`;
    }

    private async _openEdgeDetails(key: string) {
        if (!this._graphRef.edgeMap.has(key)) return;
        this._closeNodeCard();
        this._selectedEdgeKey = key;
        this._hideTooltip();
        await this.updateComplete;
        if (this._selectedEdgeKey === key) {
            this.renderRoot.querySelector<HTMLButtonElement>('.edge-details-close')?.focus({ preventScroll: true });
        }
    }

    private async _closeEdgeDetails() {
        const key = this._selectedEdgeKey;
        this._selectedEdgeKey = null;
        // An edge drawn only because it was selected is gone once the map redraws.
        await this.updateComplete;
        if (this._selectedEdgeKey !== null || !this._svgEl) return;
        const hitPath = d3.select(this._svgEl).selectAll<SVGPathElement, D3Link>('.edge-hit-targets path')
            .filter(d => d.edgeKey === key).node();
        (hitPath ?? this._svgEl).focus({ preventScroll: true });
    }

    private _renderEdgeDetails() {
        if (!this._selectedEdgeKey) return nothing;
        const edge = this._graphRef.edgeMap.get(this._selectedEdgeKey);
        if (!edge) return nothing;
        const count = edge.connections.length;
        const start = this._connectionPage * CONNECTIONS_PER_PAGE;
        return html`
            <section class="edge-details" aria-label="Edge details"
                @keydown=${(e: KeyboardEvent) => { if (e.key === 'Escape') void this._closeEdgeDetails(); }}>
                <button type="button" class="edge-details-close" aria-label="Close edge details"
                    @click=${this._closeEdgeDetails}>✕</button>
                <h3 class="edge-details-title">${nodeLabel(this._graphRef, edge.source)} → ${nodeLabel(this._graphRef, edge.target)}</h3>
                <div class="edge-details-rows">
                    <div><strong>${countOf(edge.connectionCount, 'connection', edge.estimated)}</strong> · ${Array.from(edge.flowTypes, ft => flowTypeLabel[ft] ?? 'Unknown').join(', ')}</div>
                    <div>${formatBytes(edge.totalBytesForward)} forward · ${formatBytes(edge.totalBytesReverse)} reverse</div>
                    ${edge.estimated ? html`<div>${ESTIMATE_NOTE}</div>` : nothing}
                    ${this._showRate ? html`<div><strong>${this._rateLabel}:</strong> ${this._edgeRate(edge)}</div>` : nothing}
                </div>
                ${renderPager(start, CONNECTIONS_PER_PAGE, count, step => { this._connectionPage += step; })}
                <ul class="edge-connections" aria-label="Groups">
                    ${edge.connections.slice(start, start + CONNECTIONS_PER_PAGE).map(entry => this._renderConnection(entry))}
                </ul>
                ${this._renderEdgeExtra(edge)}
            </section>
        `;
    }

    private _renderMapControl(label: string, onClick: () => void, icon: TemplateResult, atLimit = false, disabled = !this._entries.length) {
        return html`
            <button type="button" class="map-control-btn" part="map-control" aria-label=${label} title=${label}
                ?disabled=${disabled || this._mapLayoutStatic} aria-disabled=${atLimit ? 'true' : 'false'}
                @click=${onClick}>
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                    stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icon}</svg>
            </button>`;
    }

    private _renderServiceMap() {
        const extraEdgeSources = this._clusterWide
            ? 'Expanded namespaces, highlighted nodes, and selected edges'
            : 'Highlighted nodes and selected edges';
        return html`
            <div class="map-toolbar">
                <label for="map-edge-limit">Busiest edges (connections)</label>
                <div class="row map-toolbar-controls">
                    <select id="map-edge-limit" class="field-select" @change=${(event: Event) => {
                        this._busiestEdges.clear();
                        this._edgeLimit = Number((event.target as HTMLSelectElement).value);
                    }}>
                        ${[25, 50, 100, 200, 0].map(n => html`<option value=${n} .selected=${n === this._edgeLimit}>${n || 'All'}</option>`)}
                    </select>
                    <span class="map-edge-count">${this._shownEdgeCount} of ${this._totalEdgeCount} edges</span>
                    <span>Hover to highlight all of a node's edges and show their ports. Click a node to keep its highlight; click it again or click empty space to release it.
                        ${this._edgeLimit > 0 ? html`${extraEdgeSources} can show more than ${this._edgeLimit} edges.` : nothing}
                    </span>
                </div>
            </div>
            <div class="map-container">
                <svg id="graph-svg" tabindex="-1" class="map-svg" part="map-svg" width=${this._svgWidth} height=${this._svgHeight} aria-busy=${this._mapLayoutStatic ? 'true' : 'false'}
                    @click=${this._onMapClick} @keydown=${this._onMapKeydown}></svg>
                ${this._mapLayoutStatic && !this._mapLayoutSnapshot ? html`<div class="map-loading" role="status">Loading map…</div>` : nothing}
                <div id="graph-tooltip" class="map-tooltip" part="map-tooltip"></div>
                <div class="map-legend" part="map-legend">
                    <button type="button" class="map-legend-title" aria-expanded=${this._legendExpanded ? 'true' : 'false'}
                        aria-controls="map-legend-rows" @click=${() => { this._legendExpanded = !this._legendExpanded; }}>
                        <svg width="10" height="10" viewBox="-5 -5 10 10" aria-hidden="true">
                            <path d=${DISCLOSURE_TRIANGLE} transform=${this._legendExpanded ? 'rotate(90)' : nothing}/>
                        </svg>Legend
                    </button>
                    <div id="map-legend-rows" class="map-legend-rows" ?hidden=${!this._legendExpanded}>
                        ${POLICY_OUTCOMES.map(({ edgeRole, label }) => html`
                            <div class="legend-row"><svg width="24" height="6"><line x1="0" y1="3" x2="24" y2="3" style="stroke:${EDGE_COLOR_VAR[edgeRole]}" stroke-width="${EDGE_STROKE_WIDTH}"/></svg><span>${label}</span></div>
                        `)}
                        <div class="legend-row"><svg width="24" height="6"><line x1="0" y1="3" x2="24" y2="3" stroke="currentColor" stroke-width="2" stroke-dasharray="6 4"/></svg><span>Policy outcome varies by connection</span></div>
                        <div class="legend-row"><svg width="24" height="14"><rect x="1" y="1" width="22" height="12" rx="3" ry="3" style="fill:${MAP_COLOR_VAR.nsHullFill};stroke:${MAP_COLOR_VAR.nsHullStroke}" stroke-width="1" stroke-dasharray="4,2"/></svg><span>Namespace</span></div>
                        ${this._clusterWide ? html`
                            <div class="legend-row"><svg width="24" height="14"><rect x="1" y="1" width="22" height="12" rx="3" ry="3" style="fill:${MAP_COLOR_VAR.nsHullFill};stroke:${EDGE_COLOR_VAR.drop}" stroke-width="1" stroke-dasharray="4,2"/></svg><span>Collapsed namespace with denied internal connections</span></div>
                        ` : nothing}
                        <div class="legend-row"><svg width="24" height="14"><rect x="1" y="1" width="22" height="12" rx="6" ry="6" style="fill:${MAP_COLOR_VAR.nodeFill};stroke:${MAP_COLOR_VAR.nodeStroke}" stroke-width="1.5"/></svg><span>Service (destination only)</span></div>
                        <div class="legend-row"><svg width="24" height="14"><rect x="1" y="1" width="22" height="12" rx="3" ry="3" style="fill:${MAP_COLOR_VAR.nodeFill};stroke:${MAP_COLOR_VAR.nodeStroke}" stroke-width="1.5"/></svg><span>Workload</span></div>
                        <div class="legend-row"><svg width="24" height="14"><circle cx="12" cy="7" r="6" style="fill:${MAP_COLOR_VAR.externalFill};stroke:${MAP_COLOR_VAR.externalStroke}" stroke-width="1.5"/></svg><span>External</span></div>
                        <div class="legend-row"><svg width="24" height="14"><circle cx="12" cy="7" r="6" style="fill:${MAP_COLOR_VAR.undisclosedFill};stroke:${MAP_COLOR_VAR.undisclosedStroke}" stroke-width="1.5"/></svg><span>Undisclosed (in cluster)</span></div>
                    </div>
                </div>
                <div class="map-controls" part="map-controls" role="group" aria-label="Map controls">
                    ${this._clusterWide ? html`
                        ${this._renderMapControl('Collapse all namespaces', () => this._collapseAllNamespaces(), svg`
                            <path d="M3 3l6 6M9 4v5H4M21 3l-6 6M15 4v5h5M3 21l6-6M4 15h5v5M21 21l-6-6M15 20v-5h5"/>`, false, !this._expandedNamespaces.size)}
                    ` : nothing}
                    ${this._renderMapControl('Reset map', () => this._resetMap(), svg`
                        <path d="M3 10a9 9 0 1 1 2 8M3 4v6h6"/>`)}
                    ${this._renderMapControl('Zoom in', () => this._zoomMap(MAP_ZOOM_STEP), svg`
                        <circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.5" y2="16.5"/>
                        <line x1="11" y1="8" x2="11" y2="14"/><line x1="8" y1="11" x2="14" y2="11"/>`, !this._canZoomIn)}
                    ${this._renderMapControl('Zoom out', () => this._zoomMap(1 / MAP_ZOOM_STEP), svg`
                        <circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.5" y2="16.5"/>
                        <line x1="8" y1="11" x2="14" y2="11"/>`, !this._canZoomOut)}
                    ${this._renderMapControl('Fit to view', () => this._fitServiceMap(), svg`
                        <path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/><rect x="9" y="9" width="6" height="6"/>`)}
                </div>
                ${this._renderEdgeDetails()}
                ${this._renderNodeCard()}
            </div>
        `;
    }

    override render() {
        return html`
            <main>
                <div class="page-layout" style="max-width:100%">
                    <div class="row">
                        <p class="page-title">${this.viewMode === 'list' ? 'Flow List' : 'Service Map'}</p>
                        ${this._renderStatus()}
                        <div class="flow-controls">
                            ${this._following ? html`
                                <antrea-button type="button" action="outline" @click=${this._onPauseToggle}>${this._paused ? 'Resume' : 'Pause'}</antrea-button>
                                <antrea-button type="button" action="outline" @click=${this._clearFlows}>Clear</antrea-button>
                            ` : nothing}
                            <slot name="controls"></slot>
                        </div>
                    </div>

                    ${this._renderFilters()}

                    ${this._scopeError ? html`<antrea-alert status="danger">${this._scopeError}</antrea-alert>` : nothing}
                    ${this._error ? html`<antrea-alert status="danger">${this._error}</antrea-alert>` : nothing}

                    ${!this._scope
                        ? this._renderScopeEmptyState()
                        : this.viewMode === 'list' ? this._renderFlowList() : this._renderServiceMap()}
                </div>
            </main>
        `;
    }
}

customElements.define('antrea-flow-visibility-page', AntreaFlowVisibilityPage);

declare global {
    interface HTMLElementTagNameMap { 'antrea-flow-visibility-page': AntreaFlowVisibilityPage; }
}
