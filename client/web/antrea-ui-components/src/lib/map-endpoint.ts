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

import { Flow, FlowType, destinationK8sServiceFilterKey, endpointRedacted } from './flow-types.js';

const WELL_KNOWN_APP_LABELS = ['app.kubernetes.io/name', 'app.kubernetes.io/instance', 'app', 'k8s-app', 'name'];

function getWorkloadName(ns: string, pod: string, labels?: Record<string, string>): string {
    if (labels) {
        for (const l of WELL_KNOWN_APP_LABELS) {
            if (labels[l]) return `${ns}/${labels[l]}`;
        }
    }
    return `${ns}/${pod.replace(/-[a-z0-9]{5,10}(-[a-z0-9]{5})?$/, '')}`;
}
export function workloadShortName(id: string): string { return id.split('/').pop() ?? id; }

/** One end of a flow, before it is turned into a node: a collapsed end's node id can depend on
 * the other end's, so the two have to be described before either is resolved. */
export type EndpointDesc =
    | { kind: 'external' }
    | { kind: 'workload'; id: string; namespace: string; shortName: string; viaService?: boolean }
    | { kind: 'undisclosedNamespace'; namespace: string; address: string }
    | { kind: 'undisclosed'; address: string };

function describeEndpoint(flow: Flow, side: 'source' | 'destination'): EndpointDesc {
    const k8s = flow.k8s;
    const isSource = side === 'source';
    const flowType = k8s.flowType as FlowType;
    // A Service names the node whatever the destination behind it: outside the Pod network (the
    // API server behind default/kubernetes, a hostNetwork Pod, an external address) as well as
    // withheld, since the Service is disclosed by its own namespace. The node goes in the
    // Service's namespace, which its endpoints need not share, or may not have. That is the
    // namespace a Services filter entry is prefixed with; the Namespaces filter matches the
    // endpoint's instead, which is its Pod's when it has one.
    const svcKey = !isSource && k8s.destinationServicePortName
        ? destinationK8sServiceFilterKey(k8s.destinationServicePortName) : '';
    if (svcKey) {
        return { kind: 'workload', id: svcKey, namespace: svcKey.split('/')[0], shortName: workloadShortName(svcKey), viaService: true };
    }
    if (isSource ? flowType === FlowType.FromExternal : flowType === FlowType.ToExternal) {
        return { kind: 'external' };
    }
    const disclosure = isSource ? k8s.sourceDisclosure : k8s.destinationDisclosure;
    const namespace = isSource ? k8s.sourcePodNamespace : k8s.destinationPodNamespace;
    const address = isSource ? flow.ip.source : flow.ip.destination;
    if (endpointRedacted(disclosure)) {
        // The namespace survives, except for the destination of a denied connection the client
        // initiated: it is cleared there as well, which is what splits the two collapsed forms.
        // One real namespace can therefore appear twice in a graph - under its name for its
        // allowed flows, among the anonymous nodes for its denied ones - and must not be merged
        // back by correlating addresses, which would reconstruct the IP-to-namespace map
        // redaction exists to prevent.
        return namespace
            ? { kind: 'undisclosedNamespace', namespace, address }
            : { kind: 'undisclosed', address };
    }
    const podName = isSource ? k8s.sourcePodName : k8s.destinationPodName;
    const labels = isSource ? k8s.sourcePodLabels : k8s.destinationPodLabels;
    const workloadId = getWorkloadName(namespace, podName, labels);
    const shortName = workloadShortName(workloadId);
    if (shortName) return { kind: 'workload', id: workloadId, namespace, shortName };
    // No workload name to show: getWorkloadName returns "ns/" for an endpoint with no Pod name
    // and no labels, which used to give a node an empty label sized by textWidth("") - a
    // malformed sliver. The address is always there to fall back on, at every tier.
    return {
        kind: 'workload',
        id: namespace ? `${namespace}/${address}` : address,
        namespace,
        shortName: address || 'unknown',
    };
}

/** The node id of an end that is identified, or null for one that is collapsed and so has to be
 * keyed on its counterpart. */
function identifiedNodeId(desc: EndpointDesc): string | null {
    if (desc.kind === 'external') return 'external';
    if (desc.kind === 'workload') return desc.id;
    return null;
}

// ':' cannot appear in a workload node id, which is always "namespace/name", so neither prefix
// can collide with a real workload.
function collapsedNodeId(desc: EndpointDesc, counterpartId: string | null): string {
    if (desc.kind === 'undisclosedNamespace') return `undisclosed-namespace:${desc.namespace}`;
    // Keyed on the identified counterpart, which the caller holds at Full or Identity, so the
    // key itself discloses nothing about the far end. A record only ever reaches the client
    // because one of its ends is in scope, so the fallback is for a record that should not
    // exist rather than a case with a sensible grouping.
    return `undisclosed-peer:${counterpartId ?? (desc.kind === 'undisclosed' ? desc.address : '')}`;
}

// Resolve redacted IDs against identified workload IDs before namespace folding.
// This preserves each undisclosed peer's identity across expand/collapse without
// asserting any relationship between peers whose membership was withheld.
export function mapEndpoints(flow: Flow) {
    const srcDesc = describeEndpoint(flow, 'source');
    const dstDesc = describeEndpoint(flow, 'destination');
    const src = identifiedNodeId(srcDesc);
    const dst = identifiedNodeId(dstDesc);
    return {
        srcDesc, dstDesc,
        egress: src ?? collapsedNodeId(srcDesc, dst),
        ingress: dst ?? collapsedNodeId(dstDesc, src),
    };
}
