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

// Run each workload in a fresh process. Point at either checkout to compare the same input.
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const [checkout, ...args] = process.argv.slice(2);
const [groups, members, reports] = args.map(Number);
if (!global.gc || !checkout || args.length !== 3 || ![groups, members, reports].every(n => Number.isSafeInteger(n) && n > 0)
    || groups > 10_000 || members > 25_536) {
    throw new Error('Usage: node --expose-gc store-memory.mjs CHECKOUT GROUPS MEMBERS_PER_GROUP REPORTS_PER_MEMBER (up to 10000 groups and 25536 source ports)');
}

// Bundle only the store, using the installed frontend toolchain of the benchmark checkout.
const require = createRequire(new URL('../../../client/web/antrea-ui-components/package.json', import.meta.url));
const { build } = await import(pathToFileURL(require.resolve('vite')).href);
const result = await build({
    root: resolve(checkout, 'client/web/antrea-ui-components'),
    configFile: false, logLevel: 'error',
    build: { write: false, lib: { entry: 'src/lib/flow-store.ts', formats: ['es'], fileName: 'store' } },
});
const moduleCode = result[0].output.find(chunk => chunk.type === 'chunk' && chunk.isEntry).code;
const { FlowStore } = await import('data:text/javascript;base64,' + Buffer.from(moduleCode).toString('base64'));

const epoch = Date.UTC(2026, 4, 1);
// Every group in an export cycle is received at the same simulated time in both
// revisions. Host speed and GC pauses must not age members out of the workload.
let receiptTime = epoch;
Date.now = () => receiptTime;
function stats(bytes) {
    return { packetTotalCount: Math.ceil(bytes / 500), packetDeltaCount: 50, octetTotalCount: bytes, octetDeltaCount: 25_000 };
}

function report(group, member, step) {
    const bytes = (group + 1) * 10 + (member + 1) * 100 + (step + 1) * 25_000;
    return {
        id: `record-${group}-${member}-${step}`,
        startTs: new Date(epoch - 300_000 - group * members - member).toISOString(),
        endTs: new Date(receiptTime).toISOString(),
        endReason: 2,
        ip: { version: 4, source: `10.1.${group >>> 8}.${group & 255}`, destination: '10.2.0.1' },
        transport: { protocolNumber: 6, sourcePort: 40000 + member, destinationPort: 80, tcp: { stateName: 'ESTABLISHED' } },
        k8s: {
            flowType: 2, sourceDisclosure: 0, destinationDisclosure: 0, destinationServiceDisclosure: 0,
            sourcePodNamespace: 'default', sourcePodName: `client-${group}`, sourcePodUid: `790ad712-917a-4075-983f-${String(group).padStart(12, '0')}`,
            sourcePodLabels: { app: 'client' }, sourceNodeName: 'node-01', sourceNodeUid: '716e9825-4dca-4fb8-8477-c58763c6d58e',
            destinationPodNamespace: 'default', destinationPodName: 'server-0', destinationPodUid: '1f9ae365-7e01-463d-8576-2af264ed5d34',
            destinationPodLabels: { app: 'server' }, destinationNodeName: 'node-02', destinationNodeUid: 'f5373830-ff02-44c6-863a-19d3984cbffb',
            destinationClusterIp: '10.96.0.101', destinationServicePort: 80, destinationServicePortName: 'default/server:http',
            destinationServiceUid: 'c11849e7-5cf9-41cc-a3a4-ec483a4d6206',
            ingressNetworkPolicyType: 1, ingressNetworkPolicyNamespace: 'default', ingressNetworkPolicyName: 'allow-http',
            ingressNetworkPolicyUid: '481d9df2-e10d-4338-946e-555cca329888', ingressNetworkPolicyRuleName: '', ingressNetworkPolicyRuleAction: 1,
            egressNetworkPolicyType: 0, egressNetworkPolicyNamespace: '', egressNetworkPolicyName: '',
            egressNetworkPolicyUid: '', egressNetworkPolicyRuleName: '', egressNetworkPolicyRuleAction: 0,
        },
        stats: stats(bytes), reverseStats: stats(bytes * 2),
    };
}

// Older checkouts default to cumulative counters and need an explicit mode.
// Probe a separate store so the delta-only API gets its default rate settings.
function legacyCounterMode() {
    const probe = new FlowStore();
    const flow = report(0, 0, 0);
    probe.upsertBatch([flow]);
    return probe.getAll()[0].flow.stats.octetTotalCount === flow.stats.octetDeltaCount ? undefined : 'deltas';
}
const counterMode = legacyCounterMode();

function fill(store, groupCount) {
    // Decode batches as in the browser, so members do not share strings and nested objects
    // simply because the synthetic generator uses the same literals.
    for (let step = 0; step < reports; step++) {
        receiptTime = epoch + Math.round(step * 100_000 / Math.max(reports - 1, 1));
        let batch = [];
        for (let group = 0; group < groupCount; group++) {
            for (let member = 0; member < members; member++) {
                batch.push(report(group, member, step));
                if (batch.length === 256) {
                    store.upsertBatch(JSON.parse(JSON.stringify(batch)), false, counterMode);
                    batch = [];
                }
            }
        }
        if (batch.length) store.upsertBatch(JSON.parse(JSON.stringify(batch)), false, counterMode);
    }
}

function verifyCoverage(store) {
    const rows = store.getAll();
    if (rows.length !== groups || store.hasEvicted()) {
        throw new Error(`Expected ${groups} groups without evictions, found ${rows.length} groups and ${store.getEvictionCount()} evictions`);
    }
    let estimatedGroups = 0;
    for (const row of rows) {
        if (row.flow.stats.octetTotalCount !== 25_000 * members * reports) throw new Error('Missing traffic');
        // Older stores have no identity counts.
        if (!row.identities) continue;
        if (row.identities.estimated !== (members > 16)
            || (members <= 16 && row.identities.connections !== members)) throw new Error('Unexpected identity count');
        if (row.identities.estimated) estimatedGroups++;
    }
    return { groups: rows.length, estimatedGroups };

}

async function usedBytes() {
    for (let i = 0; i < 4; i++) {
        global.gc();
        await setImmediate();
    }
    const { heapUsed, arrayBuffers } = process.memoryUsage();
    return heapUsed + arrayBuffers;
}

fill(new FlowStore(), Math.min(groups, 60));
const empty = await usedBytes();
const store = new FlowStore();
fill(store, groups);
const coverage = verifyCoverage(store);
const retainedBytes = await usedBytes() - empty;
console.log(JSON.stringify({ groups, members, reports, coverage, retainedBytes }));
