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

import { act, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import NavTab from './nav';
import { setLastScope } from './lastScope';
import type { PluginSidebarEntry } from './plugins';
import type { AccessSummary } from '@antrea/ui-components';
import { useAccess } from './access';

vi.mock('./access', () => ({ useAccess: vi.fn(), useScopeUser: () => 'alice' }));
const mockUseAccess = vi.mocked(useAccess);

const podCounterEntry: PluginSidebarEntry = { label: 'Pod Counter', path: '/plugin/pod-counter' };

function summaryAllowing(rules: Partial<AccessSummary['rules']> = {}): AccessSummary {
    return {
        username: 'alice',
        groups: [],
        clusterAdmin: false,
        rules: { resourceRules: [], nonResourceRules: [], incomplete: false, ...rules },
        namespaces: [],
    };
}

describe('NavTab', () => {
    beforeEach(() => {
        mockUseAccess.mockReturnValue({ summary: null, loaded: true });
    });

    test('no plugin sidebar entries renders no extra items', () => {
        render(<NavTab pluginSidebarEntries={[]} />, { wrapper: MemoryRouter });

        expect(document.querySelector('a[href="/plugin/pod-counter"]')).toBeNull();
    });

    test('a plugin sidebar entry links to its path', () => {
        render(<NavTab pluginSidebarEntries={[podCounterEntry]} />, { wrapper: MemoryRouter });

        const link = document.querySelector('a[href="/plugin/pod-counter"]');
        expect(link).not.toBeNull();
        expect(link!.textContent).toContain('Pod Counter');
    });

    test('the plugin nav item is marked active when the current path matches', () => {
        render(
            <MemoryRouter initialEntries={['/plugin/pod-counter']}>
                <NavTab pluginSidebarEntries={[podCounterEntry]} />
            </MemoryRouter>
        );

        const link = document.querySelector('a[href="/plugin/pod-counter"]');
        // React assigns non-standard boolean props on custom (hyphenated) elements as a DOM
        // property, not a reflected attribute, so this reads the property rather than
        // hasAttribute('active').
        const navItem = link!.closest('antrea-nav-item') as unknown as { active?: boolean };
        expect(navItem.active).toBe(true);
    });

    test('the plugin nav item is not active on an unrelated path', () => {
        render(
            <MemoryRouter initialEntries={['/summary']}>
                <NavTab pluginSidebarEntries={[podCounterEntry]} />
            </MemoryRouter>
        );

        const link = document.querySelector('a[href="/plugin/pod-counter"]');
        const navItem = link!.closest('antrea-nav-item') as unknown as { active?: boolean };
        expect(navItem.active).toBeFalsy();
    });
});

describe('NavTab — Support Bundle', () => {
    test.each([
        { verbs: ['list'], visible: true },
        { verbs: ['create', 'get', 'delete'], visible: false },
        { verbs: [], visible: false },
    ])('gates the link on list: $verbs', ({ verbs, visible }) => {
        mockUseAccess.mockReturnValue({ summary: summaryAllowing({
            resourceRules: [{ apiGroups: ['ui.antrea.io'], resources: ['supportbundles'], verbs }],
        }), loaded: true });
        render(<NavTab pluginSidebarEntries={[]} />, { wrapper: MemoryRouter });
        expect(!!document.querySelector('a[href="/supportbundle"]')).toBe(visible);
    });

    test.each([true, false])('renders nested plugins when the parent grant is %j', allowed => {
        mockUseAccess.mockReturnValue({ summary: allowed ? null : summaryAllowing(), loaded: true });
        render(<NavTab pluginSidebarEntries={[
            { label: 'Extra diagnostics', path: '/plugin/diagnostics', parentPath: 'supportbundle' },
        ]} />, { wrapper: MemoryRouter });
        const child = document.querySelector('a[href="/plugin/diagnostics"]');
        expect(child).not.toBeNull();
        expect(!!child!.closest('antrea-nav-group')).toBe(allowed);
    });
});

describe('NavTab — Flow Visibility built-in nesting', () => {
    beforeEach(() => {
        mockUseAccess.mockReturnValue({ summary: null, loaded: true });
    });

    test('Flow List and Service Map render nested under Flow Visibility', () => {
        render(<NavTab pluginSidebarEntries={[]} />, { wrapper: MemoryRouter });

        // Both the Flow Visibility header itself and the nested Flow List item link to
        // /flows/list — the header IS the default sub-page's link, not a separate destination.
        const listLinks = document.querySelectorAll('a[href="/flows/list"]');
        const mapLink = document.querySelector('a[href="/flows/map"]');
        expect(listLinks).toHaveLength(2);
        expect(mapLink?.textContent).toContain('Service Map');

        const group = mapLink!.closest('antrea-nav-group');
        expect(group).not.toBeNull();
        expect(listLinks[0].closest('antrea-nav-group')).toBe(group);
        expect(listLinks[1].closest('antrea-nav-group')).toBe(group);
    });

    test('Flow Visibility group auto-expands when on the Service Map sub-page', () => {
        render(
            <MemoryRouter initialEntries={['/flows/map']}>
                <NavTab pluginSidebarEntries={[]} />
            </MemoryRouter>
        );

        const mapLink = document.querySelector('a[href="/flows/map"]');
        const group = mapLink!.closest('antrea-nav-group') as unknown as { hasActiveChild?: boolean };
        expect(group.hasActiveChild).toBe(true);

        const mapNavItem = mapLink!.closest('antrea-nav-item') as unknown as { active?: boolean };
        expect(mapNavItem.active).toBe(true);
    });
});

describe('NavTab — nested plugin entries', () => {
    beforeEach(() => {
        mockUseAccess.mockReturnValue({ summary: null, loaded: true });
    });

    test('a plugin entry nested under another plugin entry renders inside an antrea-nav-group', () => {
        const parentEntry: PluginSidebarEntry = { label: 'Parent', path: '/plugin/parent' };
        const childEntry: PluginSidebarEntry = { label: 'Child', path: '/plugin/child', parentPath: 'plugin/parent' };
        render(<NavTab pluginSidebarEntries={[parentEntry, childEntry]} />, { wrapper: MemoryRouter });

        const parentLink = document.querySelector('a[href="/plugin/parent"]');
        const childLink = document.querySelector('a[href="/plugin/child"]');
        expect(parentLink).not.toBeNull();
        expect(childLink).not.toBeNull();

        const group = childLink!.closest('antrea-nav-group');
        expect(group).not.toBeNull();
        expect(parentLink!.closest('antrea-nav-group')).toBe(group);
    });

    test('a plugin entry nested under a built-in page renders inside an antrea-nav-group', () => {
        const childEntry: PluginSidebarEntry = { label: 'Extra Flows Page', path: '/plugin/extra-flows', parentPath: 'flows' };
        render(<NavTab pluginSidebarEntries={[childEntry]} />, { wrapper: MemoryRouter });

        const flowsLink = document.querySelector('a[href="/flows/list"]');
        const childLink = document.querySelector('a[href="/plugin/extra-flows"]');
        expect(childLink!.closest('antrea-nav-group')).toBe(flowsLink!.closest('antrea-nav-group'));
    });

    test('the group auto-expands (hasActiveChild) when the current path matches a nested entry', () => {
        const childEntry: PluginSidebarEntry = { label: 'Extra Flows Page', path: '/plugin/extra-flows', parentPath: 'flows' };
        render(
            <MemoryRouter initialEntries={['/plugin/extra-flows']}>
                <NavTab pluginSidebarEntries={[childEntry]} />
            </MemoryRouter>
        );

        const childLink = document.querySelector('a[href="/plugin/extra-flows"]');
        const group = childLink!.closest('antrea-nav-group') as unknown as { hasActiveChild?: boolean };
        expect(group.hasActiveChild).toBe(true);
    });

    test('an entry with an unresolvable parentPath is dropped from the sidebar entirely, matching getPluginSidebarEntries', () => {
        // NavTab trusts its pluginSidebarEntries prop as already resolved (see plugins.ts's
        // resolveParentPaths) — an entry a caller hands it directly with a dangling parentPath
        // has no group to nest under, so it renders nothing rather than falling back to top-level.
        const orphanEntry: PluginSidebarEntry = { label: 'Orphan', path: '/plugin/orphan', parentPath: 'no-such-parent' };
        render(<NavTab pluginSidebarEntries={[orphanEntry]} />, { wrapper: MemoryRouter });

        expect(document.querySelector('a[href="/plugin/orphan"]')).toBeNull();
    });

    // Unlike the dangling-parentPath case above, "traceflow" IS a real, valid parent:
    // resolveParentPaths (plugins.ts) accepts it unconditionally, since it has no way to know
    // the current user lacks the RBAC gate for it. Rendered here, not dropped: NavTab promotes
    // it to top level instead of nesting it under a Traceflow item that itself isn't showing.
    test('an entry nested under a built-in page gated off for this user renders at top level, not dropped', () => {
        mockUseAccess.mockReturnValue({ summary: summaryAllowing(), loaded: true }); // no gates granted
        const childEntry: PluginSidebarEntry = { label: 'Extra Traceflow Page', path: '/plugin/extra-traceflow', parentPath: 'traceflow' };
        render(<NavTab pluginSidebarEntries={[childEntry]} />, { wrapper: MemoryRouter });

        expect(document.querySelector('a[href="/traceflow"]')).toBeNull();
        const childLink = document.querySelector('a[href="/plugin/extra-traceflow"]');
        expect(childLink).not.toBeNull();
        expect(childLink!.closest('antrea-nav-group')).toBeNull();
    });

    // The same !show branch, reached the other way: until the access summary resolves, Traceflow
    // doesn't render, so a child nested under it has no group to land in.
    // Deliberately not promoted like the gated-off case above: promoting here would pop the entry
    // in immediately and then jump it into the group once `loaded` resolves — a reflow the
    // pre-existing showSummary/showTraceflow comment in NavTab argues against for the parent item
    // itself ("entries popping in once loaded reads better than entries vanishing"). Hiding it too
    // while unloaded keeps that reasoning consistent for its nested children.
    test('an entry nested under a built-in page renders nothing while access is still loading', () => {
        mockUseAccess.mockReturnValue({ summary: null, loaded: false });
        const childEntry: PluginSidebarEntry = { label: 'Extra Traceflow Page', path: '/plugin/extra-traceflow', parentPath: 'traceflow' };
        render(<NavTab pluginSidebarEntries={[childEntry]} />, { wrapper: MemoryRouter });

        expect(document.querySelector('a[href="/traceflow"]')).toBeNull();
        expect(document.querySelector('a[href="/plugin/extra-traceflow"]')).toBeNull();
    });

    test('a parentPath and child path registered without a leading slash still highlight active and auto-expand', () => {
        const parentEntry: PluginSidebarEntry = { label: 'Parent', path: 'plugin/parent' };
        const childEntry: PluginSidebarEntry = { label: 'Child', path: 'plugin/child', parentPath: 'plugin/parent' };
        render(
            <MemoryRouter initialEntries={['/plugin/child']}>
                <NavTab pluginSidebarEntries={[parentEntry, childEntry]} />
            </MemoryRouter>
        );

        const childLink = document.querySelector('a[href="/plugin/child"]');
        expect(childLink).not.toBeNull();
        const childNavItem = childLink!.closest('antrea-nav-item') as unknown as { active?: boolean };
        expect(childNavItem.active).toBe(true);

        const group = childLink!.closest('antrea-nav-group') as unknown as { hasActiveChild?: boolean };
        expect(group).not.toBeNull();
        expect(group.hasActiveChild).toBe(true);
    });
});

describe('NavTab — permission gating', () => {
    beforeEach(() => {
        sessionStorage.clear();
        mockUseAccess.mockReturnValue({ summary: null, loaded: true });
    });

    test('while unloaded, renders no core items', () => {
        mockUseAccess.mockReturnValue({ summary: null, loaded: false });
        render(<NavTab pluginSidebarEntries={[]} />, { wrapper: MemoryRouter });

        expect(document.querySelector('a[href="/overview"]')).toBeNull();
        expect(document.querySelector('a[href="/summary"]')).toBeNull();
        expect(document.querySelector('a[href="/traceflow"]')).toBeNull();
        // Flows is gated the same way as Summary/Traceflow now, so it is also hidden on load.
        expect(document.querySelector('a[href="/flows/list"]')).toBeNull();
        expect(document.querySelector('a[href="/supportbundle"]')).toBeNull();
        // Settings has no per-user RBAC, so it is not gated on load.
        expect(document.querySelector('a[href="/settings"]')).not.toBeNull();
    });

    test('a null summary (fetch failed) fails open: all core tabs show', () => {
        mockUseAccess.mockReturnValue({ summary: null, loaded: true });
        render(<NavTab pluginSidebarEntries={[]} />, { wrapper: MemoryRouter });

        expect(document.querySelector('a[href="/overview"]')).not.toBeNull();
        expect(document.querySelector('a[href="/summary"]')).not.toBeNull();
        expect(document.querySelector('a[href="/traceflow"]')).not.toBeNull();
        expect(document.querySelector('a[href="/flows/list"]')).not.toBeNull();
        expect(document.querySelector('a[href="/supportbundle"]')).not.toBeNull();
    });

    test('Traceflow is hidden without create permission, Summary still shows', () => {
        mockUseAccess.mockReturnValue({
            summary: summaryAllowing({
                resourceRules: [{ apiGroups: ['crd.antrea.io'], resources: ['antreaagentinfos'], verbs: ['list'] }],
            }),
            loaded: true,
        });
        render(<NavTab pluginSidebarEntries={[]} />, { wrapper: MemoryRouter });

        expect(document.querySelector('a[href="/summary"]')).not.toBeNull();
        expect(document.querySelector('a[href="/traceflow"]')).toBeNull();
    });

    test('Flows is hidden without the flows watch grant', () => {
        mockUseAccess.mockReturnValue({
            summary: summaryAllowing({
                resourceRules: [{ apiGroups: ['crd.antrea.io'], resources: ['antreaagentinfos'], verbs: ['list'] }],
            }),
            loaded: true,
        });
        render(<NavTab pluginSidebarEntries={[]} />, { wrapper: MemoryRouter });

        expect(document.querySelector('a[href="/flows/list"]')).toBeNull();
    });

    test('Flows shows with the flows watch grant', () => {
        mockUseAccess.mockReturnValue({
            summary: summaryAllowing({
                resourceRules: [{ apiGroups: ['observability.antrea.io'], resources: ['flows'], verbs: ['watch'] }],
            }),
            loaded: true,
        });
        render(<NavTab pluginSidebarEntries={[]} />, { wrapper: MemoryRouter });

        expect(document.querySelector('a[href="/flows/list"]')).not.toBeNull();
    });

    // A summary evaluated for one namespace shows a namespaced Role's grant, which is not the
    // cluster-wide grant the gate reads from the cluster-scoped summary.
    test('Flows is hidden when the flows grant is only namespace-scoped', () => {
        mockUseAccess.mockReturnValue({
            summary: {
                ...summaryAllowing({
                    resourceRules: [{ apiGroups: ['observability.antrea.io'], resources: ['flows'], verbs: ['watch'] }],
                }),
                namespace: 'ns-a',
            },
            loaded: true,
        });
        render(<NavTab pluginSidebarEntries={[]} />, { wrapper: MemoryRouter });

        expect(document.querySelector('a[href="/flows/list"]')).toBeNull();
    });

    // The gate is decided from the cluster-scoped summary alone: a RoleBinding may carry a flows
    // grant, which only a per-namespace review would say, so the entry is offered.
    test('Flows shows for a caller named in a RoleBinding', () => {
        mockUseAccess.mockReturnValue({ summary: { ...summaryAllowing(), namespaces: ['team-a'] }, loaded: true });
        render(<NavTab pluginSidebarEntries={[]} />, { wrapper: MemoryRouter });

        expect(document.querySelector('a[href="/flows/list"]')).not.toBeNull();
    });

    test('Flows shows for a caller who may list namespaces', () => {
        mockUseAccess.mockReturnValue({
            summary: {
                ...summaryAllowing({
                    resourceRules: [{ apiGroups: [''], resources: ['namespaces'], verbs: ['list'] }],
                }),
                namespaces: ['*'],
            },
            loaded: true,
        });
        render(<NavTab pluginSidebarEntries={[]} />, { wrapper: MemoryRouter });

        expect(document.querySelector('a[href="/flows/list"]')).not.toBeNull();
    });

    // The flow page keeps its scope in the query string. Switching sub-page does not remount the
    // page, which follows its URL, so a link that dropped the scope would reset it.
    test('the flow sub-page links keep the scope in the URL', () => {
        render(
            <MemoryRouter initialEntries={['/flows/list?namespace=ns-a']}>
                <NavTab pluginSidebarEntries={[]} />
            </MemoryRouter>
        );

        expect(document.querySelector('a[href="/flows/map?namespace=ns-a"]')).not.toBeNull();
        expect(document.querySelectorAll('a[href="/flows/list?namespace=ns-a"]')).toHaveLength(2);
    });

    describe('a Namespace-aware plugin entry', () => {
        const aware: PluginSidebarEntry = { label: 'Aware', path: '/plugin/aware', access: [{ namespaceScope: true }], namespaceAware: true };
        const plain: PluginSidebarEntry = { label: 'Plain', path: '/plugin/plain', access: [{ resources: [{ group: '', resource: 'pods', verb: 'list' }] }] };

        beforeEach(() => {
            mockUseAccess.mockReturnValue({ summary: summaryAllowing({ resourceRules: [{ apiGroups: [''], resources: ['pods'], verbs: ['list'] }] }), loaded: true });
        });

        test('carries the last scope chosen, and another entry does not', () => {
            setLastScope('alice', 'ns-a');
            render(<NavTab pluginSidebarEntries={[aware, plain]} />, { wrapper: MemoryRouter });

            expect(document.querySelector('a[href="/plugin/aware?namespace=ns-a"]')).not.toBeNull();
            expect(document.querySelector('a[href="/plugin/plain"]')).not.toBeNull();
        });

        test('an entry whose page is not Namespace-aware carries no scope, whatever its own requires say', () => {
            setLastScope('alice', 'ns-a');
            render(<NavTab pluginSidebarEntries={[{ label: aware.label, path: aware.path, access: aware.access }]} />, { wrapper: MemoryRouter });

            expect(document.querySelector('a[href="/plugin/aware"]')).not.toBeNull();
        });

        test('carries no scope when none was chosen', () => {
            render(<NavTab pluginSidebarEntries={[aware]} />, { wrapper: MemoryRouter });

            expect(document.querySelector('a[href="/plugin/aware"]')).not.toBeNull();
        });

        test.each([
            ['/plugin/aware?view=summary', '/plugin/aware?view=summary&namespace=ns-a'],
            ['/plugin/aware#details', '/plugin/aware?namespace=ns-a#details'],
            ['/plugin/aware?view=summary#details', '/plugin/aware?view=summary&namespace=ns-a#details'],
            ['/plugin/aware?namespace=old&view=summary&namespace=other#details', '/plugin/aware?namespace=ns-a&view=summary#details'],
            ['plugin/aware?view=summary#details', '/plugin/aware?view=summary&namespace=ns-a#details'],
        ])('merges the last scope into %s', (path, expected) => {
            setLastScope('alice', 'ns-a');
            render(<NavTab pluginSidebarEntries={[{ ...aware, path }]} />, { wrapper: MemoryRouter });

            expect(document.querySelector(`a[href="${expected}"]`)).not.toBeNull();
        });

        test('preserves the original query and fragment when no scope is carried', () => {
            const path = '/plugin/aware?view=summary#details';
            render(<NavTab pluginSidebarEntries={[{ ...aware, path }]} />, { wrapper: MemoryRouter });

            expect(document.querySelector(`a[href="${path}"]`)).not.toBeNull();
        });

        test('uses the current scope for a link with a query and fragment', () => {
            setLastScope('alice', 'ns-last');
            render(
                <MemoryRouter initialEntries={['/plugin/aware?namespace=ns-current&view=other']}>
                    <NavTab pluginSidebarEntries={[{ ...aware, path: '/plugin/aware?view=summary#details' }]} />
                </MemoryRouter>
            );

            const link = document.querySelector('a[href="/plugin/aware?view=summary&namespace=ns-current#details"]');
            expect(link).not.toBeNull();
            const navItem = link!.closest('antrea-nav-item') as unknown as { active?: boolean };
            expect(navItem.active).toBe(true);
        });

        test('does not add the last scope when its own page has none', () => {
            setLastScope('alice', 'ns-last');
            const path = '/plugin/aware?view=summary#details';
            render(
                <MemoryRouter initialEntries={['/plugin/aware?view=other']}>
                    <NavTab pluginSidebarEntries={[{ ...aware, path }]} />
                </MemoryRouter>
            );

            expect(document.querySelector(`a[href="${path}"]`)).not.toBeNull();
        });

        test('leaves external links unchanged', () => {
            setLastScope('alice', 'ns-a');
            const path = 'https://example.com/report?view=summary#details';
            render(<NavTab pluginSidebarEntries={[{ ...aware, path }]} />, { wrapper: MemoryRouter });

            expect(document.querySelector(`a[href="${path}"]`)).not.toBeNull();
        });

        test('keeps the scope in its own URL while on the page', () => {
            setLastScope('alice', 'ns-a');
            render(
                <MemoryRouter initialEntries={['/plugin/aware?namespace=ns-b']}>
                    <NavTab pluginSidebarEntries={[aware]} />
                </MemoryRouter>
            );

            expect(document.querySelector('a[href="/plugin/aware?namespace=ns-b"]')).not.toBeNull();
        });
    });

    // ...but only the scope: another parameter on the flow page means nothing to the other view.
    test('only the scope is carried between the flow sub-pages', () => {
        render(
            <MemoryRouter initialEntries={['/flows/list?namespace=_all&other=1']}>
                <NavTab pluginSidebarEntries={[]} />
            </MemoryRouter>
        );

        expect(document.querySelector('a[href="/flows/map?namespace=_all"]')).not.toBeNull();
    });

    // A URL that names the scope twice names none, as on the page, so the links carry none.
    test('a flow page whose URL gives namespace twice carries no scope', () => {
        render(
            <MemoryRouter initialEntries={['/flows/list?namespace=ns-a&namespace=ns-b']}>
                <NavTab pluginSidebarEntries={[]} />
            </MemoryRouter>
        );

        expect(document.querySelector('a[href="/flows/map"]')).not.toBeNull();
        expect(document.querySelector('a[href^="/flows/map?"]')).toBeNull();
    });

    // While on the page, the entries carry its URL's scope or none, and not the last scope chosen:
    // a page that took a default has none, and switching views must not invent one.
    test('a flow page with no scope in its URL carries none, whatever was chosen last', () => {
        sessionStorage.setItem('antrea-ui:last-scope', JSON.stringify({ user: 'alice', scope: 'ns-last' }));
        render(
            <MemoryRouter initialEntries={['/flows/list']}>
                <NavTab pluginSidebarEntries={[]} />
            </MemoryRouter>
        );

        expect(document.querySelector('a[href="/flows/map"]')).not.toBeNull();
    });

    // Off the flow pages the entries carry the last scope chosen.
    test('the flow links carry the last scope chosen from another page', () => {
        sessionStorage.setItem('antrea-ui:last-scope', JSON.stringify({ user: 'alice', scope: 'ns-last' }));
        render(
            <MemoryRouter initialEntries={['/summary?tab=nodes']}>
                <NavTab pluginSidebarEntries={[]} />
            </MemoryRouter>
        );

        expect(document.querySelector('a[href="/flows/map?namespace=ns-last"]')).not.toBeNull();
    });

    test('the Overview link keeps the scope in the page\'s URL, and only the scope', () => {
        render(
            <MemoryRouter initialEntries={['/overview?namespace=ns-a&tab=security']}>
                <NavTab pluginSidebarEntries={[]} />
            </MemoryRouter>
        );

        expect(document.querySelector('a[href="/overview?namespace=ns-a"]')).not.toBeNull();
    });

    test('the Overview link carries the last scope chosen from another page', () => {
        sessionStorage.setItem('antrea-ui:last-scope', JSON.stringify({ user: 'alice', scope: 'ns-last' }));
        render(
            <MemoryRouter initialEntries={['/flows/list?namespace=ns-here']}>
                <NavTab pluginSidebarEntries={[]} />
            </MemoryRouter>
        );

        expect(document.querySelector('a[href="/overview?namespace=ns-last"]')).not.toBeNull();
    });

    test('the Overview link carries no scope when the page has none, whatever was chosen last', () => {
        sessionStorage.setItem('antrea-ui:last-scope', JSON.stringify({ user: 'alice', scope: 'ns-last' }));
        render(
            <MemoryRouter initialEntries={['/overview']}>
                <NavTab pluginSidebarEntries={[]} />
            </MemoryRouter>
        );

        expect(document.querySelector('a[href="/overview"]')).not.toBeNull();
    });

    // A page takes a scope from its URL (Back, Forward, a link) after the navigation has rendered.
    test('the links follow a last scope set after they rendered', () => {
        render(
            <MemoryRouter initialEntries={['/summary']}>
                <NavTab pluginSidebarEntries={[]} />
            </MemoryRouter>
        );
        expect(document.querySelector('a[href="/flows/map"]')).not.toBeNull();

        act(() => setLastScope('alice', 'ns-late'));

        expect(document.querySelector('a[href="/flows/map?namespace=ns-late"]')).not.toBeNull();
        expect(document.querySelector('a[href="/overview?namespace=ns-late"]')).not.toBeNull();
    });

    test('another user\'s last scope is not carried', () => {
        sessionStorage.setItem('antrea-ui:last-scope', JSON.stringify({ user: 'bob', scope: 'ns-last' }));
        render(<NavTab pluginSidebarEntries={[]} />, { wrapper: MemoryRouter });

        expect(document.querySelector('a[href="/flows/map"]')).not.toBeNull();
    });

    // An unrelated page's query string means nothing to the flow page.
    test('an unrelated page\'s query string is not carried into the flow links', () => {
        render(
            <MemoryRouter initialEntries={['/summary?tab=nodes']}>
                <NavTab pluginSidebarEntries={[]} />
            </MemoryRouter>
        );

        expect(document.querySelector('a[href="/flows/map"]')).not.toBeNull();
    });

    test('Summary is hidden when none of its three gates is granted', () => {
        mockUseAccess.mockReturnValue({ summary: summaryAllowing(), loaded: true });
        render(<NavTab pluginSidebarEntries={[]} />, { wrapper: MemoryRouter });

        expect(document.querySelector('a[href="/summary"]')).toBeNull();
    });

    // Same promotion as the gated-off Traceflow case above: plugins.ts accepts 'flows' as a parent
    // unconditionally, so a child registered under it must not disappear with the parent.
    test('a plugin entry nested under a denied Flow Visibility renders at top level', () => {
        mockUseAccess.mockReturnValue({ summary: summaryAllowing(), loaded: true });
        const childEntry: PluginSidebarEntry = { label: 'Extra Flows Page', path: '/plugin/extra-flows', parentPath: 'flows' };
        render(<NavTab pluginSidebarEntries={[childEntry]} />, { wrapper: MemoryRouter });

        expect(document.querySelector('a[href="/flows/list"]')).toBeNull();
        const childLink = document.querySelector('a[href="/plugin/extra-flows"]');
        expect(childLink).not.toBeNull();
        expect(childLink!.closest('antrea-nav-group')).toBeNull();
    });

    test('Overview shows when the user can list Pods, even without Summary permissions', () => {
        mockUseAccess.mockReturnValue({
            summary: summaryAllowing({
                resourceRules: [{ apiGroups: [''], resources: ['pods'], verbs: ['list'] }],
            }),
            loaded: true,
        });
        render(<NavTab pluginSidebarEntries={[]} />, { wrapper: MemoryRouter });

        expect(document.querySelector('a[href="/overview"]')).not.toBeNull();
        expect(document.querySelector('a[href="/summary"]')).toBeNull();
    });

    test('Overview is hidden when none of its inventory gates is granted', () => {
        mockUseAccess.mockReturnValue({ summary: summaryAllowing(), loaded: true });
        render(<NavTab pluginSidebarEntries={[]} />, { wrapper: MemoryRouter });

        expect(document.querySelector('a[href="/overview"]')).toBeNull();
    });
});

describe('NavTab — plugin permission gating', () => {
    const admin = (clusterAdmin: boolean) => ({ ...summaryAllowing(), clusterAdmin });
    const ADMIN_ONLY = [{ clusterAdmin: true }];

    test('a visible Overview tab replaces links and hides nested entries without hiding sibling routes', () => {
        const entries = [
            { path: '/reports', label: 'Reports' },
            { path: '/reports?view=all#top', label: 'All' },
            { path: '/details', label: 'Details', parentPath: 'reports' },
            { path: '/reports/audit', label: 'Audit' },
        ];
        const tab = { id: 'reports', label: 'Reports', tag: 'reports-page', path: 'reports' };
        mockUseAccess.mockReturnValue({ summary: null, loaded: false });
        const { rerender } = render(<NavTab pluginSidebarEntries={entries} landingPageTabs={[tab]} />, { wrapper: MemoryRouter });
        expect(document.querySelector('a[href="/reports"]')).toBeNull();
        expect(document.querySelector('a[href="/reports?view=all#top"]')).toBeNull();
        expect(document.querySelector('a[href="/details"]')).toBeNull();
        expect(document.querySelector('a[href="/reports/audit"]')).not.toBeNull();

        mockUseAccess.mockReturnValue({ summary: admin(true), loaded: true });
        rerender(<NavTab pluginSidebarEntries={entries} landingPageTabs={[tab]} />);
        expect(document.querySelector('a[href="/reports"]')).toBeNull();
        expect(document.querySelector('a[href="/reports?view=all#top"]')).toBeNull();
        expect(document.querySelector('a[href="/details"]')).toBeNull();
        expect(document.querySelector('a[href="/reports/audit"]')).not.toBeNull();
    });

    test.each([true, false])('keeps an allowed link only when the tab is inaccessible (tab gated: %s)', gated => {
        const summary = { ...admin(false), namespaces: gated ? ['team-a'] : [] };
        mockUseAccess.mockReturnValue({ summary: null, loaded: false });
        const tab = { id: 'reports', label: 'Reports', tag: 'reports-page', path: '/reports', access: gated ? ADMIN_ONLY : [] };
        const entries = [{ path: '/reports', label: 'Reports' }];
        const { rerender } = render(<NavTab pluginSidebarEntries={entries} landingPageTabs={[tab]} />, { wrapper: MemoryRouter });
        expect(document.querySelector('a[href="/reports"]')).toBeNull();
        mockUseAccess.mockReturnValue({ summary, loaded: true });
        rerender(<NavTab pluginSidebarEntries={entries} landingPageTabs={[tab]} />);
        expect(document.querySelector('a[href="/overview"]')).not.toBeNull();
        expect(Boolean(document.querySelector('a[href="/reports"]'))).toBe(gated);
    });

    test('hides an entry whose requirement the user does not meet', () => {
        mockUseAccess.mockReturnValue({ summary: admin(false), loaded: true });
        render(<NavTab pluginSidebarEntries={[
            { label: 'Admin', path: '/admin', access: ADMIN_ONLY },
            podCounterEntry,
        ]} />, { wrapper: MemoryRouter });

        expect(document.querySelector('a[href="/admin"]')).toBeNull();
        expect(document.querySelector('a[href="/plugin/pod-counter"]')).not.toBeNull();
    });

    test('shows the entry to a user who meets it', () => {
        mockUseAccess.mockReturnValue({ summary: admin(true), loaded: true });
        render(<NavTab pluginSidebarEntries={[{ label: 'Admin', path: '/admin', access: ADMIN_ONLY }]} />, { wrapper: MemoryRouter });

        expect(document.querySelector('a[href="/admin"]')).not.toBeNull();
    });

    test.each([false, true])('an admin-only Namespace-aware entry carries scope only for admins: %s', (clusterAdmin) => {
        sessionStorage.clear();
        setLastScope('alice', 'ns-admin');
        mockUseAccess.mockReturnValue({ summary: admin(clusterAdmin), loaded: true });
        render(<NavTab pluginSidebarEntries={[
            { label: 'Admin', path: '/admin', access: [{ clusterAdmin: true, namespaceScope: true }], namespaceAware: true },
        ]} />, { wrapper: MemoryRouter });

        const link = document.querySelector('a[href="/admin?namespace=ns-admin"]');
        expect(link !== null).toBe(clusterAdmin);
        expect(document.querySelector('a[href="/admin"]')).toBeNull();
    });

    test('keeps a gated entry hidden while access is still loading', () => {
        mockUseAccess.mockReturnValue({ summary: null, loaded: false });
        render(<NavTab pluginSidebarEntries={[{ label: 'Admin', path: '/admin', access: ADMIN_ONLY }]} />, { wrapper: MemoryRouter });

        expect(document.querySelector('a[href="/admin"]')).toBeNull();
    });

    test('a hidden plugin parent hides the entries nested under it', () => {
        mockUseAccess.mockReturnValue({ summary: admin(false), loaded: true });
        render(<NavTab pluginSidebarEntries={[
            { label: 'Admin', path: '/admin', access: ADMIN_ONLY },
            { label: 'Admin Child', path: '/admin-child', parentPath: 'admin' },
        ]} />, { wrapper: MemoryRouter });

        expect(document.querySelector('a[href="/admin"]')).toBeNull();
        expect(document.querySelector('a[href="/admin-child"]')).toBeNull();
    });

    test('a gated child of a built-in page is hidden, its siblings stay', () => {
        mockUseAccess.mockReturnValue({ summary: admin(false), loaded: true });
        render(<NavTab pluginSidebarEntries={[
            { label: 'Settings Admin', path: '/settings-admin', parentPath: 'settings', access: ADMIN_ONLY },
            { label: 'Settings Extra', path: '/settings-extra', parentPath: 'settings' },
        ]} />, { wrapper: MemoryRouter });

        expect(document.querySelector('a[href="/settings-admin"]')).toBeNull();
        expect(document.querySelector('a[href="/settings-extra"]')).not.toBeNull();
    });
});
