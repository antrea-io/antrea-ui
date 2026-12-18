/**
 * Copyright 2026 Antrea Authors.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { Flow, NetworkPolicyRuleAction, NetworkPolicyType, connectionKey } from './flow-types.js';
import type { FlowCounters } from './flow-stream.js';
import { mapEndpoints } from './map-endpoint.js';
import type { NodePolicy } from './node-card.js';

const DEFAULT_MAX_ENTRIES = 10_000;

const NO_TRAFFIC = { packets: 0, octets: 0, reversePackets: 0, reverseOctets: 0 };

// RATE_WINDOW_MS is the length of the sliding window used to compute the bit rate.
// It is measured against each flow's own endTs (cluster clock), not the wall-clock time
// at which records are received, so the gRPC stream backfilling many historical records
// at once on connect does not distort the rate. It is deliberately larger than the Flow
// Aggregator's active flow timeout (~60s) so a steady flow keeps at least two samples in
// the window.
const RATE_WINDOW_MS = 120_000;

// MAX_SAMPLES caps the per-connection sample history to bound memory.
const MAX_SAMPLES = 32;

// FlowSample is a point-in-time observation of a connection's cumulative byte count,
// timestamped by the flow record's endTs (in ms).
export interface FlowSample {
    t: number;
    bytes: number;
}

/** The policy that a record reports for one direction of a connection. */
export interface PolicyVerdict {
    name: string;
    type: NetworkPolicyType;
    action: NetworkPolicyRuleAction;
}

/** The pair of ingress and egress policies that one record carries. */
export interface FlowVerdict {
    ingress: PolicyVerdict;
    egress: PolicyVerdict;
}

// DeltaSums are the sums of the delta counters received for one connection key, forward and
// reverse.
interface DeltaSums {
    packets: number;
    octets: number;
    reversePackets: number;
    reverseOctets: number;
}

export interface FlowEntry {
    key: string;
    // flow is the record shown for the key: the last one received from a live stream, or the one
    // with the latest endTs in a finite query. Endpoints and policy fields come from it. For a
    // source that sends deltas only, it is a copy whose packet and octet totals are the sums of
    // the key's delta counters (see FlowStore), not the totals of any one record.
    flow: Flow;
    firstSeen: number;
    lastSeen: number;
    // samples holds recent (endTs, cumulative-bytes) observations within RATE_WINDOW_MS,
    // used to derive the sliding-window bit rate (see entryBitRate).
    samples: FlowSample[];
    // verdicts holds each distinct verdict that a record for this key has carried, in the order
    // first received. The key masks the source port, so the connections it covers can each be
    // handled by a different policy, and a later record does not replace an earlier verdict.
    // Verdicts are never removed while the entry lives: after a policy change, the old verdict
    // stays until the store is cleared (the Clear button, or any change to the stream request)
    // or the entry is evicted. This is deliberate. Keeping only the latest verdict would hide a
    // denial seen on another connection under the same key, and expiring entries would empty the
    // live view between bursts on a quiet cluster.
    verdicts: FlowVerdict[];
}

function flowVerdict({ k8s }: Flow): FlowVerdict {
    return {
        ingress: { name: k8s.ingressNetworkPolicyName, type: k8s.ingressNetworkPolicyType, action: k8s.ingressNetworkPolicyRuleAction },
        egress: { name: k8s.egressNetworkPolicyName, type: k8s.egressNetworkPolicyType, action: k8s.egressNetworkPolicyRuleAction },
    };
}

function samePolicy(a: PolicyVerdict, b: PolicyVerdict): boolean {
    return a.name === b.name && a.type === b.type && a.action === b.action;
}

// withVerdict returns verdicts with the verdict of flow appended, or verdicts itself if it
// already holds that verdict.
function withVerdict(verdicts: FlowVerdict[], flow: Flow): FlowVerdict[] {
    const verdict = flowVerdict(flow);
    const known = verdicts.some(v => samePolicy(v.ingress, verdict.ingress) && samePolicy(v.egress, verdict.egress));
    return known ? verdicts : [...verdicts, verdict];
}

// A connection key can outlive either Pod. Keep node metadata separate from edge verdicts,
// which summarize the entire key and distinguish only policy name, type and action.
interface ObservedPolicy {
    order: number;
    policy: NodePolicy;
}

// Entries for a connection share an append-only index. Each entry keeps its own count
// so a graph still displaying an earlier entry cannot see policies added later.
interface PolicyHistory {
    byEndpoint: Map<string, Map<string, ObservedPolicy>>;
    count: number;
}
const observations = new WeakMap<FlowEntry, PolicyHistory>();

// The graph can merge a Service and a workload with the same namespace/name.
// Keep their histories distinct when a connection switches between them.
function policyNodeKeys(flow: Flow) {
    const { egress, ingress, dstDesc } = mapEndpoints(flow);
    return {
        egress: `egress:${egress}`,
        ingress: dstDesc.kind === 'workload' && dstDesc.viaService ? `service:${ingress}` : `ingress:${ingress}`,
    };
}

function recordPolicies(entry: FlowEntry, existing: FlowEntry | undefined, flow: Flow) {
    const previous = existing && observations.get(existing);
    const { k8s } = flow;
    if (!k8s.ingressNetworkPolicyName && !k8s.egressNetworkPolicyName) {
        if (previous) observations.set(entry, previous);
        return;
    }
    const history: PolicyHistory = previous ? { ...previous } : { byEndpoint: new Map(), count: 0 };
    const keys = policyNodeKeys(flow);
    const verdict = flowVerdict(flow);
    const add = (policy: NodePolicy) => {
        const nodeKey = keys[policy.direction];
        let policies = history.byEndpoint.get(nodeKey);
        if (!policies) {
            policies = new Map();
            history.byEndpoint.set(nodeKey, policies);
        }
        const key = JSON.stringify(policy);
        if (!policies.has(key)) policies.set(key, { order: history.count++, policy });
    };
    if (verdict.ingress.name) add({
        direction: 'ingress', ...verdict.ingress, namespace: k8s.ingressNetworkPolicyNamespace,
        uid: k8s.ingressNetworkPolicyUid, ruleName: k8s.ingressNetworkPolicyRuleName,
    });
    if (verdict.egress.name) add({
        direction: 'egress', ...verdict.egress, namespace: k8s.egressNetworkPolicyNamespace,
        uid: k8s.egressNetworkPolicyUid, ruleName: k8s.egressNetworkPolicyRuleName,
    });
    observations.set(entry, history);
}

// Match each end independently so a peer change does not discard this node's history.
export function entryNodePolicies(entry: FlowEntry): NodePolicy[] {
    const history = observations.get(entry);
    if (!history) return [];
    const keys = policyNodeKeys(entry.flow);
    const matches: ObservedPolicy[] = [];
    for (const key of [keys.ingress, keys.egress]) {
        const policies = history.byEndpoint.get(key);
        if (!policies) continue;
        for (const observation of policies.values()) {
            if (observation.order >= history.count) break;
            matches.push(observation);
        }
    }
    return matches.sort((a, b) => a.order - b.order).map(({ policy }) => policy);
}

function addDeltas(sums: DeltaSums | undefined, flow: Flow): DeltaSums {
    return {
        packets: (sums?.packets ?? 0) + flow.stats.packetDeltaCount,
        octets: (sums?.octets ?? 0) + flow.stats.octetDeltaCount,
        reversePackets: (sums?.reversePackets ?? 0) + flow.reverseStats.packetDeltaCount,
        reverseOctets: (sums?.reverseOctets ?? 0) + flow.reverseStats.octetDeltaCount,
    };
}

// withTotals returns a copy of the record whose totals are the sums, so that every reader of a
// record's totals shows them. The received record is not modified.
function withTotals(flow: Flow, sums: DeltaSums): Flow {
    return {
        ...flow,
        stats: { ...flow.stats, packetTotalCount: sums.packets, octetTotalCount: sums.octets },
        reverseStats: {
            ...flow.reverseStats,
            packetTotalCount: sums.reversePackets,
            octetTotalCount: sums.reverseOctets,
        },
    };
}

// endMs is a record's end time in ms; one that cannot be parsed counts as the oldest.
function endMs(flow: Flow): number {
    const ms = Date.parse(flow.endTs);
    return isNaN(ms) ? -Infinity : ms;
}

// A heap item names an entry by the end time it had when pushed. It is stale once the entry has
// been removed or has a different end time.
interface HeapItem {
    ms: number;
    key: string;
}

// entryBitRate returns the connection's throughput in bits/sec over the sliding window,
// computed as the change in cumulative bytes between the oldest and newest samples in the
// window divided by the elapsed time between them. Returns 0 when there is not yet enough
// history (fewer than two samples) or no traffic in the window.
export function entryBitRate(entry: FlowEntry): number {
    const samples = entry.samples;
    if (samples.length < 2) {
        return 0;
    }
    const oldest = samples[0];
    const newest = samples[samples.length - 1];
    const dtSec = (newest.t - oldest.t) / 1000;
    if (dtSec <= 0) {
        return 0;
    }
    const dBytes = newest.bytes - oldest.bytes;
    if (dBytes <= 0) {
        return 0;
    }
    return (dBytes * 8) / dtSec;
}

// nextSamples appends a new observation to the existing sample history, handling counter
// resets (a new connection reusing the same masked 5-tuple key) and pruning anything older
// than the sliding window relative to the newest sample.
function nextSamples(existing: FlowSample[], flow: Flow): FlowSample[] {
    const endMs = Date.parse(flow.endTs);
    if (isNaN(endMs)) {
        return existing;
    }
    const bytes = flow.stats.octetTotalCount + flow.reverseStats.octetTotalCount;

    let samples = existing;
    const last = samples[samples.length - 1];
    if (last && (bytes < last.bytes || endMs < last.t)) {
        // Cumulative counter went backwards in value or time: treat as a new flow and
        // restart the history.
        samples = [];
    }

    const tail = samples[samples.length - 1];
    if (!tail || endMs > tail.t) {
        samples = [...samples, { t: endMs, bytes }];
    } else {
        // Same endTs as the last sample (duplicate/updated record): replace it.
        samples = [...samples.slice(0, -1), { t: endMs, bytes }];
    }

    const newestT = samples[samples.length - 1].t;
    samples = samples.filter((s) => newestT - s.t <= RATE_WINDOW_MS);
    if (samples.length > MAX_SAMPLES) {
        samples = samples.slice(samples.length - MAX_SAMPLES);
    }
    return samples;
}

/**
 * Bounded in-memory flow store.
 * Deduplicates flows by connection key (5-tuple with source port masked).
 * When the store exceeds maxEntries, a live stream evicts the entry that was used least recently,
 * and a finite query the one with the oldest end time, whatever order the records arrive in.
 *
 * For a source that sends deltas only, an entry's totals are the sums of the delta counters of
 * the key's records the store received: in a finite query, every record within the query, and in
 * a live stream, every record since the stream last connected (see restartSums). As the key masks
 * the source port, the sums cover every connection that shares it. Evicting an entry drops its
 * sums, so a key stored again shows only the records received since. A source that sends totals
 * shows those of the latest record instead, which belong to one connection.
 */
export class FlowStore {
    private entries: Map<string, FlowEntry> = new Map();
    // sums holds the delta sums of each stored key of a source that sends deltas only.
    private sums: Map<string, DeltaSums> = new Map();
    private maxEntries: number;
    private evictionCount = 0;
    // A min-heap on end time, kept only for a finite query, with stale items removed lazily.
    private heap: HeapItem[] = [];

    constructor(maxEntries: number = DEFAULT_MAX_ENTRIES) {
        this.maxEntries = maxEntries;
    }

    // finite marks a snapshot from a finite query, which is not one more sample of a live rate and
    // is handled by upsertFinite: its records arrive in no particular order, and the key drops the
    // source port so several connections share it. counters is how the source reports traffic.
    upsert(flow: Flow, finite = false, counters: FlowCounters = 'totals'): void {
        if (finite) {
            this.upsertFinite(flow, counters);
            return;
        }
        const key = connectionKey(flow);
        const existing = this.entries.get(key);
        const now = Date.now();

        const verdicts = withVerdict(existing?.verdicts ?? [], flow);

        if (existing) {
            this.entries.delete(key);
        }

        // Between restarts the running sums only grow, so the samples taken from them give the same
        // rate as cumulative totals would.
        let shown = flow;
        if (counters === 'deltas') {
            const sums = addDeltas(this.sums.get(key), flow);
            this.sums.set(key, sums);
            shown = withTotals(flow, sums);
        }
        const entry: FlowEntry = {
            key,
            flow: shown,
            firstSeen: existing ? existing.firstSeen : now,
            lastSeen: now,
            samples: nextSamples(existing ? existing.samples : [], shown),
            verdicts,
        };
        recordPolicies(entry, existing, flow);
        this.entries.set(key, entry);

        while (this.entries.size > this.maxEntries) {
            const oldest = this.entries.keys().next();
            if (!oldest.done) {
                this.evict(oldest.value);
            }
        }
    }

    // A finite query's records arrive in no particular order: a source may stream the newest
    // first. The entry shows the record with the latest endTs, and, for a source that sends
    // deltas only, the sums of the deltas of all the key's records as its totals, which do not
    // depend on the order. When the store is full the entry with the oldest endTs is evicted, so
    // that it keeps the newest connections, and a record of a new key older than all of them is
    // dropped.
    private upsertFinite(flow: Flow, counters: FlowCounters): void {
        const key = connectionKey(flow);
        const existing = this.entries.get(key);
        const ms = endMs(flow);

        if (!existing && this.entries.size >= this.maxEntries) {
            const oldest = this.oldest();
            if (oldest && ms < oldest.ms) {
                this.evictionCount++;
                return;
            }
        }

        // An older record still reports how its connection was handled.
        const verdicts = withVerdict(existing?.verdicts ?? [], flow);
        let shown = existing && endMs(existing.flow) > ms ? existing.flow : flow;
        if (counters === 'deltas') {
            const sums = addDeltas(this.sums.get(key), flow);
            this.sums.set(key, sums);
            shown = withTotals(shown, sums);
        }
        const shownMs = endMs(shown);
        const entry: FlowEntry = {
            key,
            flow: shown,
            firstSeen: existing ? existing.firstSeen : Date.now(),
            lastSeen: Date.now(),
            samples: [],
            verdicts,
        };
        recordPolicies(entry, existing, flow);
        this.entries.set(key, entry);
        if (!existing || shownMs !== endMs(existing.flow)) {
            this.push({ ms: shownMs, key });
        }

        while (this.entries.size > this.maxEntries) {
            const oldest = this.oldest();
            if (!oldest) break;
            this.evict(oldest.key);
        }
    }

    private evict(key: string): void {
        this.entries.delete(key);
        this.sums.delete(key);
        this.evictionCount++;
    }

    // restartSums makes the delta sums of a live stream start again from zero. A live stream that
    // connects again may be sent records it already received, which would otherwise be counted
    // twice. The entries of those keys show zero totals until their next records, and their rates
    // start over, so that every row covers the same window. An entry of a source that sends totals
    // is unchanged. It returns whether any entry changed.
    restartSums(): boolean {
        let changed = false;
        for (const key of this.sums.keys()) {
            const entry = this.entries.get(key);
            if (entry) {
                // Setting an existing key keeps its place in the least-recently-used order.
                const reset = { ...entry, flow: withTotals(entry.flow, NO_TRAFFIC), samples: [] };
                const history = observations.get(entry);
                if (history) observations.set(reset, history);
                this.entries.set(key, reset);
                changed = true;
            }
        }
        this.sums.clear();
        return changed;
    }

    // oldest returns the item of the entry with the oldest endTs, without removing the entry.
    private oldest(): HeapItem | undefined {
        for (;;) {
            const top = this.heap[0];
            if (!top) return undefined;
            const entry = this.entries.get(top.key);
            if (entry && endMs(entry.flow) === top.ms) return top;
            this.pop();
        }
    }

    private push(item: HeapItem): void {
        // Updates leave stale items behind. Rebuilding from the entries keeps the heap's size
        // proportional to the store's.
        if (this.heap.length > 4 * this.maxEntries + 64) {
            this.heap = Array.from(this.entries.values(), e => ({ ms: endMs(e.flow), key: e.key }));
            this.heapify();
            return;
        }
        const heap = this.heap;
        heap.push(item);
        let i = heap.length - 1;
        while (i > 0) {
            const parent = (i - 1) >> 1;
            if (heap[parent].ms <= heap[i].ms) break;
            [heap[parent], heap[i]] = [heap[i], heap[parent]];
            i = parent;
        }
    }

    private pop(): void {
        const heap = this.heap;
        const last = heap.pop();
        if (last && heap.length > 0) {
            heap[0] = last;
            this.siftDown(0);
        }
    }

    private heapify(): void {
        for (let i = (this.heap.length >> 1) - 1; i >= 0; i--) this.siftDown(i);
    }

    private siftDown(start: number): void {
        const heap = this.heap;
        let i = start;
        for (;;) {
            const left = 2 * i + 1;
            const right = left + 1;
            let smallest = i;
            if (left < heap.length && heap[left].ms < heap[smallest].ms) smallest = left;
            if (right < heap.length && heap[right].ms < heap[smallest].ms) smallest = right;
            if (smallest === i) return;
            [heap[smallest], heap[i]] = [heap[i], heap[smallest]];
            i = smallest;
        }
    }

    upsertBatch(flows: Flow[], finite = false, counters: FlowCounters = 'totals'): void {
        for (const flow of flows) {
            this.upsert(flow, finite, counters);
        }
    }

    get(key: string): FlowEntry | undefined {
        const entry = this.entries.get(key);
        if (entry) {
            this.entries.delete(key);
            entry.lastSeen = Date.now();
            this.entries.set(key, entry);
        }
        return entry;
    }

    getAll(): FlowEntry[] {
        return Array.from(this.entries.values());
    }

    size(): number {
        return this.entries.size;
    }

    getEvictionCount(): number {
        return this.evictionCount;
    }

    hasEvicted(): boolean {
        return this.evictionCount > 0;
    }

    clear(): void {
        this.entries.clear();
        this.sums.clear();
        this.heap = [];
        this.evictionCount = 0;
    }
}
