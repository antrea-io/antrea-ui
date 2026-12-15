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

import { afterEach, beforeEach, describe, expect, it, test, vi } from 'vitest';
import { streamFilterKey, FlowStreamFilter, FlowStreamClient, FlowStreamCallbacks } from './flow-stream';
import { setApiBase } from './api';

describe('streamFilterKey', () => {
    it('matches for different object instances with the same filter', () => {
        const a: FlowStreamFilter = {};
        const b: FlowStreamFilter = {};
        expect(streamFilterKey(a)).toBe(streamFilterKey(b));
    });

    it('normalizes array field order', () => {
        const a: FlowStreamFilter = { namespaces: ['z', 'a'] };
        const b: FlowStreamFilter = { namespaces: ['a', 'z'] };
        expect(streamFilterKey(a)).toBe(streamFilterKey(b));
    });

    it('compares a relative window by its length, not the time it resolves to', () => {
        const a: FlowStreamFilter = { follow: false, sinceSeconds: 900 };
        expect(streamFilterKey(a)).toBe(streamFilterKey({ follow: false, sinceSeconds: 900 }));
        expect(streamFilterKey(a)).not.toBe(streamFilterKey({ follow: false, sinceSeconds: 1800 }));
        expect(streamFilterKey(a)).not.toBe(streamFilterKey({ follow: false }));
        expect(streamFilterKey({ follow: false, sinceSeconds: 0 })).not.toBe(streamFilterKey({ follow: false }));
    });

    it('changes when a filter field changes', () => {
        const empty: FlowStreamFilter = {};
        const withNs: FlowStreamFilter = { namespaces: ['default'] };
        expect(streamFilterKey(empty)).not.toBe(streamFilterKey(withNs));
    });

    // The scope is what the Flow Aggregator authorizes the stream against and redacts relative
    // to, and this key is the reconnect predicate. A scope change that did not alter the key
    // would leave the old stream running while the UI claimed to be showing a different
    // namespace — the one way this feature can silently show wrong data, so it is asserted
    // explicitly rather than left to fall out of the JSON.stringify.
    it('changes when the observed namespace changes', () => {
        expect(streamFilterKey({ observedNamespace: 'ns-a' }))
            .not.toBe(streamFilterKey({ observedNamespace: 'ns-b' }));
    });

    it('changes when a scope is added', () => {
        expect(streamFilterKey({})).not.toBe(streamFilterKey({ observedNamespace: 'ns-a' }));
        expect(streamFilterKey({})).not.toBe(streamFilterKey({ clusterWide: true }));
    });

    it('distinguishes cluster scope from a single observed namespace', () => {
        expect(streamFilterKey({ clusterWide: true }))
            .not.toBe(streamFilterKey({ observedNamespace: 'ns-a' }));
    });

    // The peer filter and the scope are different fields with different meanings, so naming the
    // same namespace in each must not collapse to the same stream.
    it('distinguishes an observed namespace from the same namespace as a peer filter', () => {
        expect(streamFilterKey({ observedNamespace: 'ns-a' }))
            .not.toBe(streamFilterKey({ namespaces: ['ns-a'] }));
    });

    it('treats an absent scope and an explicitly empty one as the same stream', () => {
        expect(streamFilterKey({})).toBe(streamFilterKey({ observedNamespace: '', clusterWide: false }));
    });
});

describe('FlowStreamClient', () => {
    function sseResponse(chunks: string[], status = 200): Response {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
                // Leave the stream open (SSE connections don't close on their own) unless the
                // caller wants a specific "done" test, which closes it itself via a trailing
                // marker chunk of ''.
            },
        });
        return new Response(stream, { status });
    }

    // Unlike sseResponse, closes the stream after all chunks: needed for tests that check what
    // happens once a connection attempt ends (reconnect scheduling), since a stream left open
    // never lets connect()'s read loop finish.
    function closingSseResponse(chunks: string[], status = 200): Response {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
                controller.close();
            },
        });
        return new Response(stream, { status });
    }

    function makeCallbacks(): FlowStreamCallbacks & {
        flows: unknown[];
        errors: Error[];
        dropped: number[];
        connected: number;
        disconnected: number;
        reconnectDelays: number[];
        authErrors: number;
    } {
        const cb = {
            flows: [] as unknown[],
            errors: [] as Error[],
            dropped: [] as number[],
            connected: 0,
            disconnected: 0,
            reconnectDelays: [] as number[],
            authErrors: 0,
            forbidden: 0,
            onFlows: (flows: unknown[]) => { cb.flows.push(...flows); },
            onError: (err: Error) => { cb.errors.push(err); },
            onDropped: (count: number) => { cb.dropped.push(count); },
            onConnected: () => { cb.connected++; },
            onDisconnected: () => { cb.disconnected++; },
            onReconnectScheduled: (delayMs: number) => { cb.reconnectDelays.push(delayMs); },
            onAuthError: () => { cb.authErrors++; },
            onForbidden: () => { cb.forbidden++; },
        };
        return cb;
    }

    let fetchMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.restoreAllMocks(); // the visibilityState spies would otherwise leak into later tests
        setApiBase(''); // apiBase is module-level state — reset it so tests don't leak into each other
    });

    function stubFetch(impl: (url: string, init?: RequestInit) => Promise<Response>) {
        fetchMock = vi.fn(impl);
        vi.stubGlobal('fetch', fetchMock);
    }

    // The SSE fetch authenticates with the session cookie, so it must opt into sending
    // credentials (local development runs the frontend on a different origin) and must not send
    // an Authorization header of its own.
    test('sends the session cookie and connects', async () => {
        stubFetch(async () => sseResponse([]));
        const cb = makeCallbacks();
        const client = new FlowStreamClient({}, cb);

        client.start();
        await vi.advanceTimersByTimeAsync(0);

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toContain('/api/v1/flows/stream');
        expect(init.credentials).toBe('include');
        expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
        expect(cb.connected).toBe(1);

        client.stop();
    });

    test('prefixes the stream URL with the configured API base', async () => {
        setApiBase('http://localhost:8080');
        stubFetch(async () => sseResponse([]));
        const cb = makeCallbacks();
        const client = new FlowStreamClient({}, cb);

        client.start();
        await vi.advanceTimersByTimeAsync(0);

        const [url] = fetchMock.mock.calls[0];
        expect(url).toBe('http://localhost:8080/api/v1/flows/stream?');

        client.stop();
    });

    // The scope travels in the query string, because SSE is a GET and there is no body to put it
    // in. Worth noting for operators: this means nginx access logs record which namespaces each
    // user observed — not a leak, since the user is authorized for them, but an audit surface
    // that did not exist when the parameter was a mere filter.
    test('puts the scope in the stream URL query string', async () => {
        stubFetch(async () => sseResponse([]));
        const cb = makeCallbacks();
        const client = new FlowStreamClient({ observedNamespace: 'ns-a', namespaces: ['ns-c'] }, cb);

        client.start();
        await vi.advanceTimersByTimeAsync(0);

        const [url] = fetchMock.mock.calls[0];
        const params = new URL(url as string, 'http://example.test').searchParams;
        expect(params.get('observedNamespace')).toBe('ns-a');
        expect(params.get('clusterWide')).toBeNull();
        // The peer filter is a separate parameter and keeps its own value, which upstream allows
        // to name a namespace outside the scope.
        expect(params.get('namespaces')).toBe('ns-c');

        client.stop();
    });

    test('requests cluster scope as clusterWide=true', async () => {
        stubFetch(async () => sseResponse([]));
        const cb = makeCallbacks();
        const client = new FlowStreamClient({ clusterWide: true }, cb);

        client.start();
        await vi.advanceTimersByTimeAsync(0);

        const [url] = fetchMock.mock.calls[0];
        const params = new URL(url as string, 'http://example.test').searchParams;
        expect(params.get('clusterWide')).toBe('true');
        expect(params.get('observedNamespace')).toBeNull();

        client.stop();
    });

    test('parses multiple SSE events in a single chunk', async () => {
        stubFetch(async () => sseResponse([
            'event: flow\ndata: {"flows":[{"id":"a"}]}\n\n' +
            'event: flow\ndata: {"flows":[{"id":"b"}]}\n\n',
        ]));
        const cb = makeCallbacks();
        const client = new FlowStreamClient({}, cb, 10);
        client.start();
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(10);

        expect(cb.flows).toEqual([{ id: 'a' }, { id: 'b' }]);
        client.stop();
    });

    test('parses an SSE event split across multiple read() chunks', async () => {
        stubFetch(async () => sseResponse([
            'event: flow\ndata: {"flows":[{"id"',
            ':"a"}]}\n\n',
        ]));
        const cb = makeCallbacks();
        const client = new FlowStreamClient({}, cb, 10);
        client.start();
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(10);

        expect(cb.flows).toEqual([{ id: 'a' }]);
        client.stop();
    });

    test('handles both "data: " and "data:" (no space) prefixes', async () => {
        stubFetch(async () => sseResponse([
            'event: flow\ndata:{"flows":[{"id":"a"}]}\n\n',
        ]));
        const cb = makeCallbacks();
        const client = new FlowStreamClient({}, cb, 10);
        client.start();
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(10);

        expect(cb.flows).toEqual([{ id: 'a' }]);
        client.stop();
    });

    test('dispatches dropped and error events by type', async () => {
        stubFetch(async () => sseResponse([
            'event: dropped\ndata: {"droppedCount":5}\n\n' +
            'event: error\ndata: {"message":"boom"}\n\n',
        ]));
        const cb = makeCallbacks();
        const client = new FlowStreamClient({}, cb, 10);
        client.start();
        await vi.advanceTimersByTimeAsync(0);

        expect(cb.dropped).toEqual([5]);
        expect(cb.errors.map(e => e.message)).toEqual(['boom']);
        client.stop();
    });

    test('batches flows and flushes on the batch interval', async () => {
        stubFetch(async () => sseResponse([
            'event: flow\ndata: {"flows":[{"id":"a"}]}\n\n',
        ]));
        const cb = makeCallbacks();
        const client = new FlowStreamClient({}, cb, 50);
        client.start();
        await vi.advanceTimersByTimeAsync(0);

        // Not flushed yet — batch interval hasn't elapsed.
        expect(cb.flows).toEqual([]);
        await vi.advanceTimersByTimeAsync(50);
        expect(cb.flows).toEqual([{ id: 'a' }]);
        client.stop();
    });

    test('bounds queued flows and receipt times even when the batch timer has not fired', async () => {
        const flows = Array.from({ length: 10_001 }, (_, id) => ({ id }));
        stubFetch(async () => sseResponse([`event: flow\ndata: ${JSON.stringify({ flows })}\n\n`]));
        const onFlows = vi.fn();
        const client = new FlowStreamClient({ clusterWide: true }, { ...makeCallbacks(), onFlows });
        const received = Date.now();
        client.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(onFlows).toHaveBeenCalledTimes(1);
        expect(onFlows.mock.calls[0][0]).toHaveLength(10_000);
        expect(onFlows.mock.calls[0][3]).toHaveLength(10_000);
        await vi.advanceTimersByTimeAsync(1000);
        expect(onFlows.mock.calls[1][0]).toEqual([{ id: 10_000 }]);
        expect(onFlows.mock.calls[1][3]).toEqual([received]);
        client.stop();
    });

    test.each(['stop', 'updateFilter'])('onFlows calling %s discards the rest of the old chunk', async action => {
        const flows = Array.from({ length: 10_001 }, (_, id) => ({ id }));
        const oldChunk = `event: flow\ndata: ${JSON.stringify({ flows })}\n\n` +
            'event: flow\ndata: {"flows":[{"id":"stale"}]}\n\n';
        stubFetch(async () => sseResponse(['event: flow\ndata: {"flows":[{"id":"new"}]}\n\n']));
        fetchMock.mockResolvedValueOnce(sseResponse([oldChunk]));
        const onFlows = vi.fn();
        const client = new FlowStreamClient({ clusterWide: true }, { ...makeCallbacks(), onFlows });
        onFlows.mockImplementationOnce(() => {
            if (action === 'stop') client.stop();
            else client.updateFilter({ clusterWide: true, namespaces: ['default'] });
        });
        client.start();
        await vi.advanceTimersByTimeAsync(0);
        if (action === 'stop') client.start();
        await vi.advanceTimersByTimeAsync(1000);
        client.stop();
        expect(onFlows).toHaveBeenCalledTimes(2);
        expect(onFlows.mock.calls[1][0]).toEqual([{ id: 'new' }]);
    });

    test('flushes any remaining batch on stop()', async () => {
        stubFetch(async () => sseResponse([
            'event: flow\ndata: {"flows":[{"id":"a"}]}\n\n',
        ]));
        const cb = makeCallbacks();
        const client = new FlowStreamClient({}, cb, 10_000);
        client.start();
        await vi.advanceTimersByTimeAsync(0);

        expect(cb.flows).toEqual([]);
        client.stop();
        expect(cb.flows).toEqual([{ id: 'a' }]);
        expect(cb.disconnected).toBe(1);
    });

    test.each([
        ['deltas', ',"counters":"deltas"', 'deltas'],
        ['totals', ',"counters":"totals"', 'totals'],
        ['nothing', '', 'totals'],
    ])('passes on how the source reports traffic: an event that says %s', async (_, field, want) => {
        stubFetch(async () => sseResponse([`event: flow\ndata: {"flows":[{"id":"a"}]${field}}\n\n`]));
        const got: string[] = [];
        const client = new FlowStreamClient({}, { ...makeCallbacks(), onFlows: (_flows, counters) => { got.push(counters); } }, 10);
        client.start();
        await vi.advanceTimersByTimeAsync(10);

        expect(got).toEqual([want]);
        client.stop();
    });

    test('passes the source rate settings along with a live delta batch', async () => {
        const data = { flows: [{ id: 'a' }], counters: 'deltas', exportIntervalMs: 10000, rateWindowMs: 45000 };
        stubFetch(async () => sseResponse([`event: flow\ndata: ${JSON.stringify(data)}\n\n`]));
        const onFlows = vi.fn();
        const client = new FlowStreamClient({ clusterWide: true }, { ...makeCallbacks(), onFlows }, 10);
        client.start();
        await vi.advanceTimersByTimeAsync(10);
        expect(onFlows).toHaveBeenCalledWith(data.flows, 'deltas',
            { exportIntervalMs: 10000, rateWindowMs: 45000 }, [Date.now() - 10]);
        client.stop();
    });

    test('flushes the flows of a connection before onConnected of the next', async () => {
        let call = 0;
        stubFetch(async () => ++call === 1
            ? closingSseResponse(['event: flow\ndata: {"flows":[{"id":"a"}]}\n\n'])
            : sseResponse([]));
        const order: string[] = [];
        const client = new FlowStreamClient({}, {
            ...makeCallbacks(),
            onFlows: flows => { order.push(`flows ${flows.length}`); },
            onConnected: () => { order.push('connected'); },
        }, 10_000);
        client.start();
        await vi.advanceTimersByTimeAsync(1000);

        expect(order).toEqual(['connected', 'flows 1', 'connected']);
        client.stop();
    });

    test('dispatches onAuthError on HTTP 401 and stops running', async () => {
        stubFetch(async () => sseResponse([], 401));
        const cb = makeCallbacks();
        const client = new FlowStreamClient({}, cb, 10);
        client.start();
        await vi.advanceTimersByTimeAsync(0);

        expect(cb.authErrors).toBe(1);
        // A 401 does not schedule a reconnect (running is set to false).
        await vi.advanceTimersByTimeAsync(60_000);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    // A 401 is terminal: there is no token left to refresh, so the client stops for good rather
    // than hammering a session that is gone. The host logs the user out in response.
    test('a 401 stops the client and nothing restarts it on its own', async () => {
        stubFetch(async () => sseResponse([], 401));
        const cb = makeCallbacks();
        const client = new FlowStreamClient({}, cb, 10);
        client.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(cb.authErrors).toBe(1);

        await vi.advanceTimersByTimeAsync(60_000);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    // A 501 means this deployment does not serve the request, so like a 400 it is permanent and
    // reported through onError with the backend's message.
    test('reports HTTP 501 through onError and does not reconnect', async () => {
        stubFetch(async () => new Response(
            JSON.stringify({ message: 'not served', code: 'flow_source_not_served', retryable: false }), { status: 501 }));
        const cb = makeCallbacks();
        const client = new FlowStreamClient({}, cb, 10);
        client.start();
        await vi.advanceTimersByTimeAsync(0);

        expect(cb.errors.map(e => e.message)).toEqual(['not served']);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    test('does not retry an HTTP 501 whose body cannot be parsed', async () => {
        stubFetch(async () => new Response('', { status: 501 }));
        const cb = makeCallbacks();
        const client = new FlowStreamClient({}, cb, 10);
        client.start();
        await vi.advanceTimersByTimeAsync(60_000);

        expect(cb.errors).toHaveLength(1);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    // A 403 means this user may not view flow data. It is a permanent answer for the
    // request, so it must not fall through to !response.ok and drive the backoff loop against it.
    test('dispatches onForbidden on HTTP 403 and does not reconnect', async () => {
        stubFetch(async () => sseResponse([], 403));
        const cb = makeCallbacks();
        const client = new FlowStreamClient({}, cb, 10);
        client.start();
        await vi.advanceTimersByTimeAsync(0);

        expect(cb.forbidden).toBe(1);
        expect(cb.errors).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    // A retryable failure has no attempt limit - the backoff delay grows and then caps at 30s,
    // but the client keeps reconnecting into it indefinitely, the same way Gmail's own connection
    // handling does, rather than giving up and leaving the page to be manually reloaded.
    test('exponential backoff caps at 30s and keeps retrying indefinitely after a network error', async () => {
        stubFetch(async () => { throw new Error('network down'); });
        const cb = makeCallbacks();
        const client = new FlowStreamClient({}, cb, 10);
        client.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // Backoff: 1000ms, 2000ms, 4000ms, ..., capping at 30000ms.
        await vi.advanceTimersByTimeAsync(1000);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(2000);
        expect(fetchMock).toHaveBeenCalledTimes(3);
        await vi.advanceTimersByTimeAsync(4000);
        expect(fetchMock).toHaveBeenCalledTimes(4);
        await vi.advanceTimersByTimeAsync(8000);
        expect(fetchMock).toHaveBeenCalledTimes(5);
        await vi.advanceTimersByTimeAsync(16000);
        expect(fetchMock).toHaveBeenCalledTimes(6);
        // 32000ms would be next uncapped; the delay caps at 30000ms instead.
        await vi.advanceTimersByTimeAsync(30000);
        expect(fetchMock).toHaveBeenCalledTimes(7);
        await vi.advanceTimersByTimeAsync(30000);
        expect(fetchMock).toHaveBeenCalledTimes(8);

        expect(cb.errors.every(e => e.message === 'network down')).toBe(true);
    });

    // The page tells a disconnect that will resolve itself from one that will not by whether this
    // fires, so it must fire for every retry and carry the backoff delay.
    test('dispatches onReconnectScheduled with the backoff delay on each retryable failure', async () => {
        stubFetch(async () => { throw new Error('network down'); });
        const cb = makeCallbacks();
        const client = new FlowStreamClient({}, cb, 10);
        client.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(cb.reconnectDelays).toEqual([1000]);
        await vi.advanceTimersByTimeAsync(1000);
        expect(cb.reconnectDelays).toEqual([1000, 2000]);
        client.stop();
    });

    test.each([
        ['401', 401],
        ['501', 501],
        ['403', 403],
    ])('does not dispatch onReconnectScheduled on a terminal HTTP %s', async (_name, status) => {
        // A closed body, as an error response has: the client reads it for the error payload.
        stubFetch(async () => status === 501 ? new Response('', { status }) : sseResponse([], status));
        const cb = makeCallbacks();
        const client = new FlowStreamClient({}, cb, 10);
        client.start();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(cb.disconnected).toBe(1);
        expect(cb.reconnectDelays).toEqual([]);
    });

    test('does not dispatch onReconnectScheduled for a non-retryable stream error event', async () => {
        stubFetch(async () => closingSseResponse(['event: error\ndata: {"message":"rejected","retryable":false}\n\n']));
        const cb = makeCallbacks();
        const client = new FlowStreamClient({}, cb, 10);
        client.start();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(cb.disconnected).toBe(1);
        expect(cb.reconnectDelays).toEqual([]);
    });

    test('dispatches onReconnectScheduled for a retryable stream error event', async () => {
        stubFetch(async () => closingSseResponse(['event: error\ndata: {"message":"blip","retryable":true}\n\n']));
        const cb = makeCallbacks();
        const client = new FlowStreamClient({}, cb, 10);
        client.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(cb.reconnectDelays).toEqual([1000]);
        client.stop();
    });

    test('a reconnect deferred while the tab is hidden has already been announced', async () => {
        stubFetch(async () => { throw new Error('network down'); });
        vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
        const cb = makeCallbacks();
        const client = new FlowStreamClient({}, cb, 10);
        client.start();
        await vi.advanceTimersByTimeAsync(60_000);
        // Announced once when scheduled; the deferral adds no second call and no terminal one.
        expect(cb.reconnectDelays).toEqual([1000]);
        expect(cb.disconnected).toBe(1);
        client.stop();
    });

    // Reconnecting while the tab is hidden would open a new stream - and with it a new
    // session-keepalive call - purely to serve a page nobody is looking at, so a due reconnect
    // waits for the tab to become visible again instead of firing on its own timer.
    test('does not reconnect while the tab is hidden, then reconnects as soon as it is visible again', async () => {
        stubFetch(async () => { throw new Error('network down'); });
        const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
        const cb = makeCallbacks();
        const client = new FlowStreamClient({}, cb, 10);
        client.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // The reconnect comes due at 1000ms but must not fire while hidden, however long the
        // hidden tab sits there.
        await vi.advanceTimersByTimeAsync(60_000);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        visibility.mockReturnValue('visible');
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(0);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    // updateFilter() calls connect() directly, bypassing dueForReconnect(). If a reconnect was
    // deferred waiting for the tab to become visible when updateFilter() runs, that deferral must
    // not also fire once the tab does become visible - otherwise it opens a second, concurrent
    // connect() on top of the one updateFilter() just started, which stop() can no longer reach.
    test('updateFilter while a reconnect is deferred for visibility does not double-connect once visible', async () => {
        stubFetch(async () => { throw new Error('network down'); });
        const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
        const cb = makeCallbacks();
        const client = new FlowStreamClient({}, cb, 10);
        client.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // Reconnect comes due while hidden and is deferred.
        await vi.advanceTimersByTimeAsync(1000);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // A filter change reconnects immediately regardless of visibility.
        client.updateFilter({ namespaces: ['default'] });
        await vi.advanceTimersByTimeAsync(0);
        expect(fetchMock).toHaveBeenCalledTimes(2);

        // The tab becoming visible now must not trigger a second, independent reconnect.
        visibility.mockReturnValue('visible');
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(0);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    // A stream "error" event with retryable:false (e.g. FA rejected the credential) is a
    // permanent answer for this connection, not a transient failure: the client must not keep
    // reconnecting into the same rejection every reconnectDelay forever.
    test('a non-retryable stream error event stops the client without reconnecting', async () => {
        stubFetch(async () => closingSseResponse([
            'event: error\ndata: {"message":"rejected","code":"unauthenticated","retryable":false}\n\n',
        ]));
        const cb = makeCallbacks();
        const client = new FlowStreamClient({}, cb, 10);
        client.start();
        await vi.advanceTimersByTimeAsync(0);

        expect(cb.errors.map(e => e.message)).toEqual(['rejected']);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    // The batch timer is an interval, so a terminal path that only clears `running` leaves it
    // firing for the life of the page. Nothing else observes it, which is exactly why it is
    // asserted here: after a permanent stop, no timer of ours may be left pending.
    test('a non-retryable stream error event leaves no timer behind', async () => {
        stubFetch(async () => closingSseResponse([
            'event: error\ndata: {"message":"rejected","code":"unauthenticated","retryable":false}\n\n',
        ]));
        const cb = makeCallbacks();
        const client = new FlowStreamClient({}, cb, 10);
        client.start();
        await vi.advanceTimersByTimeAsync(0);

        expect(vi.getTimerCount()).toBe(0);
    });

    // The backend waits for Subscribe to confirm the stream is live (or fail) before committing
    // to a 200 (see StreamFlows), so the failures that would otherwise arrive as an SSE "error"
    // event mostly arrive as an HTTP error status carrying the same code/retryable body. A
    // permanent one must be just as terminal on that path - otherwise a rejected credential gets
    // retried forever purely because it was reported early rather than late.
    test('a non-retryable pre-200 error body stops the client without reconnecting', async () => {
        stubFetch(async () => new Response(
            JSON.stringify({ message: 'FlowAggregator rejected the credential', code: 'unauthenticated', retryable: false }),
            { status: 502, headers: { 'Content-Type': 'application/json' } },
        ));
        const cb = makeCallbacks();
        const client = new FlowStreamClient({}, cb, 10);
        client.start();
        await vi.advanceTimersByTimeAsync(0);

        expect(cb.errors.map(e => e.message)).toEqual(['FlowAggregator rejected the credential']);
        // Emphatically not onAuthError: FA rejecting the credential says nothing about the
        // antrea-ui session, and the host logs the user out when that fires.
        expect(cb.authErrors).toBe(0);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
    });

    // The retryable half of the same path: FA at capacity before the 200 is a 503, and capacity is
    // expected to free up, so this one goes back through the normal backoff.
    test('a retryable pre-200 error body reconnects with backoff', async () => {
        let calls = 0;
        stubFetch(async () => {
            calls++;
            return new Response(
                JSON.stringify({ message: 'at capacity', code: 'resource_exhausted', retryable: true }),
                { status: 503, headers: { 'Content-Type': 'application/json' } },
            );
        });
        const cb = makeCallbacks();
        const client = new FlowStreamClient({}, cb, 10);
        client.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(calls).toBe(1);
        expect(cb.errors.map(e => e.message)).toEqual(['at capacity']);

        await vi.advanceTimersByTimeAsync(1000);
        expect(calls).toBe(2);
        client.stop();
    });

    // An error status whose body is not ours at all - an nginx HTML error page, a body that never
    // arrived - must fall through to the retry path rather than being read as permanent, and the
    // reported message has to fall back to the status line so the user sees something.
    test('an unparseable error body falls back to the status line and reconnects', async () => {
        let calls = 0;
        stubFetch(async () => {
            calls++;
            return new Response('<html>502 Bad Gateway</html>', { status: 502 });
        });
        const cb = makeCallbacks();
        const client = new FlowStreamClient({}, cb, 10);
        client.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(cb.errors[0].message).toContain('502');

        await vi.advanceTimersByTimeAsync(1000);
        expect(calls).toBe(2);
        client.stop();
    });

    // A 400 means this client built a request the backend will never accept - a filter value
    // parseFlowStreamFilter rejects, for instance - so no retry can ever succeed. That must hold
    // even when the body cannot be parsed into the usual code/retryable shape (a plain
    // {"error": "..."} body, or a proxy's own error page), the same way a 403 is always terminal
    // regardless of its body.
    test('a 400 with an unparseable body stops the client without reconnecting', async () => {
        stubFetch(async () => new Response(
            JSON.stringify({ error: 'invalid flowType value "bogus"' }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
        ));
        const cb = makeCallbacks();
        const client = new FlowStreamClient({}, cb, 10);
        client.start();
        await vi.advanceTimersByTimeAsync(0);

        expect(cb.errors).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
    });

    // A stream "error" event with retryable:true (e.g. FA at capacity) must still reconnect with
    // the normal exponential backoff.
    test('a retryable stream error event still reconnects', async () => {
        let calls = 0;
        stubFetch(async () => {
            calls++;
            return closingSseResponse([
                'event: error\ndata: {"message":"at capacity","code":"resource_exhausted","retryable":true}\n\n',
            ]);
        });
        const cb = makeCallbacks();
        const client = new FlowStreamClient({}, cb, 10);
        client.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(calls).toBe(1);

        await vi.advanceTimersByTimeAsync(1000);
        expect(calls).toBe(2);
        client.stop();
    });

    // reconnectAttempts must reset on actual data flowing, not on the HTTP 200 that opens the
    // connection: the backend can return 200 and then fail immediately via an "error" event, so
    // resetting on the 200 alone would keep every retry at the flat first backoff step forever
    // instead of growing it.
    test('reconnectAttempts resets on a flow event, not on the 200 that opens the connection', async () => {
        let call = 0;
        stubFetch(async () => {
            call++;
            // Every connection attempt returns 200 and then an immediate retryable error, with
            // no flow data ever received.
            return closingSseResponse([
                'event: error\ndata: {"message":"at capacity","code":"resource_exhausted","retryable":true}\n\n',
            ]);
        });
        const cb = makeCallbacks();
        const client = new FlowStreamClient({}, cb, 10);
        client.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(call).toBe(1);

        // If reconnectAttempts were reset on the 200, this would still be a 1000ms backoff
        // instead of growing to 2000ms.
        await vi.advanceTimersByTimeAsync(1000);
        expect(call).toBe(2);
        await vi.advanceTimersByTimeAsync(1000);
        expect(call).toBe(2); // Not yet: backoff grew to 2000ms.
        await vi.advanceTimersByTimeAsync(1000);
        expect(call).toBe(3);
        client.stop();
    });

    test('stop() aborts the in-flight fetch', async () => {
        let capturedSignal: AbortSignal | undefined;
        stubFetch(async (_url, init) => {
            capturedSignal = init?.signal as AbortSignal;
            return sseResponse([]);
        });
        const cb = makeCallbacks();
        const client = new FlowStreamClient({}, cb, 10);
        client.start();
        await vi.advanceTimersByTimeAsync(0);

        expect(capturedSignal?.aborted).toBe(false);
        client.stop();
        expect(capturedSignal?.aborted).toBe(true);
    });

    test('updateFilter() while running aborts and reconnects with the new filter', async () => {
        stubFetch(async () => sseResponse([]));
        const cb = makeCallbacks();
        const client = new FlowStreamClient({}, cb, 10);
        client.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        client.updateFilter({ namespaces: ['default'] });
        await vi.advanceTimersByTimeAsync(0);

        expect(fetchMock).toHaveBeenCalledTimes(2);
        const [url] = fetchMock.mock.calls[1];
        expect(url).toContain('namespaces=default');
        client.stop();
    });
    test('a completion event reports truncation', async () => {
        stubFetch(async () => closingSseResponse([
            'event: complete\ndata: {"snapshotCount":2,"maxCount":2,"truncated":true}\n\n',
        ]));
        const cb = makeCallbacks();
        cb.onCompleted = vi.fn();
        const client = new FlowStreamClient({ clusterWide: true, follow: false, maxCount: 2 }, cb, 10_000);
        client.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(cb.onCompleted).toHaveBeenCalledWith({ snapshotCount: 2, maxCount: 2, truncated: true });
    });
    test('a relative window is resolved to since again on the client\'s own reconnect', async () => {
        vi.setSystemTime(new Date('2026-10-23T01:00:00Z'));
        stubFetch(async () => closingSseResponse([]));
        const sinceOf = (call: number) => new URL(fetchMock.mock.calls[call][0], 'http://test').searchParams.get('since');
        const client = new FlowStreamClient({ clusterWide: true, follow: true, sinceSeconds: 900 }, makeCallbacks(), 10_000);
        client.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(sinceOf(0)).toBe('2026-10-23T00:45:00.000Z');

        await vi.advanceTimersByTimeAsync(3_600_000);
        expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
        const last = fetchMock.mock.calls.length - 1;
        expect(Date.parse(sinceOf(last) as string)).toBeGreaterThan(Date.parse('2026-10-23T01:00:00Z'));
        client.stop();
    });
    test('finite completion flushes the final batch and never reconnects', async () => {
        stubFetch(async () => closingSseResponse([
            'event: flow\ndata: {"flows":[{"id":"last"}]}\n\n',
            'event: complete\ndata: {"snapshotCount":1,"maxCount":10000}\n\n',
        ]));
        const cb = makeCallbacks();
        cb.onCompleted = vi.fn(() => expect(cb.flows).toEqual([{ id: 'last' }]));
        const client = new FlowStreamClient({ clusterWide: true, source: 'flow-history', follow: false, since: '2026-10-23T00:00:00Z', maxCount: 10000 }, cb, 10_000);
        client.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(cb.onCompleted).toHaveBeenCalledWith({ snapshotCount: 1, maxCount: 10000, truncated: false });
        const params = new URL(fetchMock.mock.calls[0][0], 'http://test').searchParams;
        expect(params.get('source')).toBe('flow-history');
        expect(params.get('follow')).toBe('false');
        expect(params.get('since')).toBe('2026-10-23T00:00:00Z');
        expect(params.get('maxCount')).toBe('10000');
        await vi.advanceTimersByTimeAsync(60_000);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
        client.stop();
    });

    test('sends no source parameter unless the filter names one', async () => {
        stubFetch(async () => sseResponse([]));
        const client = new FlowStreamClient({ clusterWide: true }, makeCallbacks(), 10);
        client.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(new URL(fetchMock.mock.calls[0][0], 'http://test').searchParams.has('source')).toBe(false);
        client.stop();
    });

    test('selecting every policy outcome has the same request and identity as no restriction', async () => {
        const filter: FlowStreamFilter = { clusterWide: true, networkPolicyOutcomes: ['denied', 'allowed', 'denied', 'unprotected'] };
        expect(streamFilterKey(filter)).toBe(streamFilterKey({ clusterWide: true }));
        stubFetch(async () => sseResponse([]));
        const client = new FlowStreamClient(filter, makeCallbacks(), 10);
        client.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(new URL(fetchMock.mock.calls[0][0], 'http://test').searchParams.has('networkPolicyOutcomes')).toBe(false);
        client.stop();
    });

    test('a different source is a different stream', () => {
        expect(streamFilterKey({ clusterWide: true, source: 'a' })).not.toBe(streamFilterKey({ clusterWide: true, source: 'b' }));
        expect(streamFilterKey({ clusterWide: true })).toBe(streamFilterKey({ clusterWide: true, source: '' }));
    });

    test.each(['empty success', 'EOF', 'server error'])('finite query: %s', async scenario => {
        const chunks = scenario === 'empty success'
            ? ['event: complete\ndata: {"snapshotCount":0,"maxCount":10000}\n\n']
            : scenario === 'server error' ? ['event: error\ndata: {"message":"query failed","retryable":true}\n\n'] : [];
        stubFetch(async () => closingSseResponse(chunks));
        const cb = makeCallbacks();
        cb.onCompleted = vi.fn();
        const client = new FlowStreamClient({ clusterWide: true, follow: false }, cb);
        client.start();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(cb.onCompleted).toHaveBeenCalledTimes(scenario === 'empty success' ? 1 : 0);
        expect(cb.errors).toHaveLength(scenario === 'empty success' ? 0 : 1);
        expect(vi.getTimerCount()).toBe(0);
        client.stop();
    });

    test('a canceled query cannot deliver stale records into its replacement', async () => {
        let oldStream!: ReadableStreamDefaultController<Uint8Array>;
        const response = new Response(new ReadableStream<Uint8Array>({ start(c) { oldStream = c; } }));
        let calls = 0;
        stubFetch(async () => ++calls === 1 ? response : closingSseResponse([
            'event: flow\ndata: {"flows":[{"id":"new"}]}\n\n',
            'event: complete\ndata: {"snapshotCount":1,"maxCount":10000}\n\n',
        ]));
        const cb = makeCallbacks();
        cb.onCompleted = vi.fn();
        const client = new FlowStreamClient({ observedNamespace: 'old', follow: false }, cb);
        client.start();
        await vi.advanceTimersByTimeAsync(0);
        client.updateFilter({ observedNamespace: 'new', follow: false });
        oldStream.enqueue(new TextEncoder().encode('event: flow\ndata: {"flows":[{"id":"old"}]}\n\n'));
        oldStream.close();
        await vi.advanceTimersByTimeAsync(0);
        expect(cb.flows).toEqual([{ id: 'new' }]);
        expect(cb.onCompleted).toHaveBeenCalledTimes(1);
        client.stop();
    });

});
