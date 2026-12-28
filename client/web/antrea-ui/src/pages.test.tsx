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

import type { ReactNode } from 'react';
import { act, render, waitFor } from '@testing-library/react';
import { Provider } from 'react-redux';
import { navigateTo, resetAccessSummary, SCOPE_CHANGE_EVENT, SCOPE_CHOSEN_EVENT } from '@antrea/ui-components';
import type { AccessSummary } from '@antrea/ui-components';
import { setAuthenticated, setupStore } from './store';
import { Link, MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router';
import {
    FlowsRedirect, FlowVisibilityPage, HomeRedirect, OverviewPage, PluginPage, SummaryPage, SupportBundlePage, TraceflowPage,
} from './pages';
import { getLastScope } from './lastScope';
import { pluginNamespaceScope } from './pluginScope';
import type { LandingPageTab } from './plugins';
import { AccessProvider } from './access';

// AntreaSummaryPage is a Lit web component with its own shadow DOM; we only need
// its host element here to dispatch the antrea-session-expired event.

// jsdom does not implement cross-document navigation; record the logout redirect issued by
// useLogout() instead.
vi.mock('../../antrea-ui-components/src/lib/navigation.js', () => ({ navigateTo: vi.fn() }));

afterEach(() => {
    vi.unstubAllGlobals();
    // accessSummary() memoizes its result across calls; without this, the second
    // "FlowVisibilityPage — route guard" test below would reuse the first one's cached (denied)
    // summary instead of fetching the one it stubs.
    resetAccessSummary();
});

describe('useLitPage — antrea-session-expired', () => {
    // There is no probe-then-retry any more. Credential refresh happens server-side, and the
    // backend has already attempted the only refresh that exists, so a 401 is authoritative:
    // the session is gone and the user has to log in again.
    test('logs the user out immediately, without probing the backend first', async () => {
        const store = setupStore({ session: 'authenticated' });
        const fetchMock = vi.fn(async (url: string) => {
            throw new Error(`unexpected fetch to ${url}`);
        });
        vi.stubGlobal('fetch', fetchMock);
        vi.mocked(navigateTo).mockClear();

        render(<Provider store={store}><AccessProvider><SummaryPage /></AccessProvider></Provider>);
        // The access summary fetch fails (fetchMock throws for every URL) and fails open,
        // so the page renders once that resolves.
        await waitFor(() => expect(document.querySelector('antrea-summary-page')).not.toBeNull());
        const el = document.querySelector('antrea-summary-page')!;

        await act(async () => {
            el.dispatchEvent(new CustomEvent('antrea-session-expired'));
        });

        await waitFor(() => expect(store.getState().session).toBe('anonymous'));
        expect(navigateTo).toHaveBeenCalledTimes(1);
        const redirect = vi.mocked(navigateTo).mock.calls[0][0];
        expect(redirect).toContain('/auth/logout?');
        // The message is nested inside the redirect_url parameter, hence double-encoded.
        expect(decodeURIComponent(redirect)).toContain('session+has+expired');
        // No /auth/* round-trip: the old code tried a token refresh here first.
        expect(fetchMock.mock.calls.filter(([url]) => url.startsWith('/auth/'))).toHaveLength(0);
    });
});

// The route guard, as opposed to the nav entry. nav.test.tsx covers the entry, but the route is
// the actual enforcement point: a user who bookmarked /flows/list or typed it never goes near the
// nav. This uses the real gate through AccessProvider, so it also pins that the page and the nav
// read the same rule rather than two that happen to agree today.
describe('FlowVisibilityPage — route guard', () => {
    function summaryWith(overrides: Partial<AccessSummary> = {}): AccessSummary {
        return {
            username: 'alice',
            groups: [],
            clusterAdmin: false,
            rules: { resourceRules: [], nonResourceRules: [], incomplete: false },
            namespaces: [],
            ...overrides,
        };
    }

    function renderPage(summary: AccessSummary) {
        vi.stubGlobal('fetch', vi.fn(async () =>
            new Response(JSON.stringify(summary), { status: 200 })));
        const store = setupStore({ session: 'authenticated' });
        return render(
            <Provider store={store}>
                <AccessProvider>
                    <MemoryRouter>
                        <FlowVisibilityPage view="list" />
                    </MemoryRouter>
                </AccessProvider>
            </Provider>,
        );
    }

    test('renders the permission panel, and never the page, for a denied user', async () => {
        renderPage(summaryWith());
        await waitFor(() => expect(document.querySelector('antrea-alert')).not.toBeNull());
        expect(document.querySelector('antrea-alert')!.textContent)
            .toContain('You do not have permission to view this page');
        // The point of the guard: the Lit element is never constructed, so it never opens the
        // stream. Asserting the panel alone would pass with both rendered.
        expect(document.querySelector('antrea-flow-visibility-page')).toBeNull();
    });

    // The gate reads the cluster-scoped summary alone, so a RoleBinding is enough to show the page;
    // whether the user holds flows in that namespace is the Flow Aggregator's to say.
    test('renders the page for a user named in a RoleBinding', async () => {
        renderPage(summaryWith({ namespaces: ['team-a'] }));
        await waitFor(() => expect(document.querySelector('antrea-flow-visibility-page')).not.toBeNull());
        expect(document.querySelector('antrea-alert')).toBeNull();
    });

    test('renders the page for a user granted the flows watch gate', async () => {
        renderPage(summaryWith({
            rules: { resourceRules: [{ apiGroups: ['observability.antrea.io'], resources: ['flows'], verbs: ['watch'] }], nonResourceRules: [], incomplete: false },
        }));
        await waitFor(() => expect(document.querySelector('antrea-flow-visibility-page')).not.toBeNull());
        expect(document.querySelector('antrea-alert')).toBeNull();
    });
});

describe('FlowVisibilityPage — flow sources', () => {
    const grant: AccessSummary = {
        username: 'alice', groups: [], clusterAdmin: true, namespaces: [],
        rules: { resourceRules: [], nonResourceRules: [], incomplete: false },
    };

    function renderWithSources(flowSources: { name: string, capabilities: string[] }[]) {
        const fetchMock = vi.fn(async (url: string) => new Response(JSON.stringify(
            url.endsWith('/api/v1/settings') ? { version: 'v', auth: {}, features: { flowSources } } : grant), { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);
        const store = setupStore({ session: 'authenticated' });
        render(<Provider store={store}><AccessProvider><MemoryRouter><FlowVisibilityPage view="list" /></MemoryRouter></AccessProvider></Provider>);
        return fetchMock;
    }

    test.each([
        { name: 'no source', sources: [] },
        { name: 'only list sources', sources: [{ name: 'hist', capabilities: ['list'] }] },
    ])('does not mount the page with $name', async ({ sources }) => {
        renderWithSources(sources);
        await waitFor(() => expect(document.querySelector('antrea-alert')).not.toBeNull());
        expect(document.querySelector('antrea-alert')!.textContent).toContain('Flow visibility is not available');
        expect(document.querySelector('antrea-flow-visibility-page')).toBeNull();
    });

    test('mounts the page when a source can watch', async () => {
        renderWithSources([{ name: 'hist', capabilities: ['list'] }, { name: 'fa', capabilities: ['watch'] }]);
        await waitFor(() => expect(document.querySelector('antrea-flow-visibility-page')).not.toBeNull());
    });
});

test('the Traceflow route submits a trace and renders the redesigned result', async () => {
    const summary: AccessSummary = {
        username: 'alice',
        groups: [],
        clusterAdmin: false,
        namespaces: [],
        rules: {
            resourceRules: [{ apiGroups: ['crd.antrea.io'], resources: ['traceflows'], verbs: ['create', 'get', 'delete'] }],
            nonResourceRules: [],
            incomplete: false,
        },
    };
    const location = '/api/v1/traceflow/tf-test';
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/access-summary')) return Response.json(summary);
        if (url === '/api/v1/traceflow' && init?.method === 'POST') {
            return new Response(null, { status: 202, headers: { location } });
        }
        if (url === location + '/status') {
            const response = Response.json({
                status: {
                    phase: 'Succeeded',
                    results: [{ node: 'worker-a', observations: [
                        { component: 'SpoofGuard', action: 'Forwarded' },
                        { component: 'Forwarding', action: 'Delivered' },
                    ] }],
                },
            });
            Object.defineProperty(response, 'url', { value: location + '/result' });
            return response;
        }
        if (url === location && init?.method === 'DELETE') return new Response(null, { status: 200 });
        throw new Error(`Unexpected request to ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const store = setupStore({ session: 'authenticated' });
    render(
        <Provider store={store}>
            <AccessProvider>
                <MemoryRouter initialEntries={['/traceflow']}>
                    <Routes><Route path="/traceflow" element={<TraceflowPage />} /></Routes>
                </MemoryRouter>
            </AccessProvider>
        </Provider>,
    );

    const form = await waitFor(() => {
        const form = document.querySelector('antrea-traceflow-page')?.shadowRoot?.querySelector('form');
        if (!form) throw new Error('Traceflow form did not mount');
        return form;
    });
    expect(form.querySelector('h2')?.textContent).toBe('Packet Information');
    for (const [id, pod] of [['src', 'frontend'], ['dst', 'checkout']]) {
        const input = form.querySelector<HTMLInputElement>(`#${id}`)!;
        input.value = pod;
        input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    form.requestSubmit();

    const root = document.querySelector('antrea-traceflow-page')!.shadowRoot!;
    await waitFor(() => expect(root.querySelector('svg.topology')).not.toBeNull());
    expect(root.querySelector('tbody')?.textContent).toContain('Delivered');
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(JSON.parse(post![1]!.body as string).spec).toMatchObject({
        source: { namespace: 'default', pod: 'frontend' },
        destination: { namespace: 'default', pod: 'checkout' },
    });
    expect(fetchMock.mock.calls.some(([url, init]) => url === location && init?.method === 'DELETE')).toBe(true);
});

describe('SupportBundlePage — route guard', () => {
    test.each([
        { verbs: ['list'], allowed: true },
        { verbs: ['get', 'create', 'delete'], allowed: false },
    ])('requires list before mounting the page: $verbs', async ({ verbs, allowed }) => {
        const summary: AccessSummary = {
            username: 'alice', groups: [], clusterAdmin: false, namespaces: [],
            rules: {
                resourceRules: [{ apiGroups: ['ui.antrea.io'], resources: ['supportbundles'], verbs }],
                nonResourceRules: [], incomplete: false,
            },
        };
        const fetchMock = vi.fn(async (url: string) => new Response(JSON.stringify(
            url.endsWith('/access-summary') ? summary : { items: [] }), { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);
        const store = setupStore({ session: 'authenticated' });
        render(<Provider store={store}><AccessProvider><SupportBundlePage /></AccessProvider></Provider>);
        // No mount or bundle request before the access summary settles.
        expect(document.querySelector('antrea-support-bundle-page')).toBeNull();
        await waitFor(() => expect(!!document.querySelector('antrea-support-bundle-page, antrea-alert')).toBe(true));
        expect(!!document.querySelector('antrea-support-bundle-page')).toBe(allowed);
        expect(!!document.querySelector('antrea-alert')).toBe(!allowed);
        expect(fetchMock.mock.calls.some(([url]) => url.endsWith('/supportbundle'))).toBe(allowed);
    });
});

// The Overview landing page: the shell renders the welcome title and the tab strip, and mounts
// the Lit element for the active tab. The tiles themselves are covered by antrea-overview-page's
// own tests; what is pinned here is what this component decides.
describe('OverviewPage', () => {
    // Defined once for the file: a custom element name cannot be registered twice.
    class PluginTabElement extends HTMLElement { locationSearch: string | undefined = undefined; }
    customElements.define('antrea-test-security-tab', PluginTabElement);

    const pluginTabs: LandingPageTab[] = [
        { id: 'security', label: 'Security', tag: 'antrea-test-security-tab' },
    ];
    const listPods = {
        apiGroups: [''], resources: ['pods'], verbs: ['list'],
    };
    const granted: AccessSummary = {
        username: 'alice', groups: [], clusterAdmin: false, namespaces: [],
        rules: { resourceRules: [listPods], nonResourceRules: [], incomplete: false },
    };
    const denied: AccessSummary = { ...granted, rules: { resourceRules: [], nonResourceRules: [], incomplete: false } };

    function LocationProbe() {
        const { pathname, search } = useLocation();
        return <div data-testid="location">{pathname + search}</div>;
    }

    function renderOverview(opts: {
        summary?: AccessSummary; entry?: string; tabs?: LandingPageTab[]; username?: string; mode?: 'admin' | 'oidc';
    } = {}) {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
            new Response(JSON.stringify(opts.summary ?? granted), { status: 200 })));
        const store = setupStore({ session: 'authenticated' });
        if (opts.username) store.dispatch(setAuthenticated({ authenticated: true, username: opts.username, mode: opts.mode }));
        render(
            <Provider store={store}>
                <AccessProvider>
                    <MemoryRouter initialEntries={[opts.entry ?? '/overview']}>
                        <LocationProbe />
                        <Routes>
                            <Route path="/" element={<HomeRedirect pluginTabs={opts.tabs} />} />
                            <Route path="/overview" element={<OverviewPage pluginTabs={opts.tabs} />} />
                        </Routes>
                    </MemoryRouter>
                </AccessProvider>
            </Provider>,
        );
        return store;
    }

    const tabLabels = () => Array.from(document.querySelectorAll('.tab-bar-item')).map(b => b.textContent);
    const activeTab = () => document.querySelector('.tab-bar-item.active')?.textContent;
    const location = () => document.querySelector('[data-testid="location"]')?.textContent;

    describe('route guard', () => {
        test.each(['/', '/overview', '/overview?tab=traffic-inventory', '/overview?tab=admin'])(
            'shows only permitted plugin tabs without inventory access at %s', async entry => {
                const admin = { id: 'admin', label: 'Admin', tag: 'admin-page', access: [{ clusterAdmin: true }] };
                const reports = { id: 'reports', label: 'Reports', tag: 'reports-page' };
                renderOverview({ summary: denied, entry, tabs: [admin, reports] });
                await waitFor(() => expect(activeTab()).toBe('Reports'));
                expect(tabLabels()).toEqual(['Reports']);
                expect(document.querySelector('antrea-overview-page')).toBeNull();
                expect(document.querySelector(reports.tag)).not.toBeNull();
            });

        test('renders the permission panel, and never the page, for a user with nothing to see', async () => {
            renderOverview({ summary: denied });
            await waitFor(() => expect(document.querySelector('antrea-alert')).not.toBeNull());
            expect(document.querySelector('antrea-alert')!.textContent)
                .toContain('You do not have permission to view this page');
            expect(document.querySelector('antrea-overview-page')).toBeNull();
            expect(document.querySelector('.tab-bar')).toBeNull();
        });

        test('renders the page for a user who may list something it counts', async () => {
            renderOverview();
            await waitFor(() => expect(document.querySelector('antrea-overview-page')).not.toBeNull());
            expect(document.querySelector('antrea-alert')).toBeNull();
        });

        // The case canViewOverview exists for: summary.namespaces is ["*"], which says nothing
        // about RoleBindings.
        test('renders the page for a user who may only list namespaces', async () => {
            renderOverview({
                summary: {
                    ...denied, namespaces: ['*'],
                    rules: {
                        resourceRules: [{ apiGroups: [''], resources: ['namespaces'], verbs: ['list'] }],
                        nonResourceRules: [], incomplete: false,
                    },
                },
            });
            await waitFor(() => expect(document.querySelector('antrea-overview-page')).not.toBeNull());
        });
    });

    describe('welcome', () => {
        test('greets by the name the header shows', async () => {
            renderOverview({ username: 'alice', mode: 'oidc' });
            await waitFor(() => expect(document.querySelector('.page-title')).not.toBeNull());
            expect(document.querySelector('.page-title')!.textContent).toBe('Welcome, alice');
        });

        // Not the raw Kubernetes username, which for a Service Account is the whole
        // system:serviceaccount:<namespace>:<name>.
        test('uses the friendly form of a Service Account identity', async () => {
            renderOverview({ username: 'system:serviceaccount:team-a:bot', mode: 'oidc' });
            await waitFor(() => expect(document.querySelector('.page-title')).not.toBeNull());
            expect(document.querySelector('.page-title')!.textContent).toBe('Welcome, team-a:bot');
        });

        test('greets without a name when the session has none', async () => {
            renderOverview();
            await waitFor(() => expect(document.querySelector('.page-title')).not.toBeNull());
            expect(document.querySelector('.page-title')!.textContent).toBe('Welcome');
        });
    });

    describe('tab strip', () => {
        test('shows the built-in tab alone when no plugin registered one', async () => {
            renderOverview();
            await waitFor(() => expect(tabLabels()).toEqual(['Inventory & Events']));
            expect(activeTab()).toBe('Inventory & Events');
            expect(document.querySelector('antrea-overview-page')).not.toBeNull();
        });

        test('lists a plugin tab after the built-in one', async () => {
            renderOverview({ tabs: pluginTabs });
            await waitFor(() => expect(tabLabels()).toEqual(['Inventory & Events', 'Security']));
        });

        test('selects a tab through ?tab=, mounting the plugin tab\'s element instead of the built-in page', async () => {
            renderOverview({ tabs: pluginTabs, entry: '/overview?tab=security' });
            await waitFor(() => expect(document.querySelector('antrea-test-security-tab')).not.toBeNull());
            expect(activeTab()).toBe('Security');
            expect(document.querySelector('antrea-overview-page')).toBeNull();
        });

        test('hands the plugin tab the query string, as it does the built-in page', async () => {
            renderOverview({ tabs: pluginTabs, entry: '/overview?tab=security&namespace=ns-a' });
            await waitFor(() => expect(document.querySelector('antrea-test-security-tab')).not.toBeNull());
            const el = document.querySelector('antrea-test-security-tab') as PluginTabElement;
            expect(el.locationSearch).toBe('?tab=security&namespace=ns-a');
        });

        test.each([
            { verdict: 'allowed', inherited: false },
            { verdict: 'denied', inherited: false },
            { verdict: 'unknown', inherited: false },
            { verdict: 'denied', inherited: true },
        ] as const)('uses declared resources for a $verdict verdict (inherited = $inherited)', async ({ verdict, inherited }) => {
            const form = (verdict === 'denied' ? 'anyOf' : 'headless') as 'anyOf' | 'headless';
            class PickerTabElement extends HTMLElement {
                private readonly scope = document.createElement('antrea-namespace-scope');
                constructor() {
                    super();
                    this.attachShadow({ mode: 'open' }).appendChild(this.scope);
                }
                set locationSearch(search: string) { this.scope.locationSearch = search; }
                get picker() { return this.scope; }
            }
            const tag = `antrea-test-picker-tab-${verdict}-${inherited}`;
            customElements.define(tag, PickerTabElement);
            const access: AccessSummary = {
                ...granted, namespaces: ['ns-a'],
                rules: {
                    resourceRules: verdict === 'allowed' ? [listPods] : [],
                    nonResourceRules: [], incomplete: verdict === 'unknown',
                },
            };
            const pods = [{ group: '', resource: 'pods', verb: 'list' }];
            const tab: LandingPageTab = {
                id: 'picker', label: 'Picker', tag,
                access: [
                    // A path tab can declare scope itself and inherit resources from its route.
                    ...(inherited ? [{ namespaceScope: true }] : []),
                    { namespaceScope: true, resources: form === 'anyOf' ? { anyOf: pods } : pods },
                ],
            };
            renderOverview({ summary: access, tabs: [tab], entry: '/overview?tab=picker' });
            await waitFor(() => expect(document.querySelector(tag)).not.toBeNull());
            const page = document.querySelector(tag) as PickerTabElement;
            await waitFor(() => expect(page.picker.scope?.access?.clusterWide).toBe(verdict));
            expect(page.picker.scope?.scope).toEqual(verdict === 'allowed' ? { kind: 'all' } : { kind: 'namespace', namespace: 'ns-a' });
            expect(page.picker.scope?.offerAll).toBe(verdict !== 'denied');
        });

        test('falls back to the built-in tab for an id nothing registered', async () => {
            renderOverview({ tabs: pluginTabs, entry: '/overview?tab=nope' });
            await waitFor(() => expect(document.querySelector('antrea-overview-page')).not.toBeNull());
            expect(activeTab()).toBe('Inventory & Events');
            expect(document.querySelector('antrea-test-security-tab')).toBeNull();
        });

        test('clicking a tab records it in the URL, and the built-in tab clears it', async () => {
            renderOverview({ tabs: pluginTabs });
            await waitFor(() => expect(tabLabels()).toHaveLength(2));

            await act(async () => {
                (document.querySelectorAll('.tab-bar-item')[1] as HTMLElement).click();
            });
            await waitFor(() => expect(location()).toBe('/overview?tab=security'));
            expect(document.querySelector('antrea-test-security-tab')).not.toBeNull();

            await act(async () => {
                (document.querySelectorAll('.tab-bar-item')[0] as HTMLElement).click();
            });
            await waitFor(() => expect(location()).toBe('/overview'));
            expect(document.querySelector('antrea-overview-page')).not.toBeNull();
        });
    });

    describe('gated plugin tabs', () => {
        const gatedTabs: LandingPageTab[] = [
            ...pluginTabs,
            { id: 'admin', label: 'Admin', tag: 'antrea-test-admin-tab', access: [{ clusterAdmin: true }] },
        ];

        test('a tab the user does not meet is left out, and ?tab= naming it falls back to the built-in tab', async () => {
            renderOverview({ tabs: gatedTabs, entry: '/overview?tab=admin' });
            await waitFor(() => expect(tabLabels()).toEqual(['Inventory & Events', 'Security']));
            expect(activeTab()).toBe('Inventory & Events');
            expect(document.querySelector('antrea-test-admin-tab')).toBeNull();
        });

        test('a tab the user meets is listed', async () => {
            renderOverview({ tabs: gatedTabs, summary: { ...granted, clusterAdmin: true }, entry: '/overview?tab=admin' });
            await waitFor(() => expect(tabLabels()).toEqual(['Inventory & Events', 'Security', 'Admin']));
            expect(activeTab()).toBe('Admin');
        });
    });

    describe('scope in the URL', () => {
        test('the page is handed the query string of the location', async () => {
            renderOverview({ entry: '/overview?namespace=ns-a' });
            await waitFor(() => expect(document.querySelector('antrea-overview-page')).not.toBeNull());
            const el = document.querySelector('antrea-overview-page') as HTMLElement & { locationSearch?: string };
            expect(el.locationSearch).toBe('?namespace=ns-a');
        });

        test('the router adopts the query string the page announces', async () => {
            renderOverview();
            await waitFor(() => expect(document.querySelector('antrea-overview-page')).not.toBeNull());

            await act(async () => {
                document.querySelector('antrea-overview-page')!.dispatchEvent(new CustomEvent(SCOPE_CHANGE_EVENT, {
                    detail: { search: '?namespace=ns-a' }, bubbles: true, composed: true,
                }));
            });

            await waitFor(() => expect(location()).toBe('/overview?namespace=ns-a'));
        });

        test('a scope the page takes is remembered as the last scope chosen', async () => {
            sessionStorage.clear();
            renderOverview({ username: 'alice' });
            await waitFor(() => expect(document.querySelector('antrea-overview-page')).not.toBeNull());

            await act(async () => {
                document.querySelector('antrea-overview-page')!.dispatchEvent(new CustomEvent(SCOPE_CHOSEN_EVENT, {
                    detail: { scope: 'ns-a' }, bubbles: true, composed: true,
                }));
            });

            expect(getLastScope('alice')).toBe('ns-a');
        });

        // The scope belongs to the page, not to a tab.
        test('switching tabs keeps the scope', async () => {
            renderOverview({ tabs: pluginTabs, entry: '/overview?namespace=ns-a' });
            await waitFor(() => expect(tabLabels()).toHaveLength(2));

            await act(async () => {
                (document.querySelectorAll('.tab-bar-item')[1] as HTMLElement).click();
            });
            await waitFor(() => expect(location()).toBe('/overview?namespace=ns-a&tab=security'));

            await act(async () => {
                (document.querySelectorAll('.tab-bar-item')[0] as HTMLElement).click();
            });
            await waitFor(() => expect(location()).toBe('/overview?namespace=ns-a'));
        });
    });

    // A plugin's tab is a page like any other: a 401 inside it means the session is gone, and the
    // shell logs the user out the way it does for the built-in pages.
    test('a plugin tab\'s element can end the session', async () => {
        vi.mocked(navigateTo).mockClear();
        const store = renderOverview({ tabs: pluginTabs, entry: '/overview?tab=security' });
        await waitFor(() => expect(document.querySelector('antrea-test-security-tab')).not.toBeNull());

        await act(async () => {
            document.querySelector('antrea-test-security-tab')!
                .dispatchEvent(new CustomEvent('antrea-session-expired'));
        });

        await waitFor(() => expect(store.getState().session).toBe('anonymous'));
        expect(navigateTo).toHaveBeenCalledTimes(1);
    });
});

// The flow page keeps its scope in the query string (?namespace=) and rewrites it itself, which no
// router is told about. The host adopts it on the page's own event, so that what the sidebar links
// carry between the two sub-pages is the scope in force and not the one the page loaded with.
describe('FlowVisibilityPage — scope in the URL', () => {
    function LocationProbe() {
        const { pathname, search } = useLocation();
        return <div data-testid="location">{pathname + search}</div>;
    }

    test('the router adopts the query string the page announces', async () => {
        const store = setupStore({ session: 'authenticated' });
        // Every fetch fails, so the access answer fails open and the page renders.
        vi.stubGlobal('fetch', vi.fn(async (url: string) => {
            throw new Error(`unexpected fetch to ${url}`);
        }));

        render(
            <Provider store={store}>
                <AccessProvider>
                    <MemoryRouter initialEntries={['/flows/list']}>
                        <LocationProbe />
                        <Routes>
                            <Route path="/flows/list" element={<FlowVisibilityPage view="list" />} />
                        </Routes>
                    </MemoryRouter>
                </AccessProvider>
            </Provider>,
        );
        await waitFor(() => expect(document.querySelector('antrea-flow-visibility-page')).not.toBeNull());
        const el = document.querySelector('antrea-flow-visibility-page')!;
        expect(document.querySelector('[data-testid="location"]')?.textContent).toBe('/flows/list');

        await act(async () => {
            el.dispatchEvent(new CustomEvent(SCOPE_CHANGE_EVENT, {
                detail: { search: '?namespace=ns-a' }, bubbles: true, composed: true,
            }));
        });

        await waitFor(() => expect(document.querySelector('[data-testid="location"]')?.textContent)
                        .toBe('/flows/list?namespace=ns-a'));
    });

    function renderFlowPage(initialEntry: string, probe?: ReactNode) {
        const store = setupStore({ session: 'authenticated', sessionInfo: { authenticated: true, username: 'alice' } });
        vi.stubGlobal('fetch', vi.fn(async (url: string) => {
            throw new Error(`unexpected fetch to ${url}`);
        }));
        render(
            <Provider store={store}>
                <AccessProvider>
                    <MemoryRouter initialEntries={[initialEntry]}>
                        <LocationProbe />
                        {probe}
                        <Routes>
                            <Route path="/flows/list" element={<FlowVisibilityPage view="list" />} />
                            <Route path="/flows/map" element={<FlowVisibilityPage view="map" />} />
                        </Routes>
                    </MemoryRouter>
                </AccessProvider>
            </Provider>,
        );
    }

    // Switching Flow List and Service Map does not remount the page, so it has to be handed the
    // location to follow Back and Forward.
    test('the page is handed the query string of the location', async () => {
        function Go() {
            const navigate = useNavigate();
            return <button data-testid="go" onClick={() => navigate('/flows/map?namespace=ns-b')} />;
        }
        renderFlowPage('/flows/list?namespace=ns-a', <Go />);
        await waitFor(() => expect(document.querySelector('antrea-flow-visibility-page')).not.toBeNull());
        const el = document.querySelector('antrea-flow-visibility-page') as HTMLElement & { locationSearch?: string };
        expect(el.locationSearch).toBe('?namespace=ns-a');

        await act(async () => { (document.querySelector('[data-testid="go"]') as HTMLElement).click(); });

        await waitFor(() => expect(el.locationSearch).toBe('?namespace=ns-b'));
    });

    test('a scope the page takes is remembered as the last scope chosen', async () => {
        sessionStorage.clear();
        renderFlowPage('/flows/list');
        await waitFor(() => expect(document.querySelector('antrea-flow-visibility-page')).not.toBeNull());
        const el = document.querySelector('antrea-flow-visibility-page')!;

        await act(async () => {
            el.dispatchEvent(new CustomEvent(SCOPE_CHOSEN_EVENT, {
                detail: { scope: 'ns-a' }, bubbles: true, composed: true,
            }));
        });

        expect(getLastScope('alice')).toBe('ns-a');
        expect(getLastScope('bob')).toBeNull();
    });
});

// "/flows" lands on the default sub-page with its query string, where the scope lives.
describe('FlowsRedirect', () => {
    test('keeps the query string', async () => {
        function LocationProbe() {
            const { pathname, search } = useLocation();
            return <div data-testid="location">{pathname + search}</div>;
        }
        render(
            <MemoryRouter initialEntries={['/flows?namespace=dev']}>
                <LocationProbe />
                <Routes>
                    <Route path="/flows" element={<FlowsRedirect />} />
                    <Route path="/flows/list" element={<div>list</div>} />
                </Routes>
            </MemoryRouter>,
        );
        await waitFor(() => expect(document.querySelector('[data-testid="location"]')?.textContent)
            .toBe('/flows/list?namespace=dev'));
    });
});

describe('PluginPage', () => {
    class AdminPageElement extends HTMLElement {}
    customElements.define('antrea-test-admin-page', AdminPageElement);

    const summary = (clusterAdmin: boolean): AccessSummary => ({
        username: 'alice', groups: [], clusterAdmin, namespaces: [],
        rules: { resourceRules: [], nonResourceRules: [], incomplete: false },
    });

    function renderPluginPage(clusterAdmin: boolean, access = [{ clusterAdmin: true }]) {
        resetAccessSummary();
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(summary(clusterAdmin)), { status: 200 })));
        render(
            <Provider store={setupStore({ session: 'authenticated' })}>
                <AccessProvider>
                    <MemoryRouter>
                        <PluginPage tag="antrea-test-admin-page" access={access} />
                    </MemoryRouter>
                </AccessProvider>
            </Provider>,
        );
    }

    afterEach(() => {
        vi.unstubAllGlobals();
        resetAccessSummary();
    });

    class AwarePageElement extends HTMLElement { locationSearch: string | undefined = undefined; }
    customElements.define('antrea-test-aware-page', AwarePageElement);

    class HeadlessPageElement extends HTMLElement {
        readonly scope = pluginNamespaceScope.create({ target: this });
        set locationSearch(search: string) { this.scope.setLocationSearch(search); }
        disconnectedCallback() { this.scope.dispose(); }
    }
    customElements.define('antrea-test-headless-page', HeadlessPageElement);

    test('remembers synchronous headless scope reports during navigation and Back/Forward', async () => {
        sessionStorage.clear();
        const access = { ...summary(false), namespaces: ['ns-a', 'ns-b'] };
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(access), { status: 200 })));
        function Navigation() {
            const navigate = useNavigate();
            return <>
                <Link to="/plugin/headless?namespace=ns-b&x=2">Next namespace</Link>
                <button onClick={() => navigate(-1)}>Back</button>
                <button onClick={() => navigate(1)}>Forward</button>
            </>;
        }
        const view = render(
            <Provider store={setupStore({ session: 'authenticated' })}>
                <AccessProvider>
                    <MemoryRouter initialEntries={['/plugin/headless?namespace=ns-a&x=1']}>
                        <Navigation />
                        <PluginPage tag="antrea-test-headless-page" access={[{ namespaceScope: true }]} />
                    </MemoryRouter>
                </AccessProvider>
            </Provider>,
        );
        await waitFor(() => expect(getLastScope('alice')).toBe('ns-a'));
        const page = document.querySelector('antrea-test-headless-page') as HeadlessPageElement;

        await act(async () => { view.getByText('Next namespace').click(); });
        expect(page.scope.state().scope).toEqual({ kind: 'namespace', namespace: 'ns-b' });
        expect(getLastScope('alice')).toBe('ns-b');

        await act(async () => { view.getByText('Back').click(); });
        expect(page.scope.state().scope).toEqual({ kind: 'namespace', namespace: 'ns-a' });
        expect(getLastScope('alice')).toBe('ns-a');

        await act(async () => { view.getByText('Forward').click(); });
        expect(page.scope.state().scope).toEqual({ kind: 'namespace', namespace: 'ns-b' });
        expect(getLastScope('alice')).toBe('ns-b');
        expect(document.querySelector('antrea-test-headless-page')).toBe(page);
    });

    test.each([false, true])('a Namespace-aware page receives the query and reports scope with clusterAdmin: %s', async (clusterAdmin) => {
        sessionStorage.clear();
        resetAccessSummary();
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(summary(clusterAdmin)), { status: 200 })));
        function LocationProbe() {
            const { pathname, search } = useLocation();
            return <div data-testid="location">{pathname + search}</div>;
        }
        render(
            <Provider store={setupStore({ session: 'authenticated' })}>
                <AccessProvider>
                    <MemoryRouter initialEntries={['/plugin/aware?namespace=ns-a']}>
                        <LocationProbe />
                        <PluginPage tag="antrea-test-aware-page" access={[{ namespaceScope: true, clusterAdmin }]} />
                    </MemoryRouter>
                </AccessProvider>
            </Provider>,
        );
        await waitFor(() => expect(document.querySelector('antrea-test-aware-page')).not.toBeNull());
        const el = document.querySelector('antrea-test-aware-page') as AwarePageElement;
        expect(el.locationSearch).toBe('?namespace=ns-a');

        await act(async () => {
            el.dispatchEvent(new CustomEvent(SCOPE_CHANGE_EVENT, {
                detail: { search: '?namespace=ns-b' }, bubbles: true, composed: true,
            }));
        });
        expect(document.querySelector('[data-testid="location"]')!.textContent).toBe('/plugin/aware?namespace=ns-b');
        expect(el.locationSearch).toBe('?namespace=ns-b');

        await act(async () => {
            el.dispatchEvent(new CustomEvent(SCOPE_CHOSEN_EVENT, {
                detail: { scope: 'ns-b' }, bubbles: true, composed: true,
            }));
        });
        expect(getLastScope('alice')).toBe('ns-b');
    });

    // A plugin page that renders the host's Namespace picker in its own shadow root.
    class PickerPageElement extends HTMLElement {
        private readonly scope = document.createElement('antrea-namespace-scope');
        constructor() {
            super();
            this.attachShadow({ mode: 'open' }).appendChild(this.scope);
        }
        set locationSearch(search: string) { this.scope.locationSearch = search; }
        get picker() { return this.scope; }
    }
    customElements.define('antrea-test-picker-page', PickerPageElement);

    describe.each(['headless', 'picker'] as const)('%s route permissions', kind => {
        test.each(['allowed', 'denied', 'unknown'] as const)('uses the route declaration for a %s verdict when resources are omitted', async verdict => {
            const access = {
                ...summary(false), namespaces: ['ns-a'],
                rules: {
                    resourceRules: verdict === 'allowed'
                        ? [{ apiGroups: [''], resources: ['pods'], verbs: ['list'] }] : [],
                    nonResourceRules: [], incomplete: verdict === 'unknown',
                },
            };
            vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(access), { status: 200 })));
            const pods = [{ group: '', resource: 'pods', verb: 'list' }];
            const resources = kind === 'headless' ? pods : { anyOf: pods };
            const tag = `antrea-test-${kind}-page`;
            render(
                <Provider store={setupStore({ session: 'authenticated' })}>
                    <AccessProvider>
                        <MemoryRouter initialEntries={['/plugin/pods']}>
                            <PluginPage tag={tag} access={[{ namespaceScope: true, resources }]} />
                        </MemoryRouter>
                    </AccessProvider>
                </Provider>,
            );
            await waitFor(() => expect(document.querySelector(tag)).not.toBeNull());
            const page = document.querySelector(tag) as HeadlessPageElement | PickerPageElement;
            const state = () => page instanceof HeadlessPageElement ? page.scope.state() : page.picker.scope;
            await waitFor(() => expect(state()?.access?.clusterWide).toBe(verdict));
            expect(state()?.scope).toEqual(verdict === 'allowed' ? { kind: 'all' } : { kind: 'namespace', namespace: 'ns-a' });
            expect(state()?.offerAll).toBe(verdict !== 'denied');
        });
    });

    test('only a Namespace-aware plugin page can change the route and last scope through the picker', async () => {
        sessionStorage.clear();
        resetAccessSummary();
        const summaryWithNamespaces = { ...summary(false), namespaces: ['ns-a', 'ns-b'] };
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(summaryWithNamespaces), { status: 200 })));
        function LocationProbe() {
            const { pathname, search } = useLocation();
            return <div data-testid="location">{pathname + search}</div>;
        }
        render(
            <Provider store={setupStore({ session: 'authenticated' })}>
                <AccessProvider>
                    <MemoryRouter initialEntries={['/plugin/picker?namespace=ns-a&x=1']}>
                        <LocationProbe />
                        <Routes>
                            <Route path="/plugin/picker" element={<>
                                <Link to="/plugin/plain?x=2">Plain plugin</Link>
                                <PluginPage tag="antrea-test-picker-page" access={[{ namespaceScope: true, clusterAdmin: false }]} />
                            </>} />
                            <Route path="/plugin/plain" element={<PluginPage tag="antrea-test-picker-page" />} />
                        </Routes>
                    </MemoryRouter>
                </AccessProvider>
            </Provider>,
        );
        await waitFor(() => expect(document.querySelector('antrea-test-picker-page')).not.toBeNull());
        const page = document.querySelector('antrea-test-picker-page') as PickerPageElement;
        // The scope the URL carries is remembered, without the plugin forwarding anything.
        await waitFor(() => expect(getLastScope('alice')).toBe('ns-a'));
        await waitFor(() => expect(page.picker.scope?.access).not.toBeNull());

        // A pick moves the router (and so the sidebar's links), keeping the rest of the query.
        await act(async () => {
            page.picker.shadowRoot!.querySelector('antrea-namespace-picker')!.dispatchEvent(
                new CustomEvent('antrea-scope-select', { detail: { value: 'ns-b', typed: false } }));
        });
        expect(document.querySelector('[data-testid="location"]')!.textContent).toBe('/plugin/picker?namespace=ns-b&x=1');
        expect(getLastScope('alice')).toBe('ns-b');
        expect(page.picker.scope?.scope).toEqual({ kind: 'namespace', namespace: 'ns-b' });

        await act(async () => { document.querySelector<HTMLAnchorElement>('a[href="/plugin/plain?x=2"]')!.click(); });
        const plain = document.querySelector('antrea-test-picker-page') as PickerPageElement;
        await waitFor(() => expect(plain.picker.scope?.access?.candidates).toEqual(['ns-a', 'ns-b']));
        await act(async () => {
            plain.picker.shadowRoot!.querySelector('antrea-namespace-picker')!.dispatchEvent(
                new CustomEvent('antrea-scope-select', { detail: { value: 'ns-a', typed: false } }));
        });
        expect(document.querySelector('[data-testid="location"]')!.textContent).toBe('/plugin/plain?x=2');
        expect(getLastScope('alice')).toBe('ns-b');
    });

    test('a picker on a plain plugin route can still report an expired session', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 401 })));
        const store = setupStore({ session: 'authenticated' });
        render(
            <Provider store={store}>
                <AccessProvider>
                    <MemoryRouter><PluginPage tag="antrea-test-picker-page" /></MemoryRouter>
                </AccessProvider>
            </Provider>,
        );
        await waitFor(() => expect(store.getState().session).toBe('anonymous'));
    });

    test('renders the permission panel instead of a gated page for a user who does not meet it', async () => {
        renderPluginPage(false);
        await waitFor(() => expect(document.querySelector('antrea-alert')).not.toBeNull());
        expect(document.querySelector('antrea-alert')!.textContent).toContain('You do not have permission to view this page.');
        expect(document.querySelector('antrea-test-admin-page')).toBeNull();
    });

    test('renders a gated page for a user who meets it', async () => {
        renderPluginPage(true);
        await waitFor(() => expect(document.querySelector('antrea-test-admin-page')).not.toBeNull());
        expect(document.querySelector('antrea-alert')).toBeNull();
    });

    test('an ungated page renders without waiting for the access summary', () => {
        renderPluginPage(false, []);
        expect(document.querySelector('antrea-test-admin-page')).not.toBeNull();
    });
});
