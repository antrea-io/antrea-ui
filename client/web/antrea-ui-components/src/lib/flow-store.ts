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
import { FlowIdentities } from './flow-identities.js';
import type { FlowCounters, RateSettings } from './flow-stream.js';

const DEFAULT_MAX_ENTRIES = 10_000;

const NO_TRAFFIC = { packets: 0, octets: 0, reversePackets: 0, reverseOctets: 0 };

// Totals use the interval between record end times, so receiving a backfill
// quickly does not shorten the measured interval. This window spans two
// typical Flow Aggregator export intervals (~60s each). It is also the default
// for deltas, where replayed late records can inflate the newest sample.
const RATE_WINDOW_MS = 120_000;

// MAX_SAMPLES caps the per-connection sample history to bound memory.
const MAX_SAMPLES = 32;

// A point in the rate history, in milliseconds. In delta mode the cumulative
// byte count includes only records with a valid endTs.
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
    // with the latest endTs in a finite query. Endpoints and policy fields come from it. In delta mode
    // the store replaces packet and octet totals with sums of the key's delta counters, even
    // when the source also reports totals.
    flow: Flow;
    // Plugins may retain entries across updates. Only expose counts for this snapshot.
    identities?: Readonly<Pick<FlowIdentities, 'connections' | 'denied' | 'estimated'>>;
    // Earliest sample safe to display as part of the current connection's totals rate.
    totalsRateStart?: number;
    rateWindowMs?: number;
    expiresAt?: number;
    firstSeen: number;
    lastSeen: number;
    // Totals retain observations within RATE_WINDOW_MS. Delta samples use rateWindowMs
    // and may include synthetic baselines and a predecessor for boundary interpolation.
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

function addDeltas(previous: Flow | undefined, flow: Flow): DeltaSums {
    return {
        packets: (previous?.stats.packetTotalCount ?? 0) + flow.stats.packetDeltaCount,
        octets: (previous?.stats.octetTotalCount ?? 0) + flow.stats.octetDeltaCount,
        reversePackets: (previous?.reverseStats.packetTotalCount ?? 0) + flow.reverseStats.packetDeltaCount,
        reverseOctets: (previous?.reverseStats.octetTotalCount ?? 0) + flow.reverseStats.octetDeltaCount,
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

// Delta records contribute even if their connection only exported once. Anchor gaps
// with a flat point so that a quiet period is not charged for the next burst.
function deltaSamples(previous: FlowSample[], flow: Flow, interval: number, window: number): FlowSample[] {
    const end = Date.parse(flow.endTs);
    if (!Number.isFinite(end)) return previous;
    const last = previous[previous.length - 1];
    // Late records add their deltas to the newest sample, even outside the window.
    const t = Math.max(last?.t ?? end, end);
    const bucket = (time: number) => Math.floor(time / (window / 12));
    // Displayed totals include untimestamped deltas. Accumulate only timed
    // deltas here so the next sample cannot spread those bytes across a gap.
    const baseline = last?.bytes ?? 0;
    const bytes = baseline + flow.stats.octetDeltaCount + flow.reverseStats.octetDeltaCount;
    let samples: FlowSample[];
    if (!last || last.t < t - interval) {
        samples = previous.concat({ t: t - interval, bytes: baseline }, { t, bytes });
    } else if (last.t === t) {
        samples = previous.slice();
        samples[samples.length - 1] = { t, bytes };
    } else {
        samples = previous.concat({ t, bytes });
    }
    // Keep a predecessor for interpolation, even under heavy churn.
    while (samples.length > 1 && samples[1].t <= t - window) samples.shift();
    // Keep distinct timestamps while space permits. Under pressure, preserve
    // both endpoints and one point per occupied bucket. Drop the point whose
    // removal changes the interpolated byte count least, so sharp bursts take
    // priority over stretches of steady traffic or silence.
    while (samples.length > 16) {
        let remove = 1;
        let leastError = Infinity;
        for (let i = 1; i < samples.length - 1; i++) {
            const left = samples[i - 1], point = samples[i], right = samples[i + 1];
            if (bucket(left.t) !== bucket(point.t) && bucket(point.t) !== bucket(right.t)) continue;
            const error = Math.abs(point.bytes - interpolatedBytes(left, right, point.t));
            if (error < leastError) {
                leastError = error;
                remove = i;
                if (error === 0) break;
            }
        }
        samples.splice(remove, 1);
    }
    return samples;
}

function interpolatedBytes(left: FlowSample, right: FlowSample, t: number): number {
    return left.bytes + (right.bytes - left.bytes) * (t - left.t) / (right.t - left.t);
}

function deltaRate(samples: FlowSample[], window: number): number {
    const newest = samples[samples.length - 1];
    const start = newest.t - window;
    const [left, right] = samples;
    const baseline = left.t >= start ? left.bytes : interpolatedBytes(left, right, start);
    return (newest.bytes - baseline) * 8000 / window;
}

export function entryBitRate(entry: FlowEntry, now = Date.now()): number {
    const samples = entry.samples;
    if (samples.length < 2) return 0;
    if (entry.rateWindowMs) {
        return now >= entry.expiresAt! ? 0 : deltaRate(samples, entry.rateWindowMs);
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
 * In delta mode, an entry's totals are the sums of the delta counters of
 * the key's records the store received: in a finite query, every record within the query, and in
 * a live stream, every record since the stream last connected (see restartSums). As the key masks
 * the source port, the sums cover every connection that shares it. Evicting an entry drops its
 * sums, so a key stored again shows only the records received since. In totals mode, the entry
 * shows the latest record's totals, which belong to one connection.
 */
export class FlowStore {
    private entries: Map<string, FlowEntry> = new Map();
    private identities = new Map<string, FlowIdentities>();
    private liveCounters?: FlowCounters;
    private maxEntries: number;
    private evictionCount = 0;
    // A min-heap on end time, kept only for a finite query, with stale items removed lazily.
    private heap: HeapItem[] = [];

    constructor(maxEntries: number = DEFAULT_MAX_ENTRIES) {
        this.maxEntries = maxEntries;
    }

    private countIdentities(key: string, flow: Flow) {
        let counter = this.identities.get(key);
        if (!counter) {
            counter = new FlowIdentities();
            this.identities.set(key, counter);
        }
        counter.add(flow);
        const { connections, denied, estimated } = counter;
        return { connections, denied, estimated };
    }

    // finite marks a snapshot from a finite query, which is not one more sample of a live rate and
    // is handled by upsertFinite: its records arrive in no particular order, and the key drops the
    // source port so several connections share it. counters is how the source reports traffic.
    upsert(flow: Flow, finite = false, counters: FlowCounters = 'totals', settings: RateSettings = {},
        receivedAt = Date.now()): void {
        if (finite) {
            this.upsertFinite(flow, counters);
            return;
        }
        // The first batch after reconnect tells us whether the backend changed
        // counter modes. Reset traffic even for keys outside the replay batch.
        if (this.liveCounters !== counters) {
            if (this.liveCounters !== undefined) this.restartSums(true);
            this.liveCounters = counters;
        }
        const key = connectionKey(flow);
        const existing = this.entries.get(key);

        const identities = this.countIdentities(key, flow);
        const verdicts = withVerdict(existing?.verdicts ?? [], flow);

        if (existing) {
            this.entries.delete(key);
        }

        let shown = flow;
        if (counters === 'deltas') {
            const sums = addDeltas(existing?.flow, flow);
            shown = withTotals(flow, sums);
        }
        const window = counters === 'deltas' ? settings.rateWindowMs ?? RATE_WINDOW_MS : undefined;
        const previous = existing?.samples ?? [];
        const samples = window ? deltaSamples(previous, shown, settings.exportIntervalMs ?? 60_000, window)
            : nextSamples(previous, shown);
        // Totals history survives reconnects even when identity counts reset. Keep
        // the legacy samples and calculation, but mark where the last connection
        // started so displays can wait for older counters to leave the window.
        let totalsRateStart: number | undefined;
        if (!window && existing && samples.length) {
            const sameConnection = existing.flow.transport.sourcePort === flow.transport.sourcePort
                && existing.flow.startTs === flow.startTs;
            if (samples === previous) {
                // No valid timestamp. A different connection has no safe sample yet.
                totalsRateStart = sameConnection ? existing.totalsRateStart : Infinity;
            } else if (samples.length > 1) {
                totalsRateStart = sameConnection && existing.totalsRateStart !== Infinity
                    ? existing.totalsRateStart : samples[samples.length - 1].t;
            }
        }
        // An untimestamped delta updates totals but cannot refresh a stale rate.
        const keepRate = window !== undefined && samples === previous;
        const entry: FlowEntry = {
            key,
            flow: shown,
            firstSeen: existing ? existing.firstSeen : receivedAt,
            lastSeen: receivedAt,
            rateWindowMs: keepRate ? existing?.rateWindowMs ?? window : window,
            expiresAt: keepRate ? existing?.expiresAt : window && receivedAt + window,
            samples, totalsRateStart,
            identities, verdicts,
        };
        this.entries.set(key, entry);

        while (this.entries.size > this.maxEntries) {
            const oldest = this.entries.keys().next();
            if (!oldest.done) {
                this.evict(oldest.value);
            }
        }
    }

    // A finite query's records arrive in no particular order: a source may stream the newest
    // first. The entry shows the record with the latest endTs, and in delta mode sums
    // the deltas of all the key's records regardless of order.
    // When the store is full the entry with the oldest endTs is evicted, so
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
        const identities = this.countIdentities(key, flow);
        const verdicts = withVerdict(existing?.verdicts ?? [], flow);
        let shown = existing && endMs(existing.flow) > ms ? existing.flow : flow;
        if (counters === 'deltas') {
            const sums = addDeltas(existing?.flow, flow);
            shown = withTotals(shown, sums);
        }
        const shownMs = endMs(shown);
        this.entries.set(key, {
            key,
            flow: shown,
            firstSeen: existing ? existing.firstSeen : Date.now(),
            lastSeen: Date.now(),
            samples: [],
            identities, verdicts,
        });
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
        this.identities.delete(key);
        this.evictionCount++;
    }

    // Reconnect replays buffered records. Reset identities for every source, but
    // preserve policy history, LRU order and the latest totals of totals sources.
    // On a counter mode change, totals no longer describe the new stream either.
    restartSums(resetTotals = false): boolean {
        this.identities.clear();
        for (const [key, entry] of this.entries) {
            const reset = { ...entry, identities: undefined };
            if (resetTotals || entry.rateWindowMs !== undefined) {
                reset.flow = withTotals(entry.flow, NO_TRAFFIC);
                reset.samples = [];
                reset.totalsRateStart = undefined;
                reset.expiresAt = undefined;
            }
            this.entries.set(key, reset);
        }
        return this.entries.size > 0;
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

    upsertBatch(flows: Flow[], finite = false, counters: FlowCounters = 'totals', settings: RateSettings = {},
        receivedAt?: number[]): void {
        for (const [i, flow] of flows.entries()) {
            this.upsert(flow, finite, counters, settings, receivedAt?.[i]);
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
        this.liveCounters = undefined;
        this.identities.clear();
        this.heap = [];
        this.evictionCount = 0;
    }
}
