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

import { Flow } from './flow-types.js';
import { getApiBase } from './api.js';

export type FlowFilterDirection = 'both' | 'from' | 'to';
export type FlowTypeName = 'intra-node' | 'inter-node' | 'to-external' | 'from-external';
const POLICY_OUTCOMES = ['allowed', 'denied', 'unprotected'] as const;
export type NetworkPolicyOutcome = typeof POLICY_OUTCOMES[number];

export function restrictedPolicyOutcomes(outcomes?: NetworkPolicyOutcome[]): NetworkPolicyOutcome[] {
    const selected = POLICY_OUTCOMES.filter(outcome => outcomes?.includes(outcome));
    return selected.length === POLICY_OUTCOMES.length ? [] : selected;
}

/** Peer filters. These narrow the stream; they do not authorize it. Their endpoint criteria
 * (namespaces, pods, podLabelSelector, ips) all match the one endpoint the direction picks, on
 * either end of the flow, so a namespace outside the stream's scope is legal here: it selects the
 * flows whose other end is in it.
 * No scope of its own: a caller building one of these has to add a FlowStreamScope to get a
 * FlowStreamFilter the backend will accept, which is the point - see _composeFilter in
 * antrea-flow-visibility-page.ts, the one place that does it. */
export interface FlowPeerFilter {
    namespaces?: string[];
    pods?: string[];
    podLabelSelector?: string;
    /** Destination Services, each as namespace/name. */
    services?: string[];
    flowTypes?: FlowTypeName[];
    networkPolicyOutcomes?: NetworkPolicyOutcome[];
    ips?: string[];
    direction?: FlowFilterDirection;
}

/** What a flow stream is authorized against: the flow source checks RBAC against this and
 * resolves each endpoint's disclosure tier relative to it. Modeled as a discriminated union,
 * rather than two optional fields, so a filter missing a scope - or naming both - is a compile
 * error instead of a request the backend always answers 400 to. */
export type FlowStreamScope =
    | { observedNamespace: string; clusterWide?: never }
    | { observedNamespace?: never; clusterWide: true };

/** The start of a query's window: either a fixed time, or a window that ends when the
 * request is sent. Modeled as a union, like FlowStreamScope, so naming both is a compile error. */
export type FlowQuerySince =
    | {
        /** A fixed start time. A re-sent query covers everything from it up to the time of the
         * request, so a window that is meant to trail the clock should use `sinceSeconds`. */
        since?: string;
        sinceSeconds?: never;
    }
    | {
        since?: never;
        /** A window of this many seconds that ends when the request is sent. The page resolves
         * it to an absolute `since` each time it sends a request - on a host's change, a scope
         * change, applying or resetting filters, resuming after a pause and a reconnect - so the
         * window does not grow while the page stays open. */
        sinceSeconds?: number;
    };

export type FlowQueryOptions = FlowQuerySince & {
    /** Names a configured flow source. Left unset, the backend picks the first source able to
     * serve the request, and no source parameter is sent. */
    source?: string;
    follow?: boolean;
    maxCount?: number;
    /** Re-runs a query whose other parameters are unchanged. The page ignores a query equal to
     * the one it has open, so a host that wants to refresh or retry a query hands over the same
     * query with a different requestId. It is part of the query's identity but is never sent to the backend. */
    requestId?: string | number;
};
export type FlowStreamFilter = FlowPeerFilter & FlowStreamScope & FlowQueryOptions;
/** What a host asks the flow page to show. `follow: true` is a live stream; `follow: false` is a
 * finite query that ends with a completion event. */
export type FlowQuery = FlowQueryOptions & { follow: boolean };
/** The backend's completion event. `truncated` is true when the source had more records than
 * `maxCount`: the result is incomplete, and which records made it in is arbitrary. */
export interface FlowQueryCompletion { snapshotCount: number; maxCount: number; truncated: boolean; }

/** Fired by the flow page whenever the state of its query changes, so that a host can disable its
 * own controls while a query runs and report an incomplete result. `maxCount` is the limit of the
 * query (the backend's default of 1,000,000 when the query sets none; the source is asked for one
 * record more to detect truncation), known once the query completes, until then it is 0. A
 * finite query is incomplete for any of three reasons: `truncated` is true when the source had
 * more records than `maxCount`; `evicted` is true when the page's store evicted connections
 * during the query, so the oldest are missing, and in delta mode the page may show
 * partial totals; `droppedCount` is the number of records the source reports it lost, which does
 * not end the query. Narrowing the query with filters or a shorter time window helps in each
 * case. A live stream reports none of the three. */
export const FLOW_QUERY_STATE_EVENT = 'antrea-flow-query-state';
export interface FlowQueryStateDetail {
    state: 'idle' | 'loading' | 'complete' | 'error';
    snapshotCount: number;
    maxCount: number;
    truncated: boolean;
    evicted: boolean;
    droppedCount: number;
}

export function streamFilterKey(f: FlowStreamFilter): string {
    const namespaces = [...(f.namespaces ?? [])].sort();
    const pods = [...(f.pods ?? [])].sort();
    const services = [...(f.services ?? [])].sort();
    const flowTypes = [...(f.flowTypes ?? [])].sort();
    const networkPolicyOutcomes = restrictedPolicyOutcomes(f.networkPolicyOutcomes);
    const ips = [...(f.ips ?? [])].sort();
    const direction = f.direction && f.direction !== 'both' ? f.direction : 'both';
    // The scope must be part of the key. This is the reconnect predicate, so a scope change that
    // did not alter the key would leave the old stream running while the UI claimed to be showing
    // a different namespace — the one way this feature can silently show wrong data.
    return JSON.stringify({
        source: f.source ?? '',
        follow: f.follow ?? true,
        // The relative window, not the time it resolves to: that moves with every request, and
        // an unchanged query must stay equal to itself.
        since: f.since ?? '',
        sinceSeconds: f.sinceSeconds ?? null,
        maxCount: f.maxCount ?? 0,
        requestId: f.requestId ?? '',
        namespaces,
        pods,
        podLabelSelector: f.podLabelSelector ?? '',
        services,
        flowTypes,
        networkPolicyOutcomes,
        ips,
        direction,
        observedNamespace: f.observedNamespace ?? '',
        clusterWide: f.clusterWide ?? false,
    });
}

/** How a stream's source reports traffic, as the backend configures it: `totals` when each record
 * carries the connection's cumulative counters, `deltas` to sum delta counters,
 * the traffic since the previous report of the connection. */
export type FlowCounters = 'totals' | 'deltas';

export interface RateSettings {
    exportIntervalMs?: number;
    rateWindowMs?: number;
}

export interface FlowStreamCallbacks {
    onCompleted?: (result: FlowQueryCompletion) => void;
    /** Receives batched flows and their corresponding receipt times in Unix milliseconds. */
    onFlows: (flows: Flow[], counters: FlowCounters, settings?: RateSettings, receivedAt?: number[]) => void;
    onError: (error: Error) => void;
    onDropped?: (droppedCount: number) => void;
    onConnected?: () => void;
    onDisconnected?: () => void;
    /** Called when a retryable failure has scheduled another connection attempt, after the
     * onDisconnected for that failure. It tells a disconnect that will resolve itself (the
     * stream is retried indefinitely) apart from one that will not: a terminal failure fires
     * onDisconnected without this. It fires once, when the attempt is scheduled; an attempt that
     * comes due while the tab is hidden is deferred without a further call, and the reconnect
     * this call announced is still pending until the tab is visible again. delayMs is the backoff
     * before the attempt is due, not a promise of when it will connect. */
    onReconnectScheduled?: (delayMs: number) => void;
    /** Called on HTTP 401, i.e. the antrea-ui session is over. There is nothing to retry: the host
     * should log the user out. Note that a flow source rejecting the credential is *not*
     * this: it reaches onError with an "unauthenticated" code and never a 401, because it says
     * nothing about the antrea-ui session and must not log the user out of the rest of the UI. */
    onAuthError?: () => void;
    /** Called on HTTP 403, i.e. this user is not permitted to view flow data. This is a
     * permanent answer for the request, not a transient failure: there is nothing to retry. */
    onForbidden?: () => void;
}

interface SSEEvent { type: string; data: string; }
/** `counters` is absent from a backend that predates it, whose sources all send totals. */
interface SSEFlowEvent extends RateSettings { flows: Flow[]; counters?: string; }
interface SSEDroppedEvent { droppedCount: number; }
/** The backend's flow-stream error payload (apisv1.FlowStreamErrorEvent). The same shape arrives
 * two ways: as the body of an SSE "error" event once the stream is open, and as the JSON body of
 * an HTTP error response when the failure happens before the backend commits to a 200. `retryable`
 * is what decides between reconnecting and stopping, on either path. */
interface FlowStreamErrorPayload { message: string; code?: string; retryable?: boolean; }

function buildStreamURL(filter: FlowStreamFilter): string {
    const params = new URLSearchParams();
    if (filter.source) params.set('source', filter.source);
    if (filter.follow !== undefined) params.set('follow', String(filter.follow));
    if (filter.sinceSeconds !== undefined) {
        // Resolved here, on every connect including the client's own reconnects, so each attempt
        // counts back from now.
        params.set('since', new Date(Date.now() - filter.sinceSeconds * 1000).toISOString());
    } else if (filter.since) {
        params.set('since', filter.since);
    }
    if (filter.maxCount !== undefined) params.set('maxCount', String(filter.maxCount));
    if (filter.namespaces?.length) params.set('namespaces', filter.namespaces.join(','));
    if (filter.pods?.length) params.set('pods', filter.pods.join(','));
    if (filter.podLabelSelector) params.set('podLabelSelector', filter.podLabelSelector);
    if (filter.services?.length) params.set('services', filter.services.join(','));
    if (filter.flowTypes?.length) params.set('flowTypes', filter.flowTypes.join(','));
    const outcomes = restrictedPolicyOutcomes(filter.networkPolicyOutcomes);
    if (outcomes.length) params.set('networkPolicyOutcomes', outcomes.join(','));
    if (filter.ips?.length) params.set('ips', filter.ips.join(','));
    if (filter.direction && filter.direction !== 'both') params.set('direction', filter.direction);
    if (filter.observedNamespace) params.set('observedNamespace', filter.observedNamespace);
    if (filter.clusterWide) params.set('clusterWide', 'true');
    return `${getApiBase()}/api/v1/flows/stream?${params.toString()}`;
}

/**
 * FlowStreamClient manages an SSE connection to the flow stream endpoint.
 *
 * Authentication is the session cookie, which the browser attaches to the SSE fetch itself. The
 * backend keeps the session alive for as long as the stream is attached, and closes the stream if
 * the session ends. On HTTP 401 the session is gone for good: onAuthError() fires and the stream
 * stops for good too. On HTTP 501, this deployment does not serve the request: like a 400, the
 * stream stops for good and onError() reports the backend's message.
 *
 * A retryable failure (see scheduleReconnect) is retried indefinitely with a backoff that caps at
 * 30s, never given up on outright. A reconnect due while the tab is hidden is deferred until it
 * becomes visible again (see dueForReconnect) instead of firing in the background.
 */
export class FlowStreamClient {
    private abortController: AbortController | null = null;
    private batchBuffer: Flow[] = [];
    // Record the receipt time of each flow so batching never extends its live rate.
    private receivedAt: number[] = [];
    // How the source of the buffered flows reports traffic, from the latest "flow" event.
    private settings?: RateSettings;
    private counters: FlowCounters = 'totals';
    private batchTimer: ReturnType<typeof setInterval> | null = null;
    private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    private reconnectAttempts = 0;
    // Set by handleSSEEvent when the backend reports a non-retryable stream error (e.g. FA
    // rejected the credential). Checked once the current connect() attempt ends, so a permanent
    // failure stops the client instead of retrying it every reconnectDelay forever - the backend's
    // 200-then-error-event shape otherwise looks identical to a healthy connection that happened
    // to drop, which is what reconnectAttempts is normally reset for.
    private streamErrorIsPermanent = false;
    private queryFailed = false;
    private completion: FlowQueryCompletion | null = null;
    private filter: FlowStreamFilter;
    private callbacks: FlowStreamCallbacks;
    private batchIntervalMs: number;
    private running = false;
    // Set while a reconnect is due but the tab is hidden; cleared, and acted on, by
    // onVisibilityChange. See dueForReconnect for why a due reconnect does not just fire.
    private reconnectPendingVisibility = false;

    constructor(
        filter: FlowStreamFilter,
        callbacks: FlowStreamCallbacks,
        batchIntervalMs = 1000,
    ) {
        this.filter = filter;
        this.callbacks = callbacks;
        this.batchIntervalMs = batchIntervalMs;
    }

    start(): void {
        if (this.running) return;
        this.running = true;
        this.reconnectAttempts = 0;
        this.startBatchTimer();
        document.addEventListener('visibilitychange', this.onVisibilityChange);
        this.connect();
    }

    stop(): void {
        this.running = false;
        this.abortController?.abort();
        this.abortController = null;
        this.stopBatchTimer();
        if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
        this.reconnectPendingVisibility = false;
        document.removeEventListener('visibilitychange', this.onVisibilityChange);
        this.flushBatch();
        this.callbacks.onDisconnected?.();
    }

    /** Discards records received before Clear without interrupting the stream. */
    discardPendingFlows(): void {
        this.batchBuffer = [];
        this.receivedAt = [];
    }

    updateFilter(filter: FlowStreamFilter): void {
        this.filter = filter;
        if (this.running) {
            this.abortController?.abort();
            if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
            this.flushBatch();
            this.reconnectAttempts = 0;
            this.connect();
        }
    }

    private startBatchTimer(): void {
        this.batchTimer = setInterval(() => this.flushBatch(), this.batchIntervalMs);
    }

    private stopBatchTimer(): void {
        if (this.batchTimer) { clearInterval(this.batchTimer); this.batchTimer = null; }
    }

    private flushBatch(): void {
        if (this.batchBuffer.length === 0) return;
        const batch = this.batchBuffer;
        const receivedAt = this.receivedAt;
        this.discardPendingFlows();
        this.callbacks.onFlows(batch, this.counters, this.settings, receivedAt);
    }

    /** Stops the client for good, for a failure that retrying cannot fix. Every terminal path goes
     * through here rather than just clearing `running`: the batch timer is an interval, so a path
     * that forgets to stop it leaves it firing for the life of the page. This does flush, so
     * flows already received before the terminal failure still reach onFlows; unlike stop(), it
     * does not fire onDisconnected - the caller does that, since the ordering differs by path. */
    private haltPermanently(): void {
        this.running = false;
        this.stopBatchTimer();
        if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
        this.reconnectPendingVisibility = false;
        document.removeEventListener('visibilitychange', this.onVisibilityChange);
        this.flushBatch();
    }

    /** Parses the backend's error payload out of a non-OK response, or returns null if the body is
     * not one (a proxy's HTML error page, a truncated body, an older backend). */
    private static async readErrorPayload(response: Response): Promise<FlowStreamErrorPayload | null> {
        try {
            const payload = await response.json() as FlowStreamErrorPayload;
            return typeof payload?.message === 'string' ? payload : null;
        } catch {
            return null;
        }
    }

    private async connect(): Promise<void> {
        if (!this.running) return;
        // Any call here starts a fresh attempt, so a deferred reconnect waiting on
        // onVisibilityChange (see dueForReconnect) is moot - most importantly when this call
        // came from updateFilter() rather than from that deferral itself: without clearing it,
        // the tab later becoming visible would fire a second, concurrent connect() on top of
        // this one, orphaning it (stop() can only abort the abortController this call is about
        // to overwrite).
        this.reconnectPendingVisibility = false;
        const controller = new AbortController();
        this.abortController = controller;
        const current = () => this.running && this.abortController === controller;
        this.streamErrorIsPermanent = false;
        this.queryFailed = false;
        this.completion = null;
        const url = buildStreamURL(this.filter);
        try {
            const response = await fetch(url, {
                credentials: 'include',
                headers: { 'Accept': 'text/event-stream' },
                signal: controller.signal,
            });

            if (!current()) return;

            if (response.status === 401) {
                this.haltPermanently();
                this.callbacks.onAuthError?.();
                this.callbacks.onDisconnected?.();
                return;
            }

            // Handled here rather than falling through to !response.ok, which would drive the
            // exponential-backoff reconnect loop against a permanent answer.
            if (response.status === 403) {
                this.haltPermanently();
                this.callbacks.onForbidden?.();
                this.callbacks.onDisconnected?.();
                return;
            }

            if (!response.ok) {
                // The backend waits for Subscribe to confirm the stream is live (or fail) before
                // committing to a response, so a failure at stream open arrives here as an HTTP
                // status, with the same code/retryable classification in the body. That includes
                // the backend's own initial-response timeout, which arrives as a retryable 502.
                // Honour the classification here: without this, a permanent failure (the Flow
                // Aggregator rejecting the credential, a credential this deployment cannot mint)
                // would be retried forever purely because it was reported early enough to be an
                // HTTP status rather than late enough to be an event. A body we cannot parse falls
                // through to the retry path, which is the safer default for an unrecognized
                // failure, except a 400 (like 403), which means this client built a request the
                // backend will never accept, and a 501, which means this deployment does not
                // serve the request: no retry can help either.
                const payload = await FlowStreamClient.readErrorPayload(response);
                if (!current()) return;
                const message = payload?.message ?? `Flow stream: ${response.status} ${response.statusText}`;
                if (payload?.retryable === false || response.status === 400 || response.status === 501) {
                    this.haltPermanently();
                    this.callbacks.onError(new Error(message));
                    this.callbacks.onDisconnected?.();
                    return;
                }
                throw new Error(message);
            }
            if (!response.body) throw new Error('Response body is null');

            // The flows still buffered came from the previous connection. They go first, so that a
            // host that restarts its delta sums on onConnected does not add them to the new sums.
            this.flushBatch();
            if (!current()) return;
            this.callbacks.onConnected?.();
            if (!current()) return;

            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            while (this.running) {
                const { done, value } = await reader.read();
                if (!current()) return;
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                const { parsed, remaining } = this.parseSSEBuffer(buffer);
                buffer = remaining;
                for (const event of parsed) {
                    this.handleSSEEvent(event, current);
                    if (!current()) return;
                }
                if (this.filter.follow === false && this.completion) {
                    await reader.cancel();
                    break;
                }
            }
            if (!current()) return;
            if (this.filter.follow === false) {
                // A proxy closing the response is not proof the finite query succeeded.
                if (!this.completion && !this.queryFailed) throw new Error('Flow query interrupted before completion.');
                const completion = this.completion;
                this.haltPermanently(); // Flush the last batch before the completion callback.
                if (completion && !this.queryFailed) this.callbacks.onCompleted?.(completion);
                this.callbacks.onDisconnected?.();
                return;
            }
        } catch (err) {
            if (!current()) return;
            if (err instanceof DOMException && err.name === 'AbortError') return;
            this.callbacks.onError(err instanceof Error ? err : new Error(String(err)));
        }
        this.callbacks.onDisconnected?.();
        if (this.filter.follow === false) {
            this.haltPermanently();
            return;
        }
        if (this.streamErrorIsPermanent) {
            // Same terminal treatment as onAuthError/onForbidden above: retrying
            // would just reproduce the same rejection every reconnectDelay, forever.
            this.haltPermanently();
            return;
        }
        if (this.running) this.scheduleReconnect();
    }

    private parseSSEBuffer(buffer: string): { parsed: SSEEvent[]; remaining: string } {
        const events: SSEEvent[] = [];
        const normalized = buffer.replace(/\r\n/g, '\n');
        const blocks = normalized.split('\n\n');
        const remaining = blocks.pop() ?? '';
        for (const block of blocks) {
            if (!block.trim()) continue;
            let eventType = 'message';
            let data = '';
            let isComment = false;
            for (const line of block.split('\n')) {
                if (line.startsWith(':')) { isComment = true; }
                else if (line.startsWith('event:')) { eventType = line.slice(6).trim(); }
                else if (line.startsWith('data:')) {
                    const value = line.startsWith('data: ') ? line.slice(6) : line.slice(5);
                    data += (data ? '\n' : '') + value;
                }
            }
            if (data) events.push({ type: eventType, data });
            // The backend's keepalive comment (": keepalive\n\n") carries no data: line, so it
            // would otherwise be silently dropped here. Surface it as its own event so
            // handleSSEEvent can treat it as proof the connection is alive - without it, a filter
            // that matches nothing would leave reconnectAttempts never reset, so a connection
            // that later drops backs off at the full 30s delay despite never having failed.
            else if (isComment) events.push({ type: 'comment', data: '' });
        }
        return { parsed: events, remaining };
    }

    private handleSSEEvent(event: SSEEvent, current: () => boolean): void {
        try {
            if (event.type === 'flow') {
                const payload = JSON.parse(event.data) as SSEFlowEvent;
                if (payload.flows?.length) {
                    // Reset here, not on the 200 that opens the connection: the backend can
                    // return 200 and then fail immediately via an "error" event (see below), so
                    // resetting on the 200 alone made every failure retry at a flat 1s delay
                    // forever instead of backing off. Flows are one signal that the connection is
                    // healthy, but not the only one - a narrow filter can leave the FA ring buffer
                    // empty for a long time without anything being wrong, which is why the
                    // "comment" case below (the backend's periodic keepalive) resets this too.
                    this.reconnectAttempts = 0;
                    this.counters = payload.counters === 'deltas' ? 'deltas' : 'totals';
                    this.settings = { exportIntervalMs: payload.exportIntervalMs, rateWindowMs: payload.rateWindowMs };
                    const now = Date.now();
                    for (const flow of payload.flows) {
                        this.batchBuffer.push(flow);
                        this.receivedAt.push(now);
                        // Bound the queue even when a background tab throttles timers.
                        if (this.batchBuffer.length >= 10_000) {
                            this.flushBatch();
                            // onFlows can stop or replace this stream mid-event.
                            if (!current()) return;
                        }
                    }
                }
            } else if (event.type === 'comment') {
                this.reconnectAttempts = 0;
            } else if (event.type === 'dropped') {
                const payload = JSON.parse(event.data) as SSEDroppedEvent;
                this.reconnectAttempts = 0;
                this.callbacks.onDropped?.(payload.droppedCount);
            } else if (event.type === 'complete' && this.filter.follow === false) {
                const result = JSON.parse(event.data) as FlowQueryCompletion;
                if (Number.isInteger(result.snapshotCount) && result.snapshotCount >= 0 &&
                    Number.isInteger(result.maxCount) && result.maxCount > 0) {
                    this.completion = { snapshotCount: result.snapshotCount, maxCount: result.maxCount, truncated: result.truncated === true };
                }
            } else if (event.type === 'error') {
                this.queryFailed = true;
                const payload = JSON.parse(event.data) as FlowStreamErrorPayload;
                if (payload.retryable === false) this.streamErrorIsPermanent = true;
                this.callbacks.onError(new Error(payload.message));
            }
        } catch (err) { console.error('Failed to parse SSE event', event, err); }
    }

    // Retries a retryable failure indefinitely, the same way Gmail's own connection handling
    // does: there is no failure count here to give up after, only a delay that grows on each
    // attempt and caps at 30s, so a flow source restart or a network blip that outlasts a
    // few attempts is still there to reconnect to whenever it recovers. A failure worth giving
    // up on outright (a rejected credential, no source serving the mode) never reaches this
    // method - it goes through haltPermanently instead.
    private scheduleReconnect(): void {
        const delay = Math.min(1000 * Math.pow(2, this.reconnectAttempts), 30000);
        this.reconnectAttempts++;
        this.reconnectTimer = setTimeout(() => this.dueForReconnect(), delay);
        this.callbacks.onReconnectScheduled?.(delay);
    }

    // A reconnect due while the tab is hidden does not fire: retrying here would open a new
    // stream - and with it a new session-keepalive call (see RequestAuth.KeepAlive) - purely to
    // serve a page nobody is looking at. That is different from an already-open stream, which is
    // deliberately allowed to keep the session alive in the background; this is about not
    // *initiating* one. onVisibilityChange fires the reconnect immediately once the tab is
    // visible again instead of waiting for whatever the backoff delay happened to be.
    private dueForReconnect(): void {
        if (document.visibilityState === 'hidden') {
            this.reconnectPendingVisibility = true;
            return;
        }
        this.connect();
    }

    private onVisibilityChange = (): void => {
        if (this.reconnectPendingVisibility && document.visibilityState === 'visible') {
            this.reconnectPendingVisibility = false;
            this.connect();
        }
    };
}
