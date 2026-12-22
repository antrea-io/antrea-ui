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

import { Flow, NetworkPolicyRuleAction } from './flow-types.js';

export const EXACT_LIMIT = 16;
const REGISTERS = 64;

// MurmurHash3 x86_32, seed 0. Ports and RFC3339 timestamps are ASCII.
// Reserve the low bit of the stored fingerprint for the denial flag.
function fingerprint(key: string): number {
    let h = 0;
    for (let i = 0; i < key.length; i += 4) {
        let k = key.charCodeAt(i) | (key.charCodeAt(i + 1) << 8)
            | (key.charCodeAt(i + 2) << 16) | (key.charCodeAt(i + 3) << 24);
        k = Math.imul(k, 0xcc9e2d51);
        h ^= Math.imul((k << 15) | (k >>> 17), 0x1b873593);
        if (i + 4 <= key.length) h = Math.imul((h << 13) | (h >>> 19), 5) + 0xe6546b64;
    }
    h ^= key.length;
    h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    return (h ^ (h >>> 16)) & 0xfffffffe;
}

// HyperLogLog: six index bits followed by 25 rank bits. A sentinel caps rank at 26.
function observe(registers: Uint8Array, offset: number, hash: number): boolean {
    const index = offset + ((hash >>> 1) & 63);
    const rank = Math.clz32(hash | 64) + 1;
    if (registers[index] >= rank) return false;
    registers[index] = rank;
    return true;
}

function estimate(registers: Uint8Array, offset: number): number {
    let empty = 0;
    let sum = 0;
    for (let i = offset; i < offset + REGISTERS; i++) {
        const rank = registers[i];
        if (!rank) empty++;
        sum += 2 ** -rank;
    }
    const raw = 0.709 * REGISTERS ** 2 / sum;
    return Math.round(empty && raw <= 2.5 * REGISTERS ? REGISTERS * Math.log(REGISTERS / empty) : raw);
}

function denies(action: NetworkPolicyRuleAction): boolean {
    return action === NetworkPolicyRuleAction.Drop || action === NetworkPolicyRuleAction.Reject;
}

export class FlowIdentities {
    private table: Uint32Array | undefined = new Uint32Array(EXACT_LIMIT);
    private sketches?: Uint8Array;
    connections = 0;
    denied = 0;
    unprotected = 0;
    // One bit per exact table slot, independent of its denial flag.
    private unprotectedSlots = 0;

    get estimated(): boolean { return !!this.sketches; }

    add(flow: Flow): void {
        const port = flow.transport.sourcePort;
        const hash = fingerprint(flow.startTs ? `${port}|${flow.startTs}` : String(port));
        const denied = denies(flow.k8s.ingressNetworkPolicyRuleAction) || denies(flow.k8s.egressNetworkPolicyRuleAction);
        const unprotected = flow.k8s.ingressNetworkPolicyRuleAction === NetworkPolicyRuleAction.NoAction
            && flow.k8s.egressNetworkPolicyRuleAction === NetworkPolicyRuleAction.NoAction;
        if (this.table) {
            for (let i = 0; i < this.connections; i++) {
                if ((this.table[i] & ~1) !== hash) continue;
                if (unprotected && !(this.unprotectedSlots & (1 << i))) {
                    this.unprotectedSlots |= 1 << i;
                    this.unprotected++;
                }
                if (denied && !(this.table[i] & 1)) {
                    this.table[i] |= 1;
                    this.denied++;
                }
                return;
            }
            if (this.connections < EXACT_LIMIT) {
                if (unprotected) {
                    this.unprotectedSlots |= 1 << this.connections;
                    this.unprotected++;
                }
                this.table[this.connections++] = hash | Number(denied);
                if (denied) this.denied++;
                return;
            }
            this.sketches = new Uint8Array(3 * REGISTERS);
            for (const [i, word] of this.table.entries()) {
                if (this.unprotectedSlots & (1 << i)) observe(this.sketches, 2 * REGISTERS, word);
                observe(this.sketches, 0, word);
                if (word & 1) observe(this.sketches, REGISTERS, word);
            }
            this.table = undefined;
            this.connections++;
            if (unprotected) {
                this.unprotected++;
                observe(this.sketches, 2 * REGISTERS, hash);
            }
            if (denied) this.denied++;
            observe(this.sketches, 0, hash);
            if (denied) observe(this.sketches, REGISTERS, hash);
        } else {
            const changed = observe(this.sketches!, 0, hash);
            const denialChanged = denied && observe(this.sketches!, REGISTERS, hash);
            const unprotectedChanged = unprotected && observe(this.sketches!, 2 * REGISTERS, hash);
            if (!changed && !denialChanged && !unprotectedChanged) return;
        }
        // Crossing the exact threshold or changing estimator must never reduce a displayed count.
        this.connections = Math.max(this.connections, estimate(this.sketches!, 0));
        this.unprotected = Math.min(this.connections, Math.max(this.unprotected, estimate(this.sketches!, 2 * REGISTERS)));
        this.denied = Math.min(this.connections, Math.max(this.denied, estimate(this.sketches!, REGISTERS)));
    }
}
