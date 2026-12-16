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

export class APIError extends Error {
    code: number;
    status: string;
    emptyBody: boolean;

    constructor(code: number, status: string, message: string, emptyBody = false) {
        super(message);
        this.name = 'APIError';
        this.code = code;
        this.status = status;
        this.emptyBody = emptyBody;
    }
}

// Origin prepended to every request this library makes (api.ts and auth-api.ts), so a host
// whose frontend and backend run on different origins (e.g. local dev: antrea-ui's Vite dev
// server on :3000, the Go backend on :8080, no dev proxy configured) can point requests at the
// right place. Defaults to '' (same-origin relative requests), which is correct for the normal
// deployed case (nginx serves both from one origin). Deliberately a runtime setter rather than
// this library reading a bundler env var itself: an env var like Vite's import.meta.env.* would
// get inlined at *this* library's own build time, not the host's — the wrong layer, since
// antrea-ui-components is built and published independently of any one host.
let apiBase = '';

/** Host apps call this once at startup if their frontend and backend are on different origins. */
export function setApiBase(base: string): void {
    apiBase = base;
}

export function getApiBase(): string {
    return apiBase;
}

/**
 * Authenticated fetch wrapper. All page components use this instead of axios.
 *
 * Authentication is the `antrea-ui-session` cookie, which the backend sets at login and the
 * browser attaches automatically — hence `credentials: 'include'`, needed because local
 * development runs the frontend and the backend on different origins. No credential is ever
 * held in JavaScript.
 *
 * On 401 the caller receives an APIError with code 401. That now means the session is genuinely
 * over (idle timeout, absolute lifetime cap, logout in another tab, backend restart): credential
 * refresh happens server-side, so there is nothing left for the client to retry. The page
 * component should dispatch 'antrea-session-expired' and let the host log the user out.
 *
 * A 403, by contrast, is an ordinary authorization failure — the user is logged in but not
 * allowed to do this — and must not be treated as a session problem.
 */
export async function apiFetch(
    path: string,
    options: RequestInit = {},
): Promise<Response> {
    const headers = new Headers(options.headers as HeadersInit | undefined);

    let response: Response;
    try {
        response = await fetch(`${apiBase}/api/v1/${path}`, {
            credentials: 'include',
            ...options,
            headers,
        });
    } catch (err) {
        // fetch() itself rejects (offline, DNS failure, CORS) rather than resolving with a
        // non-2xx Response — normalize so callers checking `instanceof APIError` (e.g.
        // session-expiry handling) see a consistent error type either way.
        throw new APIError(0, 'Network Error', err instanceof Error ? err.message : String(err));
    }

    return throwIfNotOk(response);
}

export async function throwIfNotOk(response: Response, fallback = `HTTP ${response.status}`): Promise<Response> {
    if (response.ok) return response;
    let message = fallback;
    let emptyBody = false;
    try {
        const body = await response.text();
        emptyBody = body === '';
        // A proxy can return an HTML error page. Keep the original JSON for callers
        // that decode backend errors, including Kubernetes Status objects.
        const type = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
        if (body && type === 'application/json') {
            JSON.parse(body);
            message = body;
        }
    } catch { /* Unreadable or malformed response. Use the caller's fallback. */ }
    throw new APIError(response.status, response.statusText, message, emptyBody);
}

export async function apiFetchJSON<T>(
    path: string,
    options: RequestInit = {},
): Promise<T> {
    const res = await apiFetch(path, options);
    return res.json() as Promise<T>;
}
