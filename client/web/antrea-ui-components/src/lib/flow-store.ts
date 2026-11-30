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

const DEFAULT_MAX_ENTRIES = 10_000;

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

export interface FlowEntry {
    key: string;
    // flow is the latest record for the key: bytes, rate and endpoints come from it.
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
 * Bounded in-memory flow store with LRU eviction.
 * Deduplicates flows by connection key (5-tuple with source port masked).
 * When the store exceeds maxEntries, the oldest entries are evicted.
 */
export class FlowStore {
    private entries: Map<string, FlowEntry> = new Map();
    private maxEntries: number;
    private evictionCount = 0;

    constructor(maxEntries: number = DEFAULT_MAX_ENTRIES) {
        this.maxEntries = maxEntries;
    }

    // finite marks a snapshot from a finite query: it is the latest total, not one more sample of a
    // live rate. service.proto defines no order within a finite query's records, and the key drops
    // the source port so several connections share it, so the record with the latest endTs is kept
    // rather than the last one received.
    upsert(flow: Flow, finite = false): void {
        const key = connectionKey(flow);
        const existing = this.entries.get(key);
        const now = Date.now();

        const verdicts = withVerdict(existing?.verdicts ?? [], flow);
        // An older record still reports how its connection was handled.
        if (finite && existing && Date.parse(existing.flow.endTs) > Date.parse(flow.endTs)) {
            existing.verdicts = verdicts;
            return;
        }

        if (existing) {
            this.entries.delete(key);
        }

        const entry: FlowEntry = {
            key,
            flow,
            firstSeen: existing ? existing.firstSeen : now,
            lastSeen: now,
            samples: finite ? [] : nextSamples(existing ? existing.samples : [], flow),
            verdicts,
        };
        this.entries.set(key, entry);

        while (this.entries.size > this.maxEntries) {
            const oldest = this.entries.keys().next();
            if (!oldest.done) {
                this.entries.delete(oldest.value);
                this.evictionCount++;
            }
        }
    }

    upsertBatch(flows: Flow[], finite = false): void {
        for (const flow of flows) {
            this.upsert(flow, finite);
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
        this.evictionCount = 0;
    }
}
