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

export { AntreaButton } from './antrea-button.js';
export { AntreaAlert } from './antrea-alert.js';
export { AntreaCard } from './antrea-card.js';
export { AntreaNamespacePicker } from './antrea-namespace-picker.js';
export { AntreaNamespaceScope, NAMESPACE_SCOPE_STATE_EVENT } from './antrea-namespace-scope.js';
export { AntreaNav, AntreaNavItem, AntreaNavGroup } from './antrea-nav.js';
export { AntreaInput } from './antrea-input.js';
export { AntreaSummaryPage } from './pages/antrea-summary-page.js';
export { AntreaOverviewPage } from './pages/antrea-overview-page.js';
export { AntreaSettingsPage } from './pages/antrea-settings-page.js';
export { AntreaSupportBundlePage } from './pages/antrea-support-bundle-page.js';
export { AntreaTraceflowPage } from './pages/antrea-traceflow-page.js';
export { AntreaFlowVisibilityPage } from './pages/antrea-flow-visibility-page.js';
export type {
    EdgeSelection,
    EdgeExtraRenderer,
    FlowTableColumn,
    FlowTableColumnsProcessor,
} from './pages/antrea-flow-visibility-page.js';
export type { ScopeChangeDetail, ScopeChosenDetail } from './lib/namespace-scope.js';
export { SCOPE_CHANGE_EVENT, SCOPE_CHOSEN_EVENT, ALL_NAMESPACES_PARAM_VALUE } from './lib/namespace-scope.js';
export type { FlowEntry, FlowVerdict, PolicyVerdict } from './lib/flow-store.js';
export { FLOW_QUERY_STATE_EVENT } from './lib/flow-stream.js';
export type { FlowQuery, FlowQueryStateDetail } from './lib/flow-stream.js';
export { AntreaLoginPage } from './pages/antrea-login-page.js';
export { SessionAwarePage } from './lib/session-aware-page.js';
export type { AppSettings, FlowSourceInfo, SessionInfo, SessionMode, SessionIdentity } from './lib/auth-api.js';
export {
    apiLogin,
    apiLoginWithToken,
    apiLoginWithKubeconfig,
    apiSession,
    apiFetchAppSettings,
    sessionIdentity,
} from './lib/auth-api.js';
export { APIError, apiFetchJSON, setApiBase, getApiBase } from './lib/api.js';
export { navigateTo } from './lib/navigation.js';
export type {
    AccessSummary,
    NamespaceAccessSummary,
    NamespaceAccessSummaryList,
    ResourceRule,
    NonResourceRule,
    SubjectRules,
    ResourceQuery,
    HasRules,
    Verdict,
} from './lib/access-api.js';
export {
    accessSummary,
    namespaceAccessSummaries,
    MAX_NAMESPACE_ACCESS_NAMES,
    resetAccessSummary,
    can,
    verdict,
    canNonResource,
    accessibleNamespaces,
    reachesNamespace,
    canViewSummary,
    canViewFlows,
    holdsFlowsClusterWide,
    canViewOverview,
    holdsOverviewResources,
    GATE_TRACEFLOW_CREATE,
    GATE_SUPPORTBUNDLE_LIST,
    GATE_SUPPORTBUNDLE_CREATE,
    GATE_SUPPORTBUNDLE_GET,
    GATE_SUPPORTBUNDLE_DELETE,
    GATE_AGENT_INFO_LIST,
    GATE_CONTROLLER_INFO_GET,
    GATE_FEATUREGATES,
    GATE_FLOWS_WATCH,
    GATE_FLOWS_LIST,
    GATE_NAMESPACES_LIST,
    GATE_PODS_LIST,
    GATE_SERVICES_LIST,
    GATE_DEPLOYMENTS_LIST,
    GATE_STATEFULSETS_LIST,
    GATE_DAEMONSETS_LIST,
    GATE_K8S_NETWORKPOLICIES_LIST,
    GATE_ANTREA_CLUSTERNETWORKPOLICIES_LIST,
    GATE_ANTREA_NETWORKPOLICIES_LIST,
    GATE_EVENTS_LIST,
} from './lib/access-api.js';
export type { PluginAccessRequirement, PluginResourceRequirement, PluginHostAccess } from './lib/plugin-access.js';
export { allowsPluginItem, parseAccessRequirements, meetsAccessRequirements, isNamespaceAware, createPluginHostAccess } from './lib/plugin-access.js';
export type { NamespaceAccess, ScopeNote } from './lib/namespace-access.js';
export type { ScopeSelectDetail } from './antrea-namespace-picker.js';
export type { NamespaceScope } from './lib/namespace-scope.js';
export { createNamespaceScope } from './lib/namespace-scope-controller.js';
export type {
    NamespaceScopeState, NamespaceScopeOptions, NamespaceScopeResources, NamespaceScopeControllerOptions,
    NamespaceScopeHandle, NamespaceScopeHostAdapter,
} from './lib/namespace-scope-controller.js';
export type { PluginNamespaceScope } from './lib/plugin-namespace-scope.js';
export { createPluginNamespaceScope } from './lib/plugin-namespace-scope.js';
export { flowAccess, isValidNamespaceName } from './lib/namespace-access.js';
export { createNodeCardRegistry } from './lib/node-card.js';
export type { NodeSelection, NodeCardItem, NodeCardProvider } from './lib/node-card.js';
