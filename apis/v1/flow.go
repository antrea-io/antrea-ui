// Copyright 2026 Antrea Authors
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

package v1

// JSON-serializable flow types for the SSE API, mirroring the protobuf Flow message.

type FlowType int32

const (
	FlowTypeUnspecified  FlowType = 0
	FlowTypeIntraNode    FlowType = 1
	FlowTypeInterNode    FlowType = 2
	FlowTypeToExternal   FlowType = 3
	FlowTypeFromExternal FlowType = 4
)

type NetworkPolicyType int32

const (
	NetworkPolicyTypeUnspecified NetworkPolicyType = 0
	NetworkPolicyTypeK8s         NetworkPolicyType = 1
	NetworkPolicyTypeANP         NetworkPolicyType = 2
	NetworkPolicyTypeACNP        NetworkPolicyType = 3
	NetworkPolicyTypeK8sCNP      NetworkPolicyType = 4
)

// EndpointDisclosure records how much of one endpoint of a flow, or of its destination Service,
// this user was authorized to see. Set by the flow source's FlowStreamService only. Zero is
// Full, not "unspecified": a record nothing redacted reads as fully disclosed, which is every record
// on a cluster-wide stream.
type EndpointDisclosure int32

const (
	// EndpointDisclosureFull means everything the record carries for the endpoint, including
	// its Node placement and the Egress applied to it.
	EndpointDisclosureFull EndpointDisclosure = 0
	// EndpointDisclosureIdentity means the endpoint's Namespace and Pod identity and the
	// identity of the network policies of its Namespace, but not its Node placement or its
	// Egress. The identity of a cluster-scoped policy is not part of this: it follows what the
	// client holds cluster-wide. For a destination Service, its identity, which is all there is
	// of it.
	EndpointDisclosureIdentity EndpointDisclosure = 1
	// EndpointDisclosureFlow means only what the flow itself shows - addresses, ports,
	// protocol, statistics, and the type and action of the policies - plus the endpoint's
	// Namespace, unless the endpoint is the destination of a denied connection the client
	// initiated. For a destination Service, nothing of it, not even its Namespace.
	EndpointDisclosureFlow EndpointDisclosure = 2
)

type NetworkPolicyRuleAction int32

const (
	NetworkPolicyRuleActionNoAction NetworkPolicyRuleAction = 0
	NetworkPolicyRuleActionAllow    NetworkPolicyRuleAction = 1
	NetworkPolicyRuleActionDrop     NetworkPolicyRuleAction = 2
	NetworkPolicyRuleActionReject   NetworkPolicyRuleAction = 3
)

type IPVersion int32

const (
	IPVersionUnspecified IPVersion = 0
	IPVersionIPv4        IPVersion = 4
	IPVersionIPv6        IPVersion = 6
)

type FlowEndReason int32

const (
	FlowEndReasonUnspecified     FlowEndReason = 0
	FlowEndReasonIdleTimeout     FlowEndReason = 1
	FlowEndReasonActiveTimeout   FlowEndReason = 2
	FlowEndReasonEndOfFlow       FlowEndReason = 3
	FlowEndReasonForcedEnd       FlowEndReason = 4
	FlowEndReasonLackOfResources FlowEndReason = 5
)

type FlowStats struct {
	PacketTotalCount uint64 `json:"packetTotalCount"`
	PacketDeltaCount uint64 `json:"packetDeltaCount"`
	OctetTotalCount  uint64 `json:"octetTotalCount"`
	OctetDeltaCount  uint64 `json:"octetDeltaCount"`
	Throughput       uint64 `json:"throughput,omitempty"`
}

type FlowTCP struct {
	StateName string `json:"stateName"`
}

type FlowTransport struct {
	ProtocolNumber  uint32   `json:"protocolNumber"`
	SourcePort      uint32   `json:"sourcePort"`
	DestinationPort uint32   `json:"destinationPort"`
	TCP             *FlowTCP `json:"tcp,omitempty"`
}

type FlowIP struct {
	Version     IPVersion `json:"version"`
	Source      string    `json:"source"`
	Destination string    `json:"destination"`
}

type FlowKubernetes struct {
	FlowType FlowType `json:"flowType"`

	// SourceDisclosure and DestinationDisclosure report the tier each endpoint was disclosed
	// at, so a withheld field is distinguishable from a field the flow source never had.
	// DestinationServiceDisclosure does the same for the destination Service, which is
	// disclosed at the tier of its own Namespace, not necessarily the destination endpoint's.
	//
	// Deliberately no omitempty on any of them: Full is the zero value, so omitempty would drop
	// exactly the case a client most needs to read as Full. Keeping them always present makes
	// the wire format say what it means. A client should still default a missing value to Full,
	// for records from a backend that predates these fields.
	//
	// Note that a marker describes an endpoint or the destination Service, not a per-field
	// guarantee: an endpoint can lack a field while still reporting Full, because the Flow
	// Aggregator may simply never have had it.
	SourceDisclosure             EndpointDisclosure `json:"sourceDisclosure"`
	DestinationDisclosure        EndpointDisclosure `json:"destinationDisclosure"`
	DestinationServiceDisclosure EndpointDisclosure `json:"destinationServiceDisclosure"`

	SourcePodNamespace string            `json:"sourcePodNamespace"`
	SourcePodName      string            `json:"sourcePodName"`
	SourcePodUid       string            `json:"sourcePodUid"`
	SourcePodLabels    map[string]string `json:"sourcePodLabels,omitempty"`

	SourceNodeName string `json:"sourceNodeName"`
	SourceNodeUid  string `json:"sourceNodeUid"`

	DestinationPodNamespace string            `json:"destinationPodNamespace"`
	DestinationPodName      string            `json:"destinationPodName"`
	DestinationPodUid       string            `json:"destinationPodUid"`
	DestinationPodLabels    map[string]string `json:"destinationPodLabels,omitempty"`

	DestinationNodeName string `json:"destinationNodeName"`
	DestinationNodeUid  string `json:"destinationNodeUid"`

	DestinationClusterIp       string `json:"destinationClusterIp"`
	DestinationServicePort     uint32 `json:"destinationServicePort"`
	DestinationServicePortName string `json:"destinationServicePortName"`
	DestinationServiceUid      string `json:"destinationServiceUid"`

	IngressNetworkPolicyType       NetworkPolicyType       `json:"ingressNetworkPolicyType"`
	IngressNetworkPolicyNamespace  string                  `json:"ingressNetworkPolicyNamespace"`
	IngressNetworkPolicyName       string                  `json:"ingressNetworkPolicyName"`
	IngressNetworkPolicyUid        string                  `json:"ingressNetworkPolicyUid"`
	IngressNetworkPolicyRuleName   string                  `json:"ingressNetworkPolicyRuleName"`
	IngressNetworkPolicyRuleAction NetworkPolicyRuleAction `json:"ingressNetworkPolicyRuleAction"`

	EgressNetworkPolicyType       NetworkPolicyType       `json:"egressNetworkPolicyType"`
	EgressNetworkPolicyNamespace  string                  `json:"egressNetworkPolicyNamespace"`
	EgressNetworkPolicyName       string                  `json:"egressNetworkPolicyName"`
	EgressNetworkPolicyUid        string                  `json:"egressNetworkPolicyUid"`
	EgressNetworkPolicyRuleName   string                  `json:"egressNetworkPolicyRuleName"`
	EgressNetworkPolicyRuleAction NetworkPolicyRuleAction `json:"egressNetworkPolicyRuleAction"`

	EgressName     string `json:"egressName,omitempty"`
	EgressIp       string `json:"egressIp,omitempty"`
	EgressNodeName string `json:"egressNodeName,omitempty"`
	EgressNodeUid  string `json:"egressNodeUid,omitempty"`
	EgressUid      string `json:"egressUid,omitempty"`
}

type Flow struct {
	ID           string         `json:"id"`
	StartTs      string         `json:"startTs"`
	EndTs        string         `json:"endTs"`
	EndReason    FlowEndReason  `json:"endReason"`
	IP           FlowIP         `json:"ip"`
	Transport    FlowTransport  `json:"transport"`
	K8s          FlowKubernetes `json:"k8s"`
	Stats        FlowStats      `json:"stats"`
	ReverseStats FlowStats      `json:"reverseStats"`
}

// How the records of a flow stream report traffic, in FlowStreamEvent.Counters.
const (
	// FlowCountersTotals means each record carries the connection's cumulative counters.
	FlowCountersTotals = "totals"
	// FlowCountersDeltas means the client uses delta counters, the traffic since the previous
	// report of the connection, so a client sums them. A source configured this way must follow
	// the rules of the flow source contract in pkg/flowpb/README.md.
	FlowCountersDeltas = "deltas"
)

// FlowStreamEvent carries flow data and/or a dropped count from the stream.
// When Flows is non-empty, the SSE handler emits a "flow" event.
// When DroppedCount is non-zero, the SSE handler emits a "dropped" event.
type FlowStreamEvent struct {
	Flows        []Flow `json:"flows,omitempty"`
	DroppedCount uint64 `json:"droppedCount,omitempty"`
	// Counters is how the source that serves the stream reports traffic: FlowCountersTotals or
	// FlowCountersDeltas, as configured for it, since FlowStreamService offers no way to discover
	// it. pkg/handlers/flowstream.RoutedSubscriber sets it on every event, and the SSE handler
	// sends it with each "flow" event.
	Counters         string `json:"counters,omitempty"`
	ExportIntervalMs int64  `json:"exportIntervalMs,omitempty"`
	RateWindowMs     int64  `json:"rateWindowMs,omitempty"`
	// Truncated is set internally, never serialized, on the event in which a finite query's
	// source delivered the record beyond the result limit, which was dropped from Flows.
	Truncated bool `json:"-"`
}

// FlowStreamDroppedEvent is the JSON payload for an SSE "dropped" event.
type FlowStreamDroppedEvent struct {
	DroppedCount uint64 `json:"droppedCount"`
}

// FlowStreamErrorEvent is the JSON payload for an SSE "error" event.
type FlowStreamErrorEvent struct {
	Message string `json:"message"`
	// Code is a stable, machine-readable identifier for the failure kind (see
	// pkg/handlers/flowstream.StreamError), so a client can decide how to react without parsing
	// Message. Empty for an error this backend could not classify.
	Code string `json:"code,omitempty"`
	// Retryable reports whether the same request is expected to succeed if retried. The
	// frontend uses this to decide whether to keep reconnecting or to stop and show Message.
	Retryable bool `json:"retryable"`
}
