/**
 * Copyright 2023 Antrea Authors.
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

import React from 'react';
import ReactDOM from 'react-dom/client';
import { createBrowserRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { setApiBase } from '@antrea/ui-components';
import './index.css';
import App from './App';
import { OverviewPage, SummaryPage, TraceflowPage, FlowVisibilityPage, FlowsRedirect, SupportBundlePage, SettingsPage, PluginPage, HomeRedirect } from './pages';
import reportWebVitals from './reportWebVitals';
import config from './config';
import { loadPlugins, getPluginRoutes, getPluginSidebarEntries, getLandingPageTabs, getIncompatiblePlugins } from './plugins';

async function main() {
    // Lets antrea-ui-components' fetch calls (login, refresh, settings, data pages) reach the
    // backend when it's on a different origin than this frontend — e.g. local dev, where
    // VITE_API_SERVER points at a separately-running backend and there's no dev proxy. A no-op in
    // the normal deployed case, where VITE_API_SERVER is unset and nginx serves both from one origin.
    setApiBase(config.apiServer);

    // Discover and dynamically import() plugins served by the backend (see plugins.ts) before
    // building the router, so any plugin that registered a route gets a real one from the
    // start — a plugin registers by calling an SDK function during its own module evaluation,
    // so the registry is only complete once every plugin's import() has resolved.
    await loadPlugins();

    // Resolved once here, like the routes and sidebar entries: the registry is complete after
    // loadPlugins() and never changes afterward.
    const landingPageTabs = getLandingPageTabs();

    const router = createBrowserRouter([
        {
            path: "/",
            element: <App landingPageTabs={landingPageTabs} pluginSidebarEntries={getPluginSidebarEntries()} incompatiblePlugins={getIncompatiblePlugins()} />,
            children: [
                {
                    index: true,
                    element: <HomeRedirect pluginTabs={landingPageTabs} />,
                },
                {
                    path: "overview",
                    element: <OverviewPage pluginTabs={landingPageTabs} />,
                },
                {
                    path: "summary",
                    element: <SummaryPage />,
                },
                {
                    path: "traceflow",
                    element: <TraceflowPage />,
                },
                {
                    // No page of its own: Flow List and Service Map (below) are Flow
                    // Visibility's actual second-level pages (see nav.tsx's antrea-nav-group), so
                    // "/flows" itself just lands on the default one, with its query string.
                    path: "flows",
                    element: <FlowsRedirect />,
                },
                {
                    path: "flows/list",
                    element: <FlowVisibilityPage view="list" />,
                },
                {
                    path: "flows/map",
                    element: <FlowVisibilityPage view="map" />,
                },
                {
                    path: "supportbundle",
                    element: <SupportBundlePage />,
                },
                {
                    path: "settings",
                    element: <SettingsPage />,
                },
                ...getPluginRoutes().map((route) => ({
                    path: route.path.replace(/^\//, ''),
                    element: <PluginPage tag={route.tag} access={route.access} />,
                })),
            ],
        },
    ]);

    const root = ReactDOM.createRoot(
        document.getElementById('root') as HTMLElement
    );
    root.render(
        <React.StrictMode>
            <RouterProvider router={router} />
        </React.StrictMode>
    );
}

main();

// If you want to start measuring performance in your app, pass a function
// to log results (for example: reportWebVitals(console.log))
// or send to an analytics endpoint. Learn more: https://bit.ly/CRA-vitals
reportWebVitals();
