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

// Runtime plugin loading: plugins are delivered as labeled ConfigMaps in antrea-ui's own
// namespace (see pkg/plugins and pkg/server/api/plugins.go), watched by the Go backend, which
// serves them under /api/v1/plugins/. A ConfigMap can be created or deleted at any time - the
// index reflects the change on the next fetch, with no antrea-ui restart required. This module
// fetches that index and loads the plugins it lists at app startup.
//
// A plugin's ConfigMap data contains:
//   - manifest.json: bare metadata (name/version/entry), plus a field this host doesn't act on
//     (federation - see apis/v1/plugins.go) for a plugin whose page(s) are a module federation
//     remote, letting an Angular-based host lazily load them. entry is unaffected either way:
//     it's always a plain ES module this host can import() unconditionally, exactly as below,
//     regardless of whether a manifest also carries federation.
//   - <entry>: an ES module that, as an import side effect, registers a custom element
//     (customElements.define(tag, ...)) for anything it wants to render, and calls into the
//     plugin registry below via @antrea/ui-plugin-sdk to tell the host about it.
//
// The registry (modeled on Headlamp's plugin API) is a plain object exposed on `window` —
// plugin bundles are separate Vite builds with their own copy of any npm dependency, so a
// module-scoped registry inside a shared package would not be the same object identity as the
// one this app's code sees; `window` is the only thing plugin code and host code both reach.
// It must exist before any plugin's `import()` below runs, since a plugin registers by calling
// an SDK function during its own module evaluation.

// Only the three functions needed, from their own entry points: the package's default one also
// pulls in the functions this does not use (coerce, inc, diff, ...). satisfies and validRange
// still bring in Range and Comparator.
import satisfies from 'semver/functions/satisfies';
import valid from 'semver/functions/valid';
import validRange from 'semver/ranges/valid';
import { parsePath } from 'react-router';
import config from './config';
import { pluginNamespaceScope } from './pluginScope';
import { allowsPluginItem, canViewOverview, createPluginHostAccess, createNodeCardRegistry, isNamespaceAware, parseAccessRequirements } from '@antrea/ui-components';
import type { AccessSummary, EdgeExtraRenderer, FlowTableColumnsProcessor, PluginAccessRequirement } from '@antrea/ui-components';
// The host and the SDK must agree on AntreaPluginHost's shape (it's the contract every plugin's
// registerX() call goes through), but only as types — importing them with `import type` here
// costs nothing at runtime, so there's no reason to hand-duplicate the interface as the actual
// host-side implementation used to.
import type {
    AntreaPluginHost,
    PluginRoute as SdkPluginRoute,
    PluginSidebarEntry as SdkPluginSidebarEntry,
    LandingPageTab as SdkLandingPageTab,
} from '@antrea/ui-plugin-sdk';

// Each registration keeps its `requires` (see the SDK) parsed into `access`, the list of
// requirements that must all hold for the user to see it. Validated here, at registration, so
// every reader shares one answer for a malformed value: always denied, logged once.
interface Gated {
    access?: readonly PluginAccessRequirement[];
}
export type PluginRoute = SdkPluginRoute & Gated;
// `namespaceAware` is a property of the page, not of the entry: whether the route at the entry's
// pathname declares `namespaceScope`. The entry's own `requires` only gates it.
export type PluginSidebarEntry = SdkPluginSidebarEntry & Gated & { namespaceAware?: boolean };
// A tab named by `path` is resolved by getLandingPageTabs() into its route's `tag`, so
// the rest of the host sees a `tag` whichever way the plugin named it.
export type LandingPageTab = Omit<SdkLandingPageTab, 'tag' | 'path'> & Gated & { tag: string; path?: string };
// What a plugin registers: `tag` or `path`, validated and resolved by getLandingPageTabs().
type RegisteredLandingPageTab = SdkLandingPageTab & Gated;

function gated<T extends { requires?: PluginAccessRequirement }>(item: T, what: string): T & Gated {
    const access = parseAccessRequirements(item.requires, what);
    return access.length > 0 ? { ...item, access } : item;
}

// window.__antreaPluginHost.access. AccessProvider (access.tsx) publishes into it, so plugin code
// and this host's nav and routes see the same summary.
const pluginAccess = createPluginHostAccess();
export const publishPluginAccess = pluginAccess.publish;

const pluginRoutes: PluginRoute[] = [];
const pluginSidebarEntries: PluginSidebarEntry[] = [];
export const nodeCardRegistry = createNodeCardRegistry();
const edgeExtraRenderers: EdgeExtraRenderer[] = [];
const flowTableColumnsProcessors: FlowTableColumnsProcessor[] = [];
const pluginLandingPageTabs: RegisteredLandingPageTab[] = [];

declare global {
    interface Window { __antreaPluginHost?: AntreaPluginHost; }
}

window.__antreaPluginHost = {
    registerRoute: route => pluginRoutes.push(gated(route, `route "${route.path}"`)),
    registerSidebarEntry: entry => pluginSidebarEntries.push(gated(entry, `sidebar entry "${entry.path}"`)),
    registerNodeCardProvider: nodeCardRegistry.register,
    registerEdgeExtraRenderer: fn => edgeExtraRenderers.push(fn),
    registerFlowTableColumnsProcessor: fn => flowTableColumnsProcessors.push(fn),
    registerLandingPageTab: tab => pluginLandingPageTabs.push(gated(tab, `landing page tab "${tab.id}"`)),
    access: pluginAccess.access,
    namespaceScope: pluginNamespaceScope,
};

// Top-level pages owned by Antrea UI itself, and the only paths a plugin sidebar entry's
// parentPath may nest under (see resolveParentPaths) — nesting stays one level deep, so Flow
// Visibility's own second-level pages (flows/list, flows/map, below) are deliberately excluded
// here even though they're also built-in.
const BUILTIN_TOP_LEVEL_PATHS = new Set(['overview', 'summary', 'traceflow', 'flows', 'supportbundle', 'settings']);

// Every path owned by Antrea UI itself, top-level or not. A plugin's route/sidebar entry path
// must not collide with any of these — react-router's behavior with two children registered
// under the same path is undefined, and a colliding plugin could silently shadow a built-in page.
const RESERVED_PATHS = new Set(['', ...BUILTIN_TOP_LEVEL_PATHS, 'flows/list', 'flows/map']);

// The Overview landing page's built-in "Inventory & Events" tab id. A plugin's landing
// page tab must not collide with this, for the same reason a route/sidebar entry must not
// collide with RESERVED_PATHS above.
export const BUILTIN_LANDING_PAGE_TAB_ID = 'traffic-inventory';
const RESERVED_LANDING_PAGE_TAB_IDS = new Set([BUILTIN_LANDING_PAGE_TAB_ID]);

// A plugin's route/sidebar entry path must also not fall under this prefix: nginx proxies it
// straight to the backend (see /api/v1/plugins/ above), so a hard refresh or direct link to
// such a path would 404 against the backend instead of reaching the SPA.
const RESERVED_PREFIX = 'api/';

function stripLeadingSlash(path: string): string {
    return path.replace(/^\//, '');
}

// Drops any route/sidebar entry whose path collides with a built-in route, falls under a
// backend-served prefix, or is already claimed by an earlier plugin, logging why. Applied once
// after every plugin has finished registering (see loadPlugins()) — unlike the old
// manifest-driven navItem, there's no way to validate a path before running the plugin code
// that registers it.
export function dedupeByPath<T extends { path: string }>(items: T[], kind: string): T[] {
    const seenPaths = new Set<string>();
    const kept: T[] = [];
    for (const item of items) {
        const normalizedPath = stripLeadingSlash(item.path);
        if (RESERVED_PATHS.has(normalizedPath) || normalizedPath.startsWith(RESERVED_PREFIX)) {
            console.error(`plugin ${kind} for path "${item.path}" collides with a built-in route, dropping it`);
            continue;
        }
        if (seenPaths.has(normalizedPath)) {
            console.error(`plugin ${kind} for path "${item.path}" is already claimed by another plugin, dropping it`);
            continue;
        }
        seenPaths.add(normalizedPath);
        kept.push(item);
    }
    return kept;
}

export function getPluginRoutes(): PluginRoute[] {
    return dedupeByPath(pluginRoutes, 'route');
}

// Clears parentPath on any entry whose parent doesn't resolve to a real top-level entry — a
// built-in top-level page, or another entry that itself has no parentPath — logging why. Nesting
// is one level deep, matching antrea-nav-group's group/item rendering, so a parentPath pointing
// at an already-nested entry (including a built-in second-level page like flows/list) is invalid
// rather than silently flattened into a deeper tree. Runs after dedupeByPath so parentPath is
// resolved against the final, deduped set of paths, and normalizes a surviving parentPath to the
// same leading-slash-stripped form as every entry's own (deduped) path, so callers building a
// tree can compare them directly.
export function resolveParentPaths(entries: PluginSidebarEntry[]): PluginSidebarEntry[] {
    const topLevelPaths = new Set(BUILTIN_TOP_LEVEL_PATHS);
    for (const entry of entries) {
        if (!entry.parentPath) topLevelPaths.add(stripLeadingSlash(entry.path));
    }
    return entries.map((entry) => {
        if (!entry.parentPath) return entry;
        const normalizedParent = stripLeadingSlash(entry.parentPath);
        if (!topLevelPaths.has(normalizedParent)) {
            console.error(
                `plugin sidebar entry for path "${entry.path}" has parentPath "${entry.parentPath}", ` +
                'which is not a top-level entry (or is itself nested); ignoring the nesting'
            );
            // eslint-disable-next-line @typescript-eslint/no-unused-vars -- drop parentPath, keep the rest
            const { parentPath: _parentPath, ...rest } = entry;
            return rest;
        }
        return { ...entry, parentPath: normalizedParent };
    });
}

// An entry also inherits the `access` of the route at its pathname, on top of its own, even when
// its link carries a query or fragment: gating a page must hide its sidebar entries too. It is
// `namespaceAware` when that route is (see PluginPage), whatever the entry's own `requires` say.
export function getPluginSidebarEntries(): PluginSidebarEntry[] {
    const routeAccess = new Map(getPluginRoutes().map(route => [stripLeadingSlash(route.path), route.access ?? []]));
    return resolveParentPaths(dedupeByPath(pluginSidebarEntries, 'sidebar entry')).map(entry => {
        const pathname = stripLeadingSlash(parsePath(entry.path).pathname ?? '');
        const pageAccess = routeAccess.get(pathname) ?? [];
        const access = [...(entry.access ?? []), ...pageAccess];
        const namespaceAware = isNamespaceAware(pageAccess);
        return access.length > 0 || namespaceAware
            ? { ...entry, ...(access.length > 0 && { access }), ...(namespaceAware && { namespaceAware }) }
            : entry;
    });
}

// A sibling to dedupeByPath, keyed by `id` instead of `path`: landing page tabs are a sub-tab
// within the /overview route, not a route, so they need their own reserved-id set rather than
// RESERVED_PATHS/RESERVED_PREFIX. A tab names its content by `tag` or by the `path` of a plugin
// route, which is resolved into that route's `tag`, and whose `requires` the tab inherits, as a
// sidebar entry does: gating a page must hide its tab too.
function dedupeLandingPageTabs(items: RegisteredLandingPageTab[]): LandingPageTab[] {
    const routes = new Map(getPluginRoutes().map(route => [stripLeadingSlash(route.path), route]));
    const seenIds = new Set<string>();
    const kept: LandingPageTab[] = [];
    for (const item of items) {
        if (RESERVED_LANDING_PAGE_TAB_IDS.has(item.id)) {
            console.error(`plugin landing page tab id "${item.id}" collides with the built-in Inventory & Events tab, dropping it`);
            continue;
        }
        if (seenIds.has(item.id)) {
            console.error(`plugin landing page tab id "${item.id}" is already claimed by another plugin, dropping it`);
            continue;
        }
        // JavaScript plugins can pass values outside the SDK's tag/path union.
        let tab: LandingPageTab;
        if (typeof item.tag === 'string' && item.tag.trim() && item.path === undefined) {
            tab = item;
        } else if (typeof item.path === 'string' && item.path.trim() && item.tag === undefined) {
            const route = routes.get(stripLeadingSlash(item.path));
            if (!route) {
                console.error(`plugin landing page tab "${item.id}" names path "${item.path}", which no plugin route serves, dropping it`);
                continue;
            }
            const access = [...(item.access ?? []), ...(route.access ?? [])];
            tab = { ...item, tag: route.tag, ...(access.length > 0 && { access }) };
        } else {
            console.error(`plugin landing page tab "${item.id}" must set exactly one of "tag" and "path" to a non-empty string, dropping it`);
            continue;
        }
        seenIds.add(item.id);
        kept.push(tab);
    }
    return kept;
}

export function getLandingPageTabs(): LandingPageTab[] {
    return dedupeLandingPageTabs(pluginLandingPageTabs);
}

// The sidebar, home redirect and route guard offer Overview when any tab is visible.
export function getOverviewAccess(pluginTabs: LandingPageTab[], state: { summary: AccessSummary | null; loaded: boolean }) {
    if (!state.loaded) return { tabs: [], allowed: false };
    const tabs = pluginTabs.filter(tab => allowsPluginItem(state, tab.access));
    if (canViewOverview(state.summary)) {
        tabs.unshift({ id: BUILTIN_LANDING_PAGE_TAB_ID, label: 'Inventory & Events', tag: 'antrea-overview-page' });
    }
    return { tabs, allowed: tabs.length > 0 };
}

export function getEdgeExtraRenderers(): EdgeExtraRenderer[] {
    return edgeExtraRenderers;
}

export function getFlowTableColumnsProcessors(): FlowTableColumnsProcessor[] {
    return flowTableColumnsProcessors;
}

// federation is declared here for parity with apis/v1/plugins.go, but this host doesn't act on
// it - it has no module federation loader, and has no reason to grow one, since it keeps
// import()-ing entry eagerly for every plugin regardless (see loadPlugins() below).
export interface PluginManifest {
    name: string;
    version: string;
    entry: string;
    // bundleSha256 is the hex SHA-256 of the plugin's bundle.zip, and is what a signature over
    // manifest.json transitively covers the bundle with. Mirrored here for documentation only:
    // verification is entirely backend-side (see pkg/plugins/signature.go), so a plugin that
    // fails it never reaches this index at all.
    bundleSha256?: string;
    // compatibleAntreaUI is a node-semver range of the full frontend versions (prerelease
    // suffix included) that may load this plugin. The backend guarantees it is present and within
    // a narrow subset of node-semver's syntax (see pkg/plugins/manifest.go); this host evaluates it
    // against its own build-time version before fetching any of the plugin's code (see
    // isCompatible).
    compatibleAntreaUI: string;
    federation?: {
        remoteEntry: string;
        // kind mirrors apis/v1's PluginRouteKindComponent/PluginRouteKindRoutes; the backend
        // rejects a manifest with any other value, so the union can't be widened by input.
        routes: {
            path: string; sidebarLabel: string; icon?: string; exposedModule: string; kind?: 'component' | 'routes';
            requires?: PluginAccessRequirement;
        }[];
    };
}

export interface IncompatiblePlugin {
    name: string;
    version: string;
    // The plugin's declared compatibleAntreaUI range, and the shell version it was matched against.
    range: string;
    shellVersion: string;
}

const incompatiblePlugins: IncompatiblePlugin[] = [];

export function getIncompatiblePlugins(): IncompatiblePlugin[] {
    return incompatiblePlugins;
}

// The banner text for a plugin that was not loaded because of its compatibleAntreaUI range.
export function incompatiblePluginMessage(p: IncompatiblePlugin): string {
    return `Plugin ${p.name} (version ${p.version}) does not support antrea-ui version ${p.shellVersion}. ` +
        `Supported versions: ${p.range}. Install a supported shell/plugin combination.`;
}

// Reports whether range is a usable compatibleAntreaUI value. validRange('') is '*' in node-semver,
// which would admit every shell, so an empty range is rejected here as well. The backend accepts a
// narrower grammar than node-semver (pkg/plugins/manifest.go), so every range it lets through
// parses here; src/testdata/compatible_antrea_ui.json pins that.
export function isValidRange(range: unknown): range is string {
    return typeof range === 'string' && range.trim() !== '' && validRange(range) !== null;
}

// Reports whether manifest's compatibleAntreaUI range admits shellVersion. satisfies() with its
// default options is the only decision: its prerelease handling is what makes a range like
// ">=1.0.0 <2.0.0" not admit "1.0.0-rc.2", and ltr()/gtr() could only say whether the
// version is numerically below or above the range, not whether the frontend or the plugin is the
// one to upgrade, so no direction is ever suggested. A range that does not parse is treated as a
// mismatch, though the backend already rejects those.
export function isCompatible(manifest: PluginManifest, shellVersion: string): boolean {
    const range = manifest.compatibleAntreaUI;
    return isValidRange(range) && valid(shellVersion) !== null && satisfies(shellVersion, range);
}

export async function loadPlugins(): Promise<PluginManifest[]> {
    let manifests: PluginManifest[];
    try {
        const res = await fetch('/api/v1/plugins/index.json');
        if (!res.ok) return [];
        manifests = await res.json();
    } catch (e) {
        console.error('failed to fetch plugin index', e);
        return [];
    }

    const shellVersion = config.shellVersion;
    // A version that is missing or not valid semver cannot be matched against anything: every plugin
    // would be reported as incompatible, blaming the plugin for what is a problem with this build.
    const checkCompatibility = valid(shellVersion) !== null;
    if (!checkCompatibility) {
        console.warn(
            `antrea-ui build has no valid version (VITE_ANTREA_UI_VERSION is "${shellVersion}"); ` +
            'skipping plugin compatibility checks'
        );
    }

    const loaded: PluginManifest[] = [];
    for (const manifest of manifests) {
        if (checkCompatibility && !isCompatible(manifest, shellVersion)) {
            // A pre-change backend serves no range at all; say so rather than print "undefined".
            const range = typeof manifest.compatibleAntreaUI === 'string' ? manifest.compatibleAntreaUI : '(none declared)';
            const info = { name: manifest.name, version: manifest.version, range, shellVersion };
            console.error(incompatiblePluginMessage(info));
            incompatiblePlugins.push(info);
            continue;
        }
        try {
            await import(/* @vite-ignore */ `/api/v1/plugins/${encodeURIComponent(manifest.name)}/${encodeURIComponent(manifest.entry)}`);
            loaded.push(manifest);
        } catch (e) {
            console.error(`failed to load plugin "${manifest.name}"`, e);
        }
    }
    return loaded;
}
