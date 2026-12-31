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

import { afterEach, describe, expect, test, vi } from 'vitest';
import './antrea-traceflow-page';
import type { AntreaTraceflowPage } from './antrea-traceflow-page';

let el: AntreaTraceflowPage | undefined;

afterEach(() => {
    el?.remove();
    el = undefined;
    vi.unstubAllGlobals();
});

async function mount(): Promise<AntreaTraceflowPage> {
    el = document.createElement('antrea-traceflow-page') as AntreaTraceflowPage;
    document.body.appendChild(el);
    await el.updateComplete;
    return el;
}

function checkboxByLabel(root: ShadowRoot, labelText: string): HTMLInputElement {
    const label = Array.from(root.querySelectorAll('.checkbox-label'))
        .find(l => l.textContent?.trim().startsWith(labelText));
    if (!label) throw new Error(`no checkbox labeled "${labelText}"`);
    return label.querySelector('input')!;
}

async function setProto(page: AntreaTraceflowPage, proto: 'TCP' | 'UDP' | 'ICMP') {
    const select = page.shadowRoot!.querySelector<HTMLSelectElement>('#protocol')!;
    select.value = proto;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await page.updateComplete;
}

async function setLive(page: AntreaTraceflowPage, checked: boolean) {
    const checkbox = checkboxByLabel(page.shadowRoot!, 'Live Traffic');
    checkbox.checked = checked;
    checkbox.dispatchEvent(new Event('change', { bubbles: true }));
    await page.updateComplete;
}

function setInput(page: AntreaTraceflowPage, id: string, value: string) {
    const input = page.shadowRoot!.querySelector<HTMLInputElement>(`#${id}`)!;
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
}

function selectDestinationType(page: AntreaTraceflowPage, type: 'Pod' | 'Service' | 'IP') {
    const radio = Array.from(page.shadowRoot!.querySelectorAll<HTMLInputElement>('input[name="dst-type"]'))
        .find(r => r.value === type)!;
    radio.checked = true;
    radio.dispatchEvent(new Event('change', { bubbles: true }));
}

function setCheckbox(page: AntreaTraceflowPage, labelText: string, checked: boolean) {
    const checkbox = checkboxByLabel(page.shadowRoot!, labelText);
    checkbox.checked = checked;
    checkbox.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('AntreaTraceflowPage — form field visibility', () => {
    test.each([
        {
            name: 'TCP, not live',
            proto: 'TCP' as const, live: false,
            mustBePresent: ['#src-port', '#tcp-flags'],
            mustNotBePresent: ['dropped'],
        },
        {
            name: 'UDP, not live',
            proto: 'UDP' as const, live: false,
            mustBePresent: ['#src-port'],
            mustNotBePresent: ['#tcp-flags', 'dropped'],
        },
        {
            name: 'ICMP, not live',
            proto: 'ICMP' as const, live: false,
            mustBePresent: [],
            mustNotBePresent: ['#src-port', '#tcp-flags', 'dropped'],
        },
        {
            name: 'TCP, live',
            proto: 'TCP' as const, live: true,
            mustBePresent: ['#src-port', 'dropped'],
            mustNotBePresent: ['#tcp-flags'],
        },
        {
            name: 'UDP, live',
            proto: 'UDP' as const, live: true,
            mustBePresent: ['#src-port', 'dropped'],
            mustNotBePresent: ['#tcp-flags'],
        },
        {
            name: 'ICMP, live',
            proto: 'ICMP' as const, live: true,
            mustBePresent: ['dropped'],
            mustNotBePresent: ['#src-port', '#tcp-flags'],
        },
    ])('$name', async ({ proto, live, mustBePresent, mustNotBePresent }) => {
        const page = await mount();
        await setProto(page, proto);
        await setLive(page, live);

        const has = (selector: string) => selector === 'dropped'
            ? !!Array.from(page.shadowRoot!.querySelectorAll('.checkbox-label')).find(l => l.textContent?.includes('Dropped Traffic Only'))
            : page.shadowRoot!.querySelector(selector) !== null;

        mustBePresent.forEach(s => expect(has(s)).toBe(true));
        mustNotBePresent.forEach(s => expect(has(s)).toBe(false));
    });
});

describe('AntreaTraceflowPage — building and submitting the Traceflow request', () => {
    function mockTraceflowFetch(status: object = { phase: 'Succeeded', results: [] }) {
        const calls: { url: string; init?: RequestInit }[] = [];
        const fn = vi.fn(async (url: string, init?: RequestInit) => {
            calls.push({ url, init });
            if (url === '/api/v1/traceflow' && init?.method === 'POST') {
                return {
                    ok: true,
                    status: 202,
                    statusText: 'Accepted',
                    url,
                    headers: {
                        get: (k: string) => (k.toLowerCase() === 'location'
                            ? '/api/v1/traceflow/tf-test'
                            : k.toLowerCase() === 'retry-after' ? '0' : null),
                    },
                    text: async () => '',
                    json: async () => ({}),
                } as unknown as Response;
            }
            if (url.endsWith('/status')) {
                // Report immediate completion so the poll loop only runs once.
                return {
                    ok: true,
                    status: 200,
                    statusText: 'OK',
                    url: url.replace('/status', '/result'),
                    headers: { get: () => null },
                    text: async () => '',
                    json: async () => ({ status }),
                } as unknown as Response;
            }
            if (init?.method === 'DELETE') {
                return { ok: true, status: 200, statusText: 'OK', url, headers: { get: () => null }, text: async () => '' } as unknown as Response;
            }
            throw new Error(`unexpected fetch: ${init?.method ?? 'GET'} ${url}`);
        });
        return { fn, calls };
    }

    async function runTrace(status: object, src = 'web', dst = 'api', namespace = 'default') {
        const { fn, calls } = mockTraceflowFetch(status);
        vi.stubGlobal('fetch', fn);
        const page = await mount();
        const root = page.shadowRoot!;
        setInput(page, 'src-ns', namespace);
        setInput(page, 'src', src);
        setInput(page, 'dst-ns', namespace);
        setInput(page, 'dst', dst);
        await setProto(page, 'UDP');
        root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
        await vi.waitFor(() => expect(root.querySelector('table')).toBeTruthy());
        return { page, root, calls };
    }

    test('orders nodes sender first and retains observation numbers when filtering', async () => {
        const { page, root } = await runTrace({
            phase: 'Succeeded',
            results: [
                { node: 'worker-b', observations: [
                    { component: 'Forwarding', action: 'Received' },
                    { component: 'NetworkPolicy', action: 'Dropped', networkPolicy: 'default/isolate', networkPolicyRule: 'deny' },
                ] },
                { node: 'worker-a', observations: [
                    { component: 'SpoofGuard', action: 'Forwarded' },
                    { component: 'Forwarding', action: 'Forwarded' },
                ] },
            ],
        });
        expect(root.querySelector('tbody tr')?.textContent).toContain('worker-a');
        const graph = root.querySelector('svg.topology')!;
        expect(graph.querySelectorAll('.frame')).toHaveLength(2);
        expect(graph.querySelectorAll('.step')).toHaveLength(4);
        expect(graph.querySelector('.unreached')?.textContent).toContain('Destination');
        expect(graph.textContent).toContain('Cluster network');
        const drawing = root.querySelector<HTMLElement>('.drawing')!;
        const original = drawing.style.width;
        root.querySelector<HTMLButtonElement>('[aria-label="Zoom in"]')!.click();
        await page.updateComplete;
        expect(drawing.style.width).not.toBe(original);
        root.querySelector<HTMLButtonElement>('[aria-label="Reset zoom"]')!.click();
        await page.updateComplete;
        expect(drawing.style.width).toBe(original);
        const dropped = Array.from(root.querySelectorAll('.filters button'))
            .find(button => button.textContent?.includes('Dropped (1)')) as HTMLButtonElement;
        dropped.click();
        await page.updateComplete;
        expect(root.querySelectorAll('tbody tr')).toHaveLength(1);
        expect(root.querySelector('tbody td')?.textContent).toBe('4');
        expect(root.querySelector('tbody')?.textContent).toContain('default/isolate');
        expect(root.querySelector('tbody')?.textContent).toContain('deny');

        graph.querySelector('[aria-label="View observation 1"]')!
            .dispatchEvent(new MouseEvent('click', { cancelable: true }));
        await page.updateComplete;
        await vi.waitFor(() => expect(root.activeElement?.id).toBe('observation-1'));
        expect(root.querySelectorAll('tbody tr')).toHaveLength(4);
    });

    test('preserves worker suffixes and points arrows from sender to receiver up to the drop', async () => {
        const sender = 'worker-us-west-1a';
        const receiver = 'production-pool-worker-us-west-1b';
        const { root } = await runTrace({
            phase: 'Succeeded',
            results: [
                { node: sender, observations: [
                    { component: 'SpoofGuard', action: 'Forwarded' },
                    { component: 'Forwarding', action: 'Forwarded', tunnelDstIP: '192.0.2.12' },
                ] },
                { node: receiver, observations: [
                    { component: 'Forwarding', action: 'Received' },
                    { component: 'NetworkPolicy', action: 'Dropped', componentInfo: 'IngressDefaultRule' },
                ] },
            ],
        });
        expect(root.querySelector('.topology')?.textContent).toContain('Tunnel destination IP');
        expect(root.querySelector('.topology')?.textContent).toContain('192.0.2.12');
        expect(root.querySelector('.step[data-action="Dropped"]')?.textContent).toContain('IngressDefaultRule');
        const [left, right] = root.querySelectorAll('.node-name');
        expect(left.textContent).toBe(sender);
        expect(right.textContent).toMatch(/….*us-west-1b$/);
        expect(right.parentElement?.querySelector('title')?.textContent).toBe(receiver);
        const arrows = Array.from(root.querySelectorAll('.direction'), el => el.getAttribute('transform'));
        // Both halves of the cluster link point right. The source feeds upwards.
        expect(arrows.filter(t => t?.endsWith('rotate(0)'))).toHaveLength(3);
        expect(arrows.some(t => t?.endsWith('rotate(270)'))).toBe(true);
        expect(root.querySelector('.unreached .direction')).toBeNull();
    });

    test('fits the topology to both viewport dimensions and resets the scroll position', async () => {
        const { page, root } = await runTrace({
            phase: 'Succeeded',
            results: [{ node: 'worker', observations: [
                { component: 'SpoofGuard', action: 'Forwarded' },
                { component: 'Forwarding', action: 'Delivered' },
            ] }],
        });
        const viewport = root.querySelector<HTMLElement>('.viewport')!;
        const graph = root.querySelector<SVGSVGElement>('.topology')!;
        const drawing = root.querySelector<HTMLElement>('.drawing')!;
        const fit = root.querySelector<HTMLButtonElement>('[aria-label="Fit to view"]')!;
        const [, , width, height] = graph.getAttribute('viewBox')!.split(' ').map(Number);
        Object.defineProperty(graph, 'viewBox', { value: { baseVal: { width, height } } });
        Object.defineProperty(viewport, 'clientWidth', { configurable: true, value: 322 });
        viewport.style.maxHeight = `${height * .8}px`;
        viewport.scrollTop = 100;
        viewport.scrollLeft = 100;

        fit.click();
        await page.updateComplete;
        expect(drawing.style.width).toBe('322px');
        expect(viewport.scrollTop).toBe(0);
        expect(viewport.scrollLeft).toBe(0);

        Object.defineProperty(viewport, 'clientWidth', { value: 1200 });
        viewport.style.maxHeight = `${height * .25}px`;
        fit.click();
        await page.updateComplete;
        expect(drawing.style.width).toBe('105px');
        expect(root.querySelector<HTMLButtonElement>('[aria-label="Zoom out"]')!.disabled).toBe(true);

        viewport.style.maxHeight = `${height * 2}px`;
        fit.click();
        await page.updateComplete;
        expect(drawing.style.width).toBe('420px');
    });

    test('draws same-node delivery without a cluster link', async () => {
        const { root } = await runTrace({
            phase: 'Succeeded',
            results: [{ node: 'worker', observations: [
                { component: 'SpoofGuard', action: 'Forwarded' },
                { component: 'Forwarding', action: 'Delivered' },
            ] }],
        });
        const graph = root.querySelector('svg.topology')!;
        expect(graph.querySelectorAll('.frame')).toHaveLength(1);
        expect(graph.textContent).not.toContain('Cluster network');
        expect(graph.textContent).toContain('default/web');
        expect(graph.textContent).toContain('default/api');
        expect(graph.querySelector('.unreached')).toBeNull();
        const arrows = graph.querySelectorAll('.direction');
        expect(arrows).toHaveLength(3);
        arrows.forEach(arrow => expect(arrow.getAttribute('transform')).toMatch(/rotate\(90\)$/));
    });

    test('draws the complete long endpoint names on multiple lines', async () => {
        const source = 'server-5579cb6fbb-jg62z';
        const destination = 'checkout-api-with-a-long-deployment-name-7d5964cdcb-kgp9x';
        const namespace = 'flow-c';
        const { root } = await runTrace({
            phase: 'Succeeded',
            results: [{ node: 'worker', observations: [
                { component: 'SpoofGuard', action: 'Forwarded' },
                { component: 'Forwarding', action: 'Delivered' },
            ] }],
        }, source, destination, namespace);

        const graph = root.querySelector('svg.topology')!;
        const [sourceLabel, destinationLabel] = graph.querySelectorAll('.endpoint-label');
        const visibleLines = (label: Element) => Array.from(label.querySelectorAll('tspan'), line => line.textContent);
        expect(visibleLines(sourceLabel)).toEqual([`Pod · ${namespace}/`, source]);
        expect(visibleLines(destinationLabel).join('')).toBe(`Pod · ${namespace}/${destination}`);
        const svgHeight = Number(graph.getAttribute('viewBox')!.split(' ')[3]);
        const bottomY = Number(destinationLabel.parentElement!.getAttribute('transform')!.match(/ (\d+)\)/)![1]);
        const labelBottom = bottomY + 36 + (visibleLines(destinationLabel).length - 1) * 15;
        expect(labelBottom).toBeLessThan(svgHeight - 10);
    });

    test('labels a live hairpin connection with the original Pod IP and captured TCP ports', async () => {
        const { fn } = mockTraceflowFetch({
            phase: 'Succeeded',
            capturedPacket: {
                srcIP: '169.254.169.252', dstIP: '10.0.0.5',
                transportHeader: { tcp: { srcPort: 49152, dstPort: 8080 } },
            },
            results: [{ node: 'worker', observations: [
                { component: 'SpoofGuard', action: 'Forwarded', srcPodIP: '10.0.0.5' },
                { component: 'LB', action: 'Forwarded', translatedSrcIP: '169.254.169.252' },
                { component: 'Forwarding', action: 'Delivered' },
            ] }],
        });
        vi.stubGlobal('fetch', fn);
        const page = await mount();
        const root = page.shadowRoot!;
        await setLive(page, true);
        setInput(page, 'src', 'web');
        root.querySelector('form')!.requestSubmit();
        await vi.waitFor(() => expect(root.querySelector('.summary')).toBeTruthy());

        const source = 'Pod · default/web (10.0.0.5)';
        expect(root.querySelector('.summary')?.textContent).toContain(source);
        expect(root.querySelector('.endpoint-label')?.textContent).toContain(source);
        expect(root.querySelector('.summary')?.textContent).toContain('49152 → 8080');
        expect(root.querySelector('.topology')?.textContent).toContain('Translated source IP: 169.254.169.252');
    });

    test.each([
        { type: 'Service', name: 'api', port: '80', label: 'Service · default/api', expectedPort: '80', crossNode: false },
        { type: 'Service', name: 'api', port: '80', label: 'Service · default/api', expectedPort: '80', crossNode: true },
        { type: 'Service', name: 'api', port: '0', label: 'Service · default/api', expectedPort: '*', crossNode: false },
        { type: 'IP', name: '10.96.0.42', port: '80', label: '10.96.0.42', expectedPort: '80', crossNode: false },
        { type: 'Pod', name: '', port: '0', label: 'Pod · default/api-1 (10.0.0.8)', expectedPort: '8080', crossNode: false },
    ] as const)('shows destination $label with port $expectedPort after Service translation (cross-Node: $crossNode)', async ({
        type, name, port, label, expectedPort, crossNode,
    }) => {
        const senderObservations = [
            { component: 'SpoofGuard', action: 'Forwarded' },
            { component: 'LB', action: 'Forwarded', translatedDstIP: '10.0.0.8', pod: 'default/api-1' },
        ];
        const delivered = { component: 'Forwarding', action: 'Delivered' };
        const { fn } = mockTraceflowFetch({
            phase: 'Succeeded',
            capturedPacket: {
                dstIP: '10.0.0.8',
                transportHeader: { tcp: { srcPort: 49152, dstPort: 8080 } },
            },
            results: crossNode ? [
                { node: 'sender', observations: [...senderObservations, { component: 'Forwarding', action: 'Forwarded' }] },
                { node: 'receiver', observations: [{ component: 'Forwarding', action: 'Received' }, delivered] },
            ] : [{ node: 'worker', observations: [...senderObservations, delivered] }],
        });
        vi.stubGlobal('fetch', fn);
        const page = await mount();
        const root = page.shadowRoot!;
        await setLive(page, true);
        setInput(page, 'src', 'web');
        selectDestinationType(page, type);
        setInput(page, 'dst', name);
        setInput(page, 'dst-port', port);
        root.querySelector('form')!.requestSubmit();
        await vi.waitFor(() => expect(root.querySelector('.topology')).toBeTruthy());

        expect(root.querySelector('.summary > div:last-child')?.textContent?.trim()).toBe(`Destination${label}`);
        expect(root.querySelector('.summary')?.textContent).toContain(`49152 → ${expectedPort}`);
        const destination = root.querySelectorAll('.endpoint-label')[1];
        expect(destination.textContent?.trim()).toBe('Pod · default/api-1 (10.0.0.8)');
        expect(root.querySelector('.topology')?.textContent).not.toContain('Service · default/api');
        const frames = root.querySelectorAll('.frame');
        expect(frames).toHaveLength(crossNode ? 2 : 1);
        const frame = frames[frames.length - 1];
        const frameBottom = Number(frame.getAttribute('y')) + Number(frame.getAttribute('height'));
        const destinationY = Number(destination.parentElement?.getAttribute('transform')?.match(/ (\d+)\)/)?.[1]);
        expect(destinationY + 36).toBeLessThan(frameBottom);
        expect(destination.parentElement?.parentElement?.querySelector('.direction')).toBeTruthy();
        const lb = Array.from(root.querySelectorAll('.step'))
            .find(step => step.querySelector('title')?.textContent?.includes('LB'));
        expect(lb?.textContent).toContain('10.0.0.8');
        expect(lb?.textContent).toContain('default/api-1');
    });

    test('keeps forwarding and Egress details in a sender-only timeout diagram', async () => {
        const { root } = await runTrace({
            phase: 'Failed',
            reason: 'Traceflow timeout',
            results: [{ node: 'sender', observations: [
                { component: 'SpoofGuard', action: 'Forwarded' },
                {
                    component: 'Egress', action: 'ForwardedToEgressNode',
                    egress: 'checkout', egressIP: '192.0.2.10', egressNode: 'egress-worker',
                },
                { component: 'Forwarding', componentInfo: 'Output', action: 'Forwarded', tunnelDstIP: '192.0.2.11' },
            ] }],
        });
        const forwarding = root.querySelector('.step:last-child');
        expect(forwarding?.textContent).toContain('Tunnel destination IP: 192.0.2.11');
        expect(forwarding?.textContent).toContain('Output');
        const egress = root.querySelector('.step[data-action="ForwardedToEgressNode"]');
        expect(egress?.textContent).toContain('Egress: checkout');
        expect(egress?.textContent).toContain('Egress IP: 192.0.2.10');
        expect(egress?.textContent).toContain('Egress Node: egress-worker');
    });

    test('shows an unobserved source path for receiver-only live traffic', async () => {
        const { fn } = mockTraceflowFetch({
            phase: 'Succeeded',
            capturedPacket: { srcIP: '192.0.2.10' },
            results: [{ node: 'receiver', observations: [
                { component: 'Forwarding', action: 'Received' },
                { component: 'Forwarding', action: 'Delivered' },
            ] }],
        });
        vi.stubGlobal('fetch', fn);
        const page = await mount();
        const root = page.shadowRoot!;
        await setLive(page, true);
        setInput(page, 'dst', 'api');
        root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
        await vi.waitFor(() => expect(root.querySelector('.topology')).toBeTruthy());

        expect(root.querySelector('.unreached')?.textContent).toContain('192.0.2.10');
        expect(root.querySelector('.unreached')?.textContent).not.toContain('Destination');
        expect(root.querySelector('.unreached .direction')).toBeNull();
        expect(root.querySelector('.topology')?.textContent).not.toContain('Cluster network');
        const frameTop = Number(root.querySelector('.frame')?.getAttribute('y'));
        const sourceY = Number(root.querySelector('.unreached .endpoint-label')?.parentElement
            ?.getAttribute('transform')?.match(/ (\d+)\)/)?.[1]);
        expect(sourceY + 36).toBeLessThan(frameTop);
    });

    test('shows an unreached destination outside the sender-only frame', async () => {
        const { root } = await runTrace({
            phase: 'Succeeded',
            results: [{ node: 'sender', observations: [
                { component: 'SpoofGuard', action: 'Forwarded' },
                { component: 'NetworkPolicy', action: 'Rejected', networkPolicy: 'default/deny-egress' },
            ] }],
        });
        const frame = root.querySelector('.frame')!;
        const frameBottom = Number(frame.getAttribute('y')) + Number(frame.getAttribute('height'));
        const destination = root.querySelector('.unreached .endpoint-label')!;
        const destinationY = Number(destination.parentElement?.getAttribute('transform')?.match(/ (\d+)\)/)?.[1]);
        expect(destinationY - 26).toBeGreaterThan(frameBottom);
        expect(root.querySelector('.step[data-action="Rejected"]')?.textContent).toContain('default/deny-egress');
    });

    test('keeps node reports separate when no cross-node forwarding was observed', async () => {
        const { root } = await runTrace({
            phase: 'Succeeded',
            results: [
                { node: 'worker-a', observations: [
                    { component: 'SpoofGuard', action: 'Forwarded' },
                    { component: 'NetworkPolicy', action: 'Dropped' },
                ] },
                { node: 'worker-b', observations: [{ component: 'Forwarding', action: 'Received' }] },
            ],
        });
        expect(root.querySelectorAll('.topology .frame')).toHaveLength(2);
        expect(root.querySelector('.topology')?.textContent).not.toContain('Cluster network');
    });

    test('retraces the same packet and restores the form on edit', async () => {
        const { page, root, calls } = await runTrace({ phase: 'Succeeded', results: [{ node: 'worker' }] });
        expect(root.textContent).toContain('No observations reported');
        const button = (name: string) => Array.from(root.querySelectorAll('antrea-button'))
            .find(b => b.textContent === name)!;
        button('Retrace').click();
        await page.updateComplete;
        await vi.waitFor(() => expect(root.querySelector('table')).toBeTruthy());
        const requests = calls.filter(c => c.init?.method === 'POST');
        expect(requests).toHaveLength(2);
        expect(requests[1].init?.body).toEqual(requests[0].init?.body);
        button('Edit').click();
        await page.updateComplete;
        expect(root.querySelector('select')?.value).toBe('UDP');
        expect(root.querySelector<HTMLInputElement>('#src')?.value).toBe('web');
    });

    test('preserves partial observations when the trace fails', async () => {
        const { root } = await runTrace({
            phase: 'Failed', reason: 'Timeout',
            results: [{ node: 'worker', observations: [{ component: 'Forwarding', action: 'Received' }] }],
        });
        expect(root.querySelector('antrea-alert')?.textContent).toContain('Timeout');
        expect(root.querySelector('tbody')?.textContent).toContain('Received');
    });

    test('regular Traceflow: Pod source, Service destination, TCP, IPv6', async () => {
        const { fn, calls } = mockTraceflowFetch();
        vi.stubGlobal('fetch', fn);
        const page = await mount();

        setInput(page, 'src-ns', 'namespaceA');
        setInput(page, 'src', 'podA');
        await setProto(page, 'TCP');
        setCheckbox(page, 'Use IPv6', true);
        selectDestinationType(page, 'Service');
        setInput(page, 'dst-ns', 'namespaceA');
        setInput(page, 'dst', 'serviceA');
        setInput(page, 'dst-port', '80');
        await page.updateComplete;

        page.shadowRoot!.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await page.updateComplete;
        await new Promise(r => setTimeout(r, 150));
        await page.updateComplete;

        const createCall = calls.find(c => c.url === '/api/v1/traceflow');
        expect(createCall).toBeDefined();
        const sentSpec = JSON.parse(createCall!.init!.body as string).spec;
        expect(sentSpec).toEqual({
            source: { namespace: 'namespaceA', pod: 'podA' },
            destination: { namespace: 'namespaceA', service: 'serviceA' },
            packet: {
                ipv6Header: { nextHeader: 6 },
                transportHeader: { tcp: { dstPort: 80, flags: 2 } },
            },
            timeout: 20,
        });
    });

    test('live Traceflow: dropped-only, UDP, Pod destination', async () => {
        const { fn, calls } = mockTraceflowFetch({
            phase: 'Succeeded',
            capturedPacket: { transportHeader: { udp: { srcPort: 53000, dstPort: 53 } } },
        });
        vi.stubGlobal('fetch', fn);
        const page = await mount();

        await setLive(page, true);
        setCheckbox(page, 'Dropped Traffic Only', true);
        await setProto(page, 'UDP');
        selectDestinationType(page, 'Pod');
        setInput(page, 'dst-ns', 'namespaceA');
        setInput(page, 'dst', 'podA');
        setInput(page, 'timeout', '120');
        await page.updateComplete;

        page.shadowRoot!.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await vi.waitFor(() => expect(page.shadowRoot!.querySelector('.summary')?.textContent).toContain('53000 → 53'));
        const createCall = calls.find(c => c.url === '/api/v1/traceflow');
        expect(createCall).toBeDefined();
        const sentSpec = JSON.parse(createCall!.init!.body as string).spec;
        expect(sentSpec).toEqual({
            source: {},
            destination: { namespace: 'namespaceA', pod: 'podA' },
            packet: {
                ipHeader: { protocol: 17 },
                transportHeader: { udp: {} },
            },
            liveTraffic: true,
            droppedOnly: true,
            timeout: 120,
        });
    });

    test('removing the element mid-poll stops further polling', async () => {
        const calls: { url: string; init?: RequestInit }[] = [];
        const fn = vi.fn(async (url: string, init?: RequestInit) => {
            calls.push({ url, init });
            if (url === '/api/v1/traceflow' && init?.method === 'POST') {
                return {
                    ok: true, status: 202, statusText: 'Accepted', url,
                    headers: {
                        get: (k: string) => (k.toLowerCase() === 'location'
                            ? '/api/v1/traceflow/tf-test'
                            : k.toLowerCase() === 'retry-after' ? '0' : null),
                    },
                    text: async () => '', json: async () => ({}),
                } as unknown as Response;
            }
            if (url.endsWith('/status')) {
                // Never reports completion, so the loop keeps polling until cancelled.
                return {
                    ok: true, status: 200, statusText: 'OK', url,
                    headers: { get: () => null }, text: async () => '',
                } as unknown as Response;
            }
            throw new Error(`unexpected fetch: ${init?.method ?? 'GET'} ${url}`);
        });
        vi.stubGlobal('fetch', fn);
        const page = await mount();

        setInput(page, 'src', 'podA');
        setInput(page, 'dst', 'podB');
        await page.updateComplete;
        page.shadowRoot!.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

        // Let a couple of poll iterations happen (each waits ~100ms, since retry-after=0).
        await new Promise(r => setTimeout(r, 250));
        const callsBeforeRemoval = calls.length;
        expect(callsBeforeRemoval).toBeGreaterThan(1);

        page.remove();
        el = undefined;

        await new Promise(r => setTimeout(r, 300));
        expect(calls.length).toBe(callsBeforeRemoval);
    });

    test('focuses the source input when the Traceflow request fails', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 404 })));
        const page = await mount();
        const root = page.shadowRoot!;
        setInput(page, 'src', 'missing-pod');
        setInput(page, 'dst', 'api');
        root.querySelector<HTMLInputElement>('#dst')!.focus();
        root.querySelector('form')!.requestSubmit();

        await vi.waitFor(() => expect(root.querySelector('antrea-alert[status="danger"]')?.textContent).toContain('404'));
        const input = root.querySelector<HTMLInputElement>('#src')!;
        expect(input.value).toBe('missing-pod');
        expect(root.activeElement).toBe(input);
    });

    test.each([
        { label: 'Edit', source: 'web' },
        { label: 'New Trace', source: '' },
    ])('focuses the source input after $label', async ({ label, source }) => {
        const { page, root } = await runTrace({ phase: 'Succeeded', results: [] });
        const host = Array.from(root.querySelectorAll('antrea-button')).find(button => button.textContent === label)!;
        await host.updateComplete;
        const button = host.shadowRoot!.querySelector('button')!;
        button.focus();
        button.click();
        await page.updateComplete;

        const input = root.querySelector<HTMLInputElement>('#src')!;
        expect(input.value).toBe(source);
        expect(root.activeElement).toBe(input);
    });

    test.each([
        { live: false, expected: ['Source is required', 'Destination is required'] },
        { live: true, expected: ['At least one of source and destination is required'] },
    ])('validates empty endpoints with Live Traffic set to $live', async ({ live, expected }) => {
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
        const page = await mount();
        const root = page.shadowRoot!;
        await setLive(page, live);
        for (const id of ['src', 'dst', 'dst-port']) {
            expect(root.querySelector(`label[for="${id}"]`)?.textContent?.includes('*')).toBe(!live);
        }
        root.querySelector('form')!.requestSubmit();
        await page.updateComplete;

        expect(fetchMock).not.toHaveBeenCalled();
        const errors = root.querySelectorAll('antrea-alert[status="danger"] > div');
        expect(Array.from(errors, error => error.textContent)).toEqual(expected);
    });

    test.each(['TCP', 'UDP'] as const)('rejects a cleared injected %s destination port', async proto => {
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
        const page = await mount();
        const root = page.shadowRoot!;
        await setProto(page, proto);
        setInput(page, 'src', 'web');
        setInput(page, 'dst', 'api');
        setInput(page, 'dst-port', '0');
        await page.updateComplete;
        setInput(page, 'dst-port', '');
        const form = root.querySelector('form')!;
        expect(form.checkValidity()).toBe(false);
        form.requestSubmit();
        expect(fetchMock).not.toHaveBeenCalled();

        form.dispatchEvent(new Event('submit', { cancelable: true }));
        await page.updateComplete;
        expect(fetchMock).not.toHaveBeenCalled();
        expect(root.querySelector('antrea-alert[status="danger"]')?.textContent)
            .toContain('Destination port must be between 1 and 65535');
    });

    test.each([
        { source: '', type: 'Service', destination: 'api' },
        { source: '', type: 'IP', destination: '192.0.2.42' },
        { source: '192.0.2.42', type: 'Pod', destination: '' },
    ] as const)('rejects a live trace without a Pod ($type destination "$destination")', async ({
        source, type, destination,
    }) => {
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
        const page = await mount();
        const root = page.shadowRoot!;
        await setLive(page, true);
        setInput(page, 'src', source);
        selectDestinationType(page, type);
        setInput(page, 'dst', destination);
        root.querySelector('form')!.requestSubmit();
        await page.updateComplete;

        expect(fetchMock).not.toHaveBeenCalled();
        const errors = root.querySelectorAll('antrea-alert[status="danger"] > div');
        expect(Array.from(errors, error => error.textContent)).toEqual(['At least one of source and destination must be a Pod']);
    });

    test('submits on Enter with native validation and focuses the result heading', async () => {
        const { fn, calls } = mockTraceflowFetch();
        vi.stubGlobal('fetch', fn);
        const page = await mount();
        const root = page.shadowRoot!;
        setInput(page, 'src', 'web');
        setInput(page, 'dst', 'api');
        setInput(page, 'src-port', '65536');
        const pressEnter = () => root.querySelector('#dst')!
            .dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        pressEnter();
        expect(calls).toHaveLength(0);

        setInput(page, 'src-port', '0');
        pressEnter();
        await vi.waitFor(() => expect(root.activeElement?.id).toBe('traceflow-result-heading'));
        expect(calls.filter(call => call.init?.method === 'POST')).toHaveLength(1);
    });

    test.each([
        { results: [], message: 'No matching traffic was observed before the trace timed out.' },
        { results: [{ node: 'sender', observations: [{ component: 'SpoofGuard', action: 'Forwarded' }] }],
            message: 'The trace timed out before completing.' },
    ])('describes a live timeout as "$message"', async ({ results, message }) => {
        const { fn } = mockTraceflowFetch({ phase: 'Failed', reason: 'Traceflow timeout', results });
        vi.stubGlobal('fetch', fn);
        const page = await mount();
        const root = page.shadowRoot!;
        await setLive(page, true);
        setInput(page, 'dst', 'api');
        setInput(page, 'timeout', '37');
        root.querySelector('form')!.requestSubmit();
        await page.updateComplete;
        expect(root.querySelector('antrea-alert[status="loading"]')?.textContent)
            .toContain('Waiting for matching traffic, up to 37 s');
        await vi.waitFor(() => expect(root.querySelector('antrea-alert[status="danger"]')?.textContent).toContain(message));
    });

    test('ignores a hidden invalid port when switching from TCP to ICMP', async () => {
        const { fn, calls } = mockTraceflowFetch();
        vi.stubGlobal('fetch', fn);
        const page = await mount();
        const root = page.shadowRoot!;
        setInput(page, 'src', 'web');
        setInput(page, 'dst', 'api');
        setInput(page, 'src-port', '65536');
        await setProto(page, 'ICMP');

        root.querySelector('form')!.requestSubmit();
        await vi.waitFor(() => expect(root.querySelector('.summary')).toBeTruthy());
        expect(JSON.parse(calls[0].init!.body as string).spec.packet.transportHeader).toEqual({ icmp: {} });
    });

    test('opens collapsed Advanced Settings when native validation finds an invalid field', async () => {
        const page = await mount();
        const root = page.shadowRoot!;
        const details = root.querySelector('details')!;
        details.open = true;
        setInput(page, 'timeout', '121');
        await page.updateComplete;
        details.open = false;

        expect(root.querySelector('form')!.checkValidity()).toBe(false);
        expect(details.open).toBe(true);
    });

    test('shows every violated validation rule at once, not just the first', async () => {
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
        const page = await mount();
        // Two independent violations: empty source/destination, and an out-of-range timeout.
        (page as unknown as { _timeout: number })._timeout = 0;

        page.shadowRoot!.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await page.updateComplete;

        expect(fetchMock).not.toHaveBeenCalled();
        const alertText = page.shadowRoot!.querySelector('antrea-alert[status="danger"]')?.textContent;
        expect(alertText).toContain('required');
        expect(alertText).toContain('timeout must be between');
    });
});
