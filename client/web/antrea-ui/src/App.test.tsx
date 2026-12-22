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

import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { navigateTo } from '@antrea/ui-components';
import App from './App';
import { store, setSession } from './store';

// jsdom does not implement cross-document navigation; record it instead. Mock the module
// itself rather than the @antrea/ui-components entry point, so that navigations issued from
// inside the components (e.g. the OIDC redirect in <antrea-login-page>) are recorded too.
vi.mock('../../antrea-ui-components/src/lib/navigation.js', () => ({ navigateTo: vi.fn() }));

// AntreaLoginPage/AntreaButton are Lit web components with their own shadow DOM — Testing
// Library's screen queries don't pierce shadow roots, so assertions below query the DOM
// directly (document.querySelector) instead of using screen.getByText()/etc.

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status });
}

const defaultSettings = {
    version: 'v1.0.0',
    auth: {
        basicEnabled: true,
        oidcEnabled: false,
        kubeconfigEnabled: false,
        tokenEnabled: true,
    },
};

type SessionResponse = { mode: string, username: string } | null; // null = 401

// session is either a fixed authenticated/not decision, or a callback re-evaluated on every
// GET /auth/session call — for tests where that answer changes over the test's lifetime (a
// logout, a keepalive 401, a re-login). routes adds extra URL handlers (e.g. /auth/login) so
// those tests don't have to restate the /api/v1/settings and /auth/session branches themselves.
function stubFetchWithSession(
    session: boolean | { mode: string, username: string } | (() => SessionResponse),
    routes: Record<string, () => Response | Promise<Response>> = {},
) {
    const resolve: () => SessionResponse = typeof session === 'function'
        ? session
        : () => (session === false ? null : (session === true ? { mode: 'admin', username: 'admin' } : session));
    const fetchMock = vi.fn(async (url: string) => {
        if (url === '/api/v1/settings') return jsonResponse(defaultSettings);
        if (url === '/auth/session') {
            const s = resolve();
            return s ? jsonResponse({ authenticated: true, ...s }) : new Response('not logged in', { status: 401 });
        }
        const extra = routes[url];
        if (extra) return extra();
        throw new Error(`unexpected fetch to ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
}

afterEach(() => {
    act(() => { store.dispatch(setSession('unknown')); });
    vi.unstubAllGlobals();
});

describe('App', () => {
    test('shows a banner for each plugin skipped as incompatible with this version', async () => {
        stubFetchWithSession(true);
        const incompatible = [{ name: 'my-plugin', version: '1.2.3', range: '1.0.0-rc.1', shellVersion: '1.0.0-rc.2' }];

        render(<App incompatiblePlugins={incompatible} />, { wrapper: MemoryRouter });

        const alert = document.querySelector('antrea-alert');
        expect(alert?.textContent).toContain('Plugin my-plugin (version 1.2.3) does not support antrea-ui version 1.0.0-rc.2');
        expect(alert?.textContent).toContain('Supported versions: 1.0.0-rc.1');
        await waitFor(() => expect(document.querySelector('antrea-login-page')).toBeNull());
    });

    test('shows no plugin banner when every plugin is compatible', async () => {
        stubFetchWithSession(true);

        render(<App />, { wrapper: MemoryRouter });

        await waitFor(() => expect(document.querySelector('antrea-login-page')).toBeNull());
        expect(document.querySelector('antrea-alert')).toBeNull();
    });

    test('an existing session hides the login page and shows the nav', async () => {
        stubFetchWithSession(true);

        render(<App />, { wrapper: MemoryRouter });

        await waitFor(() => expect(document.querySelector('antrea-login-page')).toBeNull());
        expect(store.getState().session).toBe('authenticated');
    });

    test('About loads versions on demand and closes', async () => {
        const fetchMock = stubFetchWithSession(true, {
            '/api/v1/k8s/version': () => jsonResponse({ gitVersion: 'v1.33.1' }),
            '/api/v1/k8s/apis/crd.antrea.io/v1beta1/antreacontrollerinfos/antrea-controller':
                () => jsonResponse({ version: 'v2.5.0' }),
        });
        const { getByText } = render(<App />, { wrapper: MemoryRouter });
        await waitFor(() => expect(document.querySelector('dialog')).not.toBeNull());
        const dialog = document.querySelector('dialog')!;
        // jsdom has no modal dialog implementation.
        dialog.showModal = vi.fn();
        dialog.close = vi.fn(() => dialog.dispatchEvent(new Event('close')));
        expect(fetchMock.mock.calls.some(([url]) => url.endsWith('/k8s/version'))).toBe(false);
        fireEvent.click(getByText('About'));
        expect(dialog.showModal).toHaveBeenCalled();
        await waitFor(() => expect(dialog.textContent).toContain('v2.5.0'));
        expect(dialog.textContent).toContain('v1.33.1');
        expect(dialog.textContent).toContain('Antrea UI Version');
        expect(dialog.textContent).toContain('Browser');
        fireEvent.click(getByText('Close'));
        expect(dialog.querySelector('dl')).toBeNull();
    });

    test.each([
        [401, 200],
        [200, 401],
        [401, 401],
    ])('About logs out once for Kubernetes status %i and controller status %i', async (kubernetes, controller) => {
        const navigateMock = vi.mocked(navigateTo);
        navigateMock.mockClear();
        stubFetchWithSession(() => navigateMock.mock.calls.length ? null : { mode: 'admin', username: 'admin' }, {
            '/api/v1/k8s/version': () => jsonResponse({ gitVersion: 'v1.33.1' }, kubernetes),
            '/api/v1/k8s/apis/crd.antrea.io/v1beta1/antreacontrollerinfos/antrea-controller':
                () => jsonResponse({ version: 'v2.5.0' }, controller),
        });
        const { findByText } = render(<App />, { wrapper: MemoryRouter });
        const about = await findByText('About');
        document.querySelector('dialog')!.showModal = vi.fn();
        fireEvent.click(about);
        await waitFor(() => expect(store.getState().session).toBe('anonymous'));
        expect(navigateMock).toHaveBeenCalledTimes(1);
        expect(navigateMock.mock.calls[0][0]).toContain('/auth/logout?');
        expect(document.querySelector('antrea-login-page')).not.toBeNull();
    });

    test('About handles a version request that returns 401 after the dialog closes', async () => {
        const navigateMock = vi.mocked(navigateTo);
        navigateMock.mockClear();
        let respond!: (response: Response) => void;
        const pending = new Promise<Response>(resolve => { respond = resolve; });
        stubFetchWithSession(() => navigateMock.mock.calls.length ? null : { mode: 'admin', username: 'admin' }, {
            '/api/v1/k8s/version': () => pending,
            '/api/v1/k8s/apis/crd.antrea.io/v1beta1/antreacontrollerinfos/antrea-controller':
                () => jsonResponse({ version: 'v2.5.0' }),
        });
        const { findByText } = render(<App />, { wrapper: MemoryRouter });
        const about = await findByText('About');
        const dialog = document.querySelector('dialog')!;
        dialog.showModal = vi.fn();
        fireEvent.click(about);
        await findByText('v2.5.0');
        fireEvent(dialog, new Event('close'));
        expect(dialog.querySelector('dl')).toBeNull();

        respond(jsonResponse({}, 401));
        await waitFor(() => expect(store.getState().session).toBe('anonymous'));
        expect(navigateMock).toHaveBeenCalledTimes(1);
    });

    test('About keeps the session when a controller request is forbidden', async () => {
        stubFetchWithSession(true, {
            '/api/v1/k8s/version': () => jsonResponse({ gitVersion: 'v1.33.1' }),
            '/api/v1/k8s/apis/crd.antrea.io/v1beta1/antreacontrollerinfos/antrea-controller':
                () => jsonResponse({}, 403),
        });
        const { findByText } = render(<App />, { wrapper: MemoryRouter });
        const about = await findByText('About');
        document.querySelector('dialog')!.showModal = vi.fn();
        fireEvent.click(about);
        expect((await findByText('Unavailable')).previousElementSibling?.textContent).toBe('Antrea Version');
        expect(store.getState().session).toBe('authenticated');
    });

    test('About respects controller access and still displays Kubernetes information', async () => {
        const fetchMock = stubFetchWithSession(true, {
            '/api/v1/access-summary': () => jsonResponse({ namespaces: [], rules: { resourceRules: [], nonResourceRules: [] } }),
            '/api/v1/k8s/version': () => jsonResponse({ gitVersion: 'v1.33.1' }),
        });
        const { getByText } = render(<App />, { wrapper: MemoryRouter });
        await waitFor(() => expect(document.querySelector('dialog')).not.toBeNull());
        const dialog = document.querySelector('dialog')!;
        dialog.showModal = vi.fn();
        fireEvent.click(getByText('About'));
        await waitFor(() => expect(dialog.textContent).toContain('v1.33.1'));
        expect(dialog.textContent).toContain('Unavailable');
        expect(fetchMock.mock.calls.some(([url]) => url.includes('antreacontrollerinfos'))).toBe(false);
    });

    test('an existing session shows the username and account kind in the header', async () => {
        stubFetchWithSession(true);

        render(<App />, { wrapper: MemoryRouter });

        await waitFor(() => {
            expect(document.querySelector('.app-user-identity-name')?.textContent).toBe('admin');
        });
        expect(document.querySelector('.app-user-identity-kind')?.textContent).toBe('Local Admin Account');
    });

    test('a Service Account session shows namespace:name, not the full system:serviceaccount: username', async () => {
        stubFetchWithSession({ mode: 'token', username: 'system:serviceaccount:antrea-ui:antrea-ui-admin' });

        render(<App />, { wrapper: MemoryRouter });

        await waitFor(() => {
            expect(document.querySelector('.app-user-identity-name')?.textContent).toBe('antrea-ui:antrea-ui-admin');
        });
        expect(document.querySelector('.app-user-identity-kind')?.textContent).toBe('Service Account');
    });

    test('no session keeps the login page up', async () => {
        stubFetchWithSession(false);

        render(<App />, { wrapper: MemoryRouter });

        await waitFor(() => expect(document.querySelector('antrea-login-page')).not.toBeNull());
        expect(store.getState().session).toBe('unknown');
    });

    test('logout: clicking Logout clears the session and shows the login page again', async () => {
        // useLogout() navigates via navigateTo(), which is mocked above. That is also why
        // /auth/session must start returning 401 once it fires: unlike a real browser, jsdom does
        // not unload the page, so AuthShell mounts a fresh <antrea-login-page>, which re-probes the
        // session — and a real backend would already have cleared the cookie via GET /auth/logout
        // by then.
        const navigateMock = vi.mocked(navigateTo);
        navigateMock.mockClear();
        stubFetchWithSession(() => (navigateMock.mock.calls.length === 0 ? { mode: 'admin', username: 'admin' } : null));

        render(<App />, { wrapper: MemoryRouter });
        await waitFor(() => expect(document.querySelector('antrea-login-page')).toBeNull());

        const logoutButton = Array.from(document.querySelectorAll('antrea-button')).find(b => b.textContent === 'Logout')!;
        fireEvent.click(logoutButton);

        await waitFor(() => expect(document.querySelector('antrea-login-page')).not.toBeNull());
        expect(store.getState().session).toBe('anonymous');
        expect(navigateMock).toHaveBeenCalledTimes(1);
        expect(navigateMock.mock.calls[0][0]).toContain('/auth/logout?');
    });

    // Without this, a tab left open past the 30-minute idle timeout logs the user out on their
    // next click — a password prompt for the admin mode, and a kubeconfig re-upload for mode 3.
    test('pings /auth/session on a timer while the tab is visible, and stops when it is hidden', async () => {
        // shouldAdvanceTime keeps waitFor()'s own polling working under fake timers.
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
            const fetchMock = stubFetchWithSession(true);
            render(<App />, { wrapper: MemoryRouter });
            await waitFor(() => expect(document.querySelector('antrea-login-page')).toBeNull());

            const sessionCalls = () => fetchMock.mock.calls.filter(([url]) => url === '/auth/session').length;
            const initial = sessionCalls();

            await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60 * 1000); });
            expect(sessionCalls()).toBe(initial + 1);

            // A hidden tab is genuinely idle and should be allowed to time out.
            const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
            await act(async () => { await vi.advanceTimersByTimeAsync(15 * 60 * 1000); });
            expect(sessionCalls()).toBe(initial + 1);
            visibility.mockRestore();
        } finally {
            vi.useRealTimers();
        }
    });

    // A transient failure (a network blip, a 5xx, the backend mid-restart) must not be treated
    // like a 401: the session is very likely still fine, and the next tick will confirm it.
    test('a transient keepalive failure does not log the user out', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
            let sessionCalls = 0;
            const fetchMock = vi.fn(async (url: string) => {
                if (url === '/api/v1/settings') return jsonResponse(defaultSettings);
                if (url === '/auth/session') {
                    sessionCalls++;
                    if (sessionCalls === 1) return jsonResponse({ authenticated: true, mode: 'admin', username: 'admin' });
                    return new Response('internal error', { status: 500 });
                }
                throw new Error(`unexpected fetch to ${url}`);
            });
            vi.stubGlobal('fetch', fetchMock);

            render(<App />, { wrapper: MemoryRouter });
            await waitFor(() => expect(document.querySelector('antrea-login-page')).toBeNull());

            // 1 call before the timer even advances: the login page's own probe, already landed
            // by the time it disappears above. UserIdentity reads that same result from the
            // store rather than fetching its own.
            await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60 * 1000); });
            expect(sessionCalls).toBe(2);
            expect(store.getState().session).toBe('authenticated');
        } finally {
            vi.useRealTimers();
        }
    });

    // A 401 on the keepalive ping means the session is genuinely over (idle timeout, absolute
    // cap, logout elsewhere, backend restart): this is the one case that must log the user out.
    test('a keepalive 401 logs the user out', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
            let sessionCalls = 0;
            const fetchMock = vi.fn(async (url: string) => {
                if (url === '/api/v1/settings') return jsonResponse(defaultSettings);
                if (url === '/auth/session') {
                    sessionCalls++;
                    if (sessionCalls === 1) return jsonResponse({ authenticated: true, mode: 'admin', username: 'admin' });
                    return new Response('session expired', { status: 401 });
                }
                throw new Error(`unexpected fetch to ${url}`);
            });
            vi.stubGlobal('fetch', fetchMock);

            render(<App />, { wrapper: MemoryRouter });
            await waitFor(() => expect(document.querySelector('antrea-login-page')).toBeNull());

            await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60 * 1000); });
            expect(store.getState().session).toBe('anonymous');
        } finally {
            vi.useRealTimers();
        }
    });

    // Regression test: a keepalive 401 flips session to 'anonymous' while AuthShell stays
    // mounted, so React swaps in a brand new <antrea-login-page> rather than remounting AuthShell
    // itself. If the antrea-authenticated listener were attached with a plain ref (whose identity
    // never changes across renders) instead of a callback ref, it would still be listening to the
    // now-detached old element, and a subsequent successful re-login would dispatch into the
    // void: the cookie gets set, but the app never learns about it.
    test('re-login after a keepalive 401 is not lost', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
            let authenticated = true;
            stubFetchWithSession(
                () => (authenticated ? { mode: 'admin', username: 'admin' } : null),
                { '/auth/login': () => { authenticated = true; return new Response('', { status: 200 }); } },
            );

            render(<App />, { wrapper: MemoryRouter });
            await waitFor(() => expect(document.querySelector('antrea-login-page')).toBeNull());

            authenticated = false;
            await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60 * 1000); });
            expect(store.getState().session).toBe('anonymous');
            await waitFor(() => expect(document.querySelector('antrea-login-page')).not.toBeNull());

            const loginPage = document.querySelector('antrea-login-page')!;
            await (loginPage as unknown as { updateComplete: Promise<unknown> }).updateComplete;
            const usernameEl = loginPage.shadowRoot!.querySelector<HTMLInputElement>('#username')!;
            const passwordEl = loginPage.shadowRoot!.querySelector<HTMLInputElement>('#password')!;
            usernameEl.value = 'admin';
            passwordEl.value = 'xyz';
            const form = loginPage.shadowRoot!.querySelector('form')!;
            await act(async () => {
                form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
                await new Promise(r => setTimeout(r, 0));
            });

            expect(store.getState().session).toBe('authenticated');
            await waitFor(() => expect(document.querySelector('.app-user-identity-name')?.textContent).toBe('admin'));
        } finally {
            vi.useRealTimers();
        }
    });
});
