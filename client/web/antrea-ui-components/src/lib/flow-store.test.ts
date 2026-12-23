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

import { describe, expect, test, vi } from 'vitest';
import { FlowStore, entryBitRate } from './flow-store';
import {
    Flow,
    FlowType,
    FlowEndReason,
    IPVersion,
    NetworkPolicyType,
    NetworkPolicyRuleAction,
    connectionKey,
} from './flow-types';

function makeFlow(dstIP: string, dstPort: number, proto: number = 6): Flow {
    return {
        id: `flow-${dstIP}-${dstPort}`,
        startTs: '2026-03-25T00:00:00Z',
        endTs: '2026-03-25T00:01:00Z',
        endReason: FlowEndReason.Unspecified,
        ip: {
            version: IPVersion.IPv4,
            source: '10.0.0.1',
            destination: dstIP,
        },
        transport: {
            protocolNumber: proto,
            sourcePort: 12345,
            destinationPort: dstPort,
        },
        k8s: {
            flowType: FlowType.InterNode,
            sourcePodNamespace: 'default',
            sourcePodName: 'pod-a',
            sourcePodUid: '',
            sourceNodeName: 'node-1',
            sourceNodeUid: '',
            destinationPodNamespace: 'default',
            destinationPodName: 'pod-b',
            destinationPodUid: '',
            destinationNodeName: 'node-2',
            destinationNodeUid: '',
            destinationClusterIp: '',
            destinationServicePort: 0,
            destinationServicePortName: '',
            destinationServiceUid: '',
            ingressNetworkPolicyType: NetworkPolicyType.Unspecified,
            ingressNetworkPolicyNamespace: '',
            ingressNetworkPolicyName: '',
            ingressNetworkPolicyUid: '',
            ingressNetworkPolicyRuleName: '',
            ingressNetworkPolicyRuleAction: NetworkPolicyRuleAction.NoAction,
            egressNetworkPolicyType: NetworkPolicyType.Unspecified,
            egressNetworkPolicyNamespace: '',
            egressNetworkPolicyName: '',
            egressNetworkPolicyUid: '',
            egressNetworkPolicyRuleName: '',
            egressNetworkPolicyRuleAction: NetworkPolicyRuleAction.NoAction,
            egressName: '',
            egressIp: '',
            egressNodeName: '',
            egressNodeUid: '',
            egressUid: '',
        },
        stats: { packetTotalCount: 0, packetDeltaCount: 0, octetTotalCount: 0, octetDeltaCount: 0 },
        reverseStats: { packetTotalCount: 0, packetDeltaCount: 0, octetTotalCount: 0, octetDeltaCount: 0 },
    };
}

// withPolicies gives flow an ingress and an egress policy, both with action.
function withPolicies(flow: Flow, action: NetworkPolicyRuleAction): Flow {
    Object.assign(flow.k8s, {
        ingressNetworkPolicyType: NetworkPolicyType.K8s, ingressNetworkPolicyName: 'in', ingressNetworkPolicyRuleAction: action,
        egressNetworkPolicyType: NetworkPolicyType.ANP, egressNetworkPolicyName: 'out', egressNetworkPolicyRuleAction: action,
    });
    return flow;
}

function verdict(action: NetworkPolicyRuleAction) {
    return {
        ingress: { name: 'in', type: NetworkPolicyType.K8s, action },
        egress: { name: 'out', type: NetworkPolicyType.ANP, action },
    };
}

describe('FlowStore', () => {
    test('upsert inserts a new entry', () => {
        const store = new FlowStore();
        store.upsert(makeFlow('10.0.0.2', 80));
        expect(store.size()).toBe(1);
    });

    test('a finite query keeps the record with the latest endTs whatever the arrival order', () => {
        const store = new FlowStore();
        const newer = makeFlow('10.0.0.2', 80);
        newer.id = 'newer';
        newer.endTs = '2026-03-25T00:05:00Z';
        const older = makeFlow('10.0.0.2', 80);
        older.id = 'older';
        older.transport.sourcePort = 54321;

        store.upsertBatch([newer, older], true);

        expect(store.getAll().map(e => e.flow.id)).toEqual(['newer']);
    });

    test('a finite query still replaces a record with an equal or newer endTs', () => {
        const store = new FlowStore();
        const first = makeFlow('10.0.0.2', 80);
        const second = makeFlow('10.0.0.2', 80);
        second.id = 'second';

        store.upsertBatch([first, second], true);

        expect(store.getAll().map(e => e.flow.id)).toEqual(['second']);
    });

    test('a live stream replaces a record even when its endTs is older', () => {
        const store = new FlowStore();
        const newer = makeFlow('10.0.0.2', 80);
        newer.endTs = '2026-03-25T00:05:00Z';
        const older = makeFlow('10.0.0.2', 80);
        older.id = 'older';

        store.upsertBatch([newer, older]);

        expect(store.getAll().map(e => e.flow.id)).toEqual(['older']);
    });

    test.each([false, true])('an entry keeps each distinct verdict once while the latest record supplies the flow (finite=%s)', finite => {
        const store = new FlowStore();
        const allowed = withPolicies(makeFlow('10.0.0.2', 80), NetworkPolicyRuleAction.Allow);
        const dropped = withPolicies(makeFlow('10.0.0.2', 80), NetworkPolicyRuleAction.Drop);
        dropped.transport.sourcePort = 54321;
        const latest = { ...allowed, id: 'latest', transport: { ...allowed.transport, sourcePort: 60000 } };

        store.upsertBatch([allowed, dropped, latest], finite);

        const [entry] = store.getAll();
        expect(store.size()).toBe(1);
        expect(entry.flow).toEqual(latest);
        expect(entry.verdicts).toEqual([verdict(NetworkPolicyRuleAction.Allow), verdict(NetworkPolicyRuleAction.Drop)]);
    });

    test('a finite query keeps the verdict of a record older than the entry', () => {
        const store = new FlowStore();
        const newer = withPolicies(makeFlow('10.0.0.2', 80), NetworkPolicyRuleAction.Allow);
        newer.endTs = '2026-03-25T00:05:00Z';
        const older = withPolicies(makeFlow('10.0.0.2', 80), NetworkPolicyRuleAction.Reject);

        store.upsertBatch([newer, older], true);

        const [entry] = store.getAll();
        expect(entry.flow).toEqual(newer);
        expect(entry.verdicts).toEqual([verdict(NetworkPolicyRuleAction.Allow), verdict(NetworkPolicyRuleAction.Reject)]);
    });

    test.each([
        ['ingress name', (f: Flow) => { f.k8s.ingressNetworkPolicyName = 'other'; }],
        ['ingress type', (f: Flow) => { f.k8s.ingressNetworkPolicyType = NetworkPolicyType.ACNP; }],
        ['ingress action', (f: Flow) => { f.k8s.ingressNetworkPolicyRuleAction = NetworkPolicyRuleAction.Drop; }],
        ['egress name', (f: Flow) => { f.k8s.egressNetworkPolicyName = 'other'; }],
        ['egress type', (f: Flow) => { f.k8s.egressNetworkPolicyType = NetworkPolicyType.ACNP; }],
        ['egress action', (f: Flow) => { f.k8s.egressNetworkPolicyRuleAction = NetworkPolicyRuleAction.Drop; }],
    ])('records that differ only in %s carry distinct verdicts', (_, change) => {
        const store = new FlowStore();
        const first = withPolicies(makeFlow('10.0.0.2', 80), NetworkPolicyRuleAction.Allow);
        const second = structuredClone(first);
        change(second);

        store.upsertBatch([first, second]);

        expect(store.getAll()[0].verdicts).toHaveLength(2);
    });

    test('upsert with same connection key deduplicates', () => {
        const store = new FlowStore();
        const flow1 = makeFlow('10.0.0.2', 80);
        const flow2 = makeFlow('10.0.0.2', 80);
        flow2.id = 'updated-flow';
        flow2.transport.sourcePort = 54321;

        store.upsert(flow1);
        store.upsert(flow2);

        expect(store.size()).toBe(1);
        const entries = store.getAll();
        expect(entries[0].flow.id).toBe('updated-flow');
    });

    test('upsert with different key grows the store', () => {
        const store = new FlowStore();
        store.upsert(makeFlow('10.0.0.2', 80));
        store.upsert(makeFlow('10.0.0.3', 443));
        expect(store.size()).toBe(2);
    });

    test('upsertBatch inserts multiple entries', () => {
        const store = new FlowStore();
        store.upsertBatch([
            makeFlow('10.0.0.2', 80),
            makeFlow('10.0.0.3', 443),
            makeFlow('10.0.0.4', 8080),
        ]);
        expect(store.size()).toBe(3);
    });

    test('LRU eviction when exceeding maxEntries', () => {
        const store = new FlowStore(3);
        const flowA = makeFlow('10.0.0.2', 80);
        const flowB = makeFlow('10.0.0.3', 443);
        const flowC = makeFlow('10.0.0.4', 8080);
        const flowD = makeFlow('10.0.0.5', 9090);

        store.upsert(flowA);
        store.upsert(flowB);
        store.upsert(flowC);
        expect(store.size()).toBe(3);
        expect(store.hasEvicted()).toBe(false);

        store.upsert(flowD);
        expect(store.size()).toBe(3);
        expect(store.hasEvicted()).toBe(true);
        expect(store.getEvictionCount()).toBe(1);

        const keys = store.getAll().map(e => e.key);
        expect(keys).not.toContain(connectionKey(flowA));
        expect(keys).toContain(connectionKey(flowD));
    });

    test('get promotes entry for LRU', () => {
        const store = new FlowStore(3);
        const flowA = makeFlow('10.0.0.2', 80);
        const flowB = makeFlow('10.0.0.3', 443);
        const flowC = makeFlow('10.0.0.4', 8080);
        const flowD = makeFlow('10.0.0.5', 9090);

        store.upsert(flowA);
        store.upsert(flowB);
        store.upsert(flowC);

        const keyA = connectionKey(flowA);
        store.get(keyA);

        store.upsert(flowD);

        const keys = store.getAll().map(e => e.key);
        const keyB = connectionKey(flowB);
        expect(keys).not.toContain(keyB);
        expect(keys).toContain(keyA);
    });

    test('clear resets the store', () => {
        const store = new FlowStore(3);
        store.upsert(makeFlow('10.0.0.2', 80));
        store.upsert(makeFlow('10.0.0.3', 443));

        store.upsert(makeFlow('10.0.0.4', 8080));
        store.upsert(makeFlow('10.0.0.5', 9090));
        expect(store.hasEvicted()).toBe(true);

        store.clear();
        expect(store.size()).toBe(0);
        expect(store.getEvictionCount()).toBe(0);
        expect(store.hasEvicted()).toBe(false);
        expect(store.getAll()).toEqual([]);
    });

    test('getAll returns all entries', () => {
        const store = new FlowStore();
        store.upsert(makeFlow('10.0.0.2', 80));
        store.upsert(makeFlow('10.0.0.3', 443));

        const entries = store.getAll();
        expect(entries).toHaveLength(2);
        expect(entries[0].key).toBeDefined();
        expect(entries[0].flow).toBeDefined();
        expect(entries[0].lastSeen).toBeGreaterThan(0);
    });

    test('get returns undefined for missing key', () => {
        const store = new FlowStore();
        expect(store.get('nonexistent')).toBeUndefined();
    });
});


describe('FlowStore traffic accounting', () => {
    // A record of the connection to dstPort, ended `minute` minutes into the window, that moved
    // `octets` bytes forward and `reverse` back since the previous record.
    function delta(dstPort: number, minute: number, octets: number, reverse = 0): Flow {
        const flow = makeFlow('10.0.0.2', dstPort);
        flow.id = `flow-${dstPort}-${minute}`;
        flow.endTs = new Date(Date.UTC(2026, 2, 25, 0, minute)).toISOString();
        flow.stats.octetDeltaCount = octets;
        flow.stats.packetDeltaCount = 1;
        flow.reverseStats.octetDeltaCount = reverse;
        flow.reverseStats.packetDeltaCount = reverse > 0 ? 1 : 0;
        return flow;
    }

    test('a single export contributes a rate for two export intervals, regardless of LRU reads', () => {
        const store = new FlowStore();
        store.upsert(delta(80, 5, 1200), false, { exportIntervalMs: 300_000 });
        const [entry] = store.getAll();
        const deadline = entry.lastSeen + 600_000;
        expect(entryBitRate(entry, deadline - 1)).toBe(16);
        store.get(entry.key);
        expect(entryBitRate(entry, deadline)).toBe(0);
        expect(entry.identities?.connections).toBe(1);
    });

    test('spreads the first export after a gap over the export interval', () => {
        const store = new FlowStore();
        store.upsertBatch([delta(80, 5, 1200), delta(80, 12, 1200)], false, { exportIntervalMs: 300_000 });
        // The 10-minute window starts at 2:00, so it includes 3/5 of the first export.
        expect(entryBitRate(store.getAll()[0])).toBeCloseTo((720 + 1200) * 8 / 600);
    });

    test('interpolates at the boundary and merges late exports without moving time back', () => {
        const store = new FlowStore();
        // At 2:30 the default two-minute window starts halfway through the first export.
        const second = delta(80, 2, 60);
        second.endTs = new Date(Date.parse(second.endTs) + 30_000).toISOString();
        store.upsertBatch([delta(80, 1, 120), second, delta(80, 1, 30)]);
        expect(entryBitRate(store.getAll()[0])).toBe(150 * 8 / 120);
        store.upsert(delta(80, 8, 45));
        expect(entryBitRate(store.getAll()[0])).toBe(3);
    });

    test('a zero report in the same bucket does not extend a burst', () => {
        const store = new FlowStore();
        const zero = delta(80, 0, 0);
        zero.endTs = new Date(Date.parse(zero.endTs) + 9000).toISOString();
        store.upsertBatch([delta(80, 0, 120), zero, delta(80, 2, 0)]);
        expect(entryBitRate(store.getAll()[0])).toBe(0);
    });

    test('a burst in the same bucket as a zero report starts after that report', () => {
        const store = new FlowStore();
        const burst = delta(80, 0, 1500);
        burst.endTs = new Date(Date.parse(burst.endTs) + 1000).toISOString();
        store.upsertBatch([delta(80, 0, 0), burst, delta(80, 2, 0)]);
        expect(entryBitRate(store.getAll()[0])).toBe(100);
    });

    test.each([false, true])('preserves a burst followed by a smaller delta in one bucket (dense=%s)', dense => {
        const store = new FlowStore();
        const report = (second: number, bytes: number) => {
            const flow = delta(80, 0, bytes);
            flow.endTs = new Date(Date.parse(flow.endTs) + second * 1000).toISOString();
            store.upsert(flow);
        };
        report(0, 0);
        report(1, 1500);
        report(2, 1);
        if (dense) {
            for (let second = 3; second <= 120; second++) report(second, 0);
        }
        report(121, 0);
        const [entry] = store.getAll();
        expect(entry.samples.length).toBeLessThanOrEqual(16);
        expect(entryBitRate(entry)).toBeCloseTo(8 / 120);
    });

    test('the first timestamped report excludes earlier untimestamped bytes from throughput', () => {
        const store = new FlowStore();
        store.upsert({ ...delta(80, 0, 120, 30), endTs: '' }, false, {}, 0);
        store.upsert(delta(80, 10, 0), false, {}, 600_000);
        const [entry] = store.getAll();
        expect(entry.flow.stats.octetTotalCount).toBe(120);
        expect(entry.flow.reverseStats.octetTotalCount).toBe(30);
        expect(entryBitRate(entry, 600_000)).toBe(0);
        store.upsert(delta(80, 11, 45), false, {}, 660_000);
        expect(entryBitRate(store.getAll()[0], 660_000)).toBe(3);
    });

    test.each([[2, 4], [10, 0]])('untimestamped bytes stay out of the next rate at minute %i', (minute, expected) => {
        const store = new FlowStore();
        store.upsertBatch([
            delta(80, 1, 60), { ...delta(80, 1, 120, 30), endTs: '' }, delta(80, minute, 0),
        ]);
        const [entry] = store.getAll();
        expect(entry.flow.stats.octetTotalCount).toBe(180);
        expect(entry.flow.reverseStats.octetTotalCount).toBe(30);
        expect(entryBitRate(entry)).toBe(expected);
    });

    test('an untimestamped delta cannot revive an expired rate', () => {
        const store = new FlowStore();
        const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
        try {
            store.upsert(delta(80, 0, 120));
            clock.mockReturnValue(120_001);
            store.upsert({ ...delta(80, 1, 0), endTs: '' });
            const [entry] = store.getAll();
            expect(entry.lastSeen).toBe(120_001);
            expect(entryBitRate(entry)).toBe(0);
        } finally {
            clock.mockRestore();
        }
    });

    test('a gap followed by dense samples does not stretch a burst past the window boundary', () => {
        const store = new FlowStore();
        store.upsert(delta(80, 0, 0));
        const burst = delta(80, 0, 120);
        burst.endTs = new Date(Date.parse(burst.endTs) + 1000).toISOString();
        store.upsert(burst);
        for (let second = 62; second <= 121; second++) {
            const flow = delta(80, 0, 0);
            flow.endTs = new Date(Date.parse(flow.endTs) + second * 1000).toISOString();
            store.upsert(flow);
            const [entry] = store.getAll();
            expect(entry.samples.length).toBeLessThanOrEqual(16);
            expect(entryBitRate(entry)).toBe(second < 121 ? 8 : 0);
        }
    });

    test.each([false, true])('retained entries keep their original identity counts (finite=%s)', finite => {
        const store = new FlowStore();
        store.upsert(delta(80, 1, 10), finite);
        const [first] = store.getAll();
        const next = delta(80, 2, 10);
        next.transport.sourcePort++;
        store.upsert(withPolicies(next, NetworkPolicyRuleAction.Drop), finite);
        expect(first.identities).toEqual({ connections: 1, denied: 0, unprotected: 1, estimated: false });
        expect(store.getAll()[0].identities).toEqual({ connections: 2, denied: 1, unprotected: 1, estimated: false });
    });

    test('bounds dense samples and still accounts for records without an end time', () => {
        const store = new FlowStore();
        for (let i = 0; i < 100; i++) {
            store.upsert(delta(80, i, 60), false, { exportIntervalMs: 1_800_000 });
        }
        const [before] = store.getAll();
        expect(before.samples.length).toBeLessThanOrEqual(16);
        store.upsert({ ...delta(80, 1, 100), endTs: '' });
        expect(store.getAll()[0].samples).toEqual(before.samples);
        expect(store.getAll()[0].rateWindowMs).toBe(before.rateWindowMs);
        expect(store.getAll()[0].flow.stats.octetTotalCount).toBe(6100);
    });

    test.each([false, true])('deduplicates identities across verdicts and reused ports (finite=%s)', finite => {
        const store = new FlowStore();
        const first = delta(80, 1, 10);
        const second = { ...delta(80, 2, 10), startTs: first.endTs };
        store.upsertBatch([second, withPolicies(delta(80, 1, 10), NetworkPolicyRuleAction.Drop), first], finite);
        expect(store.getAll()[0].identities).toMatchObject({ connections: 2, denied: 1, estimated: false });
    });

    test('a previously allowed identity can become denied after overflow', () => {
        const store = new FlowStore();
        const flows = Array.from({ length: 17 }, (_, index) => {
            const flow = delta(80, 1, 10);
            flow.transport.sourcePort = index + 1;
            return flow;
        });
        store.upsertBatch(flows);
        const before = store.getAll()[0].identities!;
        expect(before).toMatchObject({ estimated: true, denied: 0 });
        const denied = withPolicies(flows[0], NetworkPolicyRuleAction.Drop);
        store.upsertBatch([denied, denied]);
        expect(store.getAll()[0].identities).toEqual({ ...before, denied: 1 });
    });

    test('unprotected identities survive overflow and repeated reports until reconnect', () => {
        const store = new FlowStore();
        const flows = Array.from({ length: 17 }, (_, i) => {
            const flow = delta(80, 1, 10);
            flow.transport.sourcePort = i + 1;
            return flow;
        });
        store.upsertBatch(flows.map(flow => withPolicies(structuredClone(flow), NetworkPolicyRuleAction.Allow)));
        expect(store.getAll()[0].identities).toMatchObject({ estimated: true, unprotected: 0 });
        store.upsertBatch([flows[0], flows[0]]);
        expect(store.getAll()[0].identities?.unprotected).toBe(1);
        store.restartSums();
        expect(store.getAll()[0].identities).toBeUndefined();
        store.upsertBatch(flows);
        const counts = store.getAll()[0].identities!;
        expect(counts.unprotected).toBe(counts.connections);
    });

    test('overflow estimates stay monotonic and never cap traffic', () => {
        const store = new FlowStore();
        let count = 0;
        let denied = 0;
        for (let i = 1; i <= 1000; i++) {
            const flow = delta(80, 1, 10, 5);
            flow.transport.sourcePort = i;
            store.upsert(i % 3 ? flow : withPolicies(flow, NetworkPolicyRuleAction.Reject));
            const ids = store.getAll()[0].identities!;
            expect(ids.estimated).toBe(i > 16);
            expect(ids.connections).toBeGreaterThanOrEqual(count);
            expect(ids.denied).toBeGreaterThanOrEqual(denied);
            expect(ids.denied).toBeLessThanOrEqual(ids.connections);
            count = ids.connections;
            denied = ids.denied;
        }
        expect(count).toBeGreaterThan(650);
        expect(count).toBeLessThan(1350);
        expect(denied).toBeGreaterThan(220);
        const [entry] = store.getAll();
        expect(entry.flow.stats.packetTotalCount).toBe(1000);
        expect(entry.flow.reverseStats.octetTotalCount).toBe(5000);
        expect(entryBitRate(entry)).toBe(1000);
        store.restartSums();
        expect(store.getAll()[0].identities).toBeUndefined();
        expect(store.getAll()[0].verdicts).toEqual(entry.verdicts);
    });

    test('a finite query sums the deltas of every record of a connection, newest first', () => {
        const store = new FlowStore();
        const records = [delta(80, 3, 300, 30), delta(80, 2, 200, 20), delta(80, 1, 100, 10)];

        store.upsertBatch(records, true);

        const [entry] = store.getAll();
        expect(store.size()).toBe(1);
        expect(entry.flow.id).toBe('flow-80-3');
        expect(entry.samples).toEqual([]);
        expect(entry.flow.stats).toMatchObject({ octetTotalCount: 600, packetTotalCount: 3, octetDeltaCount: 300 });
        expect(entry.flow.reverseStats).toMatchObject({ octetTotalCount: 60, packetTotalCount: 3 });
        // The received records are not modified.
        expect(records[0].stats.octetTotalCount).toBe(0);
    });

    test('a finite query sums the same whatever the arrival order', () => {
        const forward = new FlowStore();
        const backward = new FlowStore();
        const records = [delta(80, 1, 100), delta(80, 2, 200), delta(80, 3, 300)];

        forward.upsertBatch(records, true);
        backward.upsertBatch([...records].reverse(), true);

        for (const store of [forward, backward]) {
            expect(store.getAll()[0].flow.id).toBe('flow-80-3');
            expect(store.getAll()[0].flow.stats.octetTotalCount).toBe(600);
        }
    });

    test.each([false, true])('ignores cumulative counters supplied alongside deltas (finite=%s)', finite => {
        const store = new FlowStore();
        const older = delta(80, 1, 100);
        older.stats.octetTotalCount = 150;
        const newer = delta(80, 2, 200);
        newer.stats.octetTotalCount = 350;

        store.upsertBatch([newer, older], finite);

        const [entry] = store.getAll();
        expect(entry.flow.stats.octetTotalCount).toBe(300);
        expect(entry.flow.id).toBe(finite ? newer.id : older.id);
    });

    test('a live stream shows running sums, whose rate is that of the deltas', () => {
        const store = new FlowStore();

        store.upsertBatch([delta(80, 1, 100, 10), delta(80, 2, 200, 20)]);

        const [entry] = store.getAll();
        expect(entry.flow.stats.octetTotalCount).toBe(300);
        expect(entry.flow.reverseStats.octetTotalCount).toBe(30);
        // Both reports contribute to the trailing two minutes.
        expect(entryBitRate(entry)).toBeCloseTo(330 * 8 / 120);
    });

    test('after restartSums a live stream shows zero totals and no rate, then sums again', () => {
        const store = new FlowStore();
        store.upsertBatch([delta(80, 1, 100), delta(80, 2, 200), delta(81, 1, 40)]);
        const shown = () => store.getAll().map(e => [e.flow.transport.destinationPort, e.flow.stats.octetTotalCount, entryBitRate(e)]);

        expect(store.restartSums()).toBe(true);
        expect(shown()).toEqual([[80, 0, 0], [81, 0, 0]]);

        store.upsertBatch([delta(80, 3, 50)]);
        expect(shown()).toEqual([[81, 0, 0], [80, 50, 50 * 8 / 120]]);
    });

    test('a partial replay starts fresh counts, traffic and rate samples', () => {
        const store = new FlowStore();
        store.upsertBatch([delta(80, 1, 100, 100), delta(81, 1, 100)]);
        store.restartSums();
        store.upsert(delta(80, 2, 100, 20));
        const [unreplayed, entry] = store.getAll();
        expect(unreplayed.flow.stats.octetTotalCount).toBe(0);
        expect(unreplayed.samples).toEqual([]);
        expect(unreplayed.identities).toBeUndefined();
        expect(unreplayed.expiresAt).toBeUndefined();
        expect(entry.flow.stats).toMatchObject({ packetTotalCount: 1, octetTotalCount: 100 });
        expect(entry.flow.reverseStats).toMatchObject({ packetTotalCount: 1, octetTotalCount: 20 });
        expect(entry.samples.map(s => s.bytes)).toEqual([0, 120]);
        expect(entryBitRate(entry)).toBe(8);
    });

    test.each([
        ['newest first', [5, 4, 3, 2, 1]],
        ['oldest first', [1, 2, 3, 4, 5]],
        ['in no order', [3, 5, 1, 4, 2]],
    ])('a full finite query keeps the newest connections, with records arriving %s', (_, minutes) => {
        const store = new FlowStore(2);

        store.upsertBatch(minutes.map(m => delta(1000 + m, m, 10)), true);

        expect(store.getAll().map(e => e.flow.id).sort()).toEqual(['flow-1004-4', 'flow-1005-5']);
        expect(store.getEvictionCount()).toBe(3);
        expect(store.hasEvicted()).toBe(true);
    });

    test('records of a stored connection still add to its sums when the store is full', () => {
        const store = new FlowStore(2);

        store.upsertBatch([delta(1, 5, 50), delta(2, 4, 40), delta(3, 1, 10), delta(1, 3, 30), delta(2, 2, 20)], true);

        const byPort = new Map(store.getAll().map(e => [e.flow.transport.destinationPort, e]));
        expect(byPort.get(1)!.flow.stats.octetTotalCount).toBe(80);
        expect(byPort.get(2)!.flow.stats.octetTotalCount).toBe(60);
        expect(byPort.has(3)).toBe(false);
        expect(store.getEvictionCount()).toBe(1);
    });

    test('a connection evicted and stored again sums from its next record', () => {
        const store = new FlowStore(1);

        store.upsertBatch([delta(1, 1, 10), delta(2, 2, 20), delta(1, 3, 30)], true);

        expect(store.getAll().map(e => [e.flow.transport.destinationPort, e.flow.stats.octetTotalCount])).toEqual([[1, 30]]);
    });

    test('clear forgets the sums', () => {
        const store = new FlowStore();
        store.upsertBatch([delta(1, 1, 10)], true);

        store.clear();
        store.upsertBatch([delta(1, 2, 20)], true);

        expect(store.getAll()[0].flow.stats.octetTotalCount).toBe(20);
    });

    test('stays correct when records keep updating the same connections', () => {
        const store = new FlowStore(3);
        const records: Flow[] = [];
        for (let minute = 1; minute <= 120; minute++) {
            for (let port = 1; port <= 3; port++) records.push(delta(port, minute % 60, 1));
        }
        records.push(delta(9, 0, 1));

        store.upsertBatch(records, true);

        expect(store.size()).toBe(3);
        expect(store.getAll().map(e => e.flow.transport.destinationPort).sort()).toEqual([1, 2, 3]);
        expect(store.getAll()[0].flow.stats.octetTotalCount).toBe(120);
    });
});
