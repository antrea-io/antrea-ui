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

import type { NodeCardItem } from '@antrea/ui-plugin-sdk';

/** A refused or failed Pod list request. `status` lets a caller treat a 401 as an expired session. */
export class PodListError extends Error {
    readonly status: number;

    constructor(status: number) {
        super(status === 403 ? 'You do not have permission to list Pods.' : `Request failed: ${status}`);
        this.name = 'PodListError';
        this.status = status;
    }
}

/** Counts the Pods in `namespace`, or in the whole cluster without one. Throws a PodListError
 * when the API does not answer with a list. */
export async function countPods(namespace?: string, signal?: AbortSignal): Promise<number> {
    const path = namespace ? `namespaces/${encodeURIComponent(namespace)}/pods` : 'pods';
    // Kubernetes normally supplies the remaining count on a limited, unfiltered list.
    // Follow the continuation only if the server omitted it.
    let count = 0;
    const params = new URLSearchParams({ limit: '100' });
    for (;;) {
        const res = await fetch(`/api/v1/k8s/api/v1/${path}?${params}`, { credentials: 'include', signal });
        if (!res.ok) throw new PodListError(res.status);
        const list = await res.json();
        count += list.items.length;
        if (!list.metadata?.continue) return count;
        if (typeof list.metadata.remainingItemCount === 'number') return count + list.metadata.remainingItemCount;
        params.set('continue', list.metadata.continue);
    }
}

export async function namespacePodItems(namespace: string, signal: AbortSignal, reportSessionExpired: () => void,
    clusterPage?: string): Promise<NodeCardItem[]> {
    const label = `Pods in ${namespace}`;
    let count: number;
    try {
        count = await countPods(namespace, signal);
    } catch (error) {
        if (signal.aborted) return [];
        if (error instanceof PodListError && error.status === 401) {
            reportSessionExpired();
            return [];
        }
        return [{ kind: 'value', label, value: error instanceof Error ? error.message : 'Failed to load the Pod count' }];
    }
    const items: NodeCardItem[] = [{ kind: 'value', label, value: String(count) }];
    if (clusterPage) items.push({ kind: 'link', label: 'Open cluster Pod Counter', href: clusterPage });
    return items;
}
