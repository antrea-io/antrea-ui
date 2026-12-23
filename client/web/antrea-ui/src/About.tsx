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

import { useCallback, useEffect, useRef, useState } from 'react';
import { useSelector } from 'react-redux';
import { APIError, apiFetchAppSettings, apiFetchJSON, can, GATE_CONTROLLER_INFO_GET } from '@antrea/ui-components';
import { useAccess } from './access';
import config from './config';
import { useLogout } from './logout';
import type { RootState } from './store';

function browserName() {
    const ua = navigator.userAgent;
    const match = /(?:Edg(?:A|iOS)?|OPR)\/(\d+)/.exec(ua)
        ?? /(?:Firefox|FxiOS|Chrome|CriOS)\/(\d+)/.exec(ua)
        ?? /Version\/(\d+).*Safari/.exec(ua);
    if (!match) return 'Unknown';
    const name = match[0].split('/')[0];
    const names: Record<string, string> = {
        Edg: 'Edge', EdgA: 'Edge', EdgiOS: 'Edge', OPR: 'Opera', FxiOS: 'Firefox', CriOS: 'Chrome', Version: 'Safari',
    };
    return `${names[name] ?? name} ${match[1]}`;
}

function VersionDetails({ setExpired }: { setExpired: (expired: boolean) => void }) {
    const { summary, loaded } = useAccess();
    const [ui, setUI] = useState(config.shellVersion || 'Loading…');
    const [antrea, setAntrea] = useState('Loading…');
    const [kubernetes, setKubernetes] = useState('Loading…');
    const canReadController = can(summary, GATE_CONTROLLER_INFO_GET);

    const versionError = useCallback((err: unknown, setVersion: (version: string) => void) => {
        if (err instanceof APIError && err.code === 401) setExpired(true);
        else setVersion('Unavailable');
    }, [setExpired]);

    useEffect(() => {
        if (!config.shellVersion) {
            apiFetchAppSettings().then(s => setUI(s.version || 'Unavailable')).catch(() => setUI('Unavailable'));
        }
        apiFetchJSON<{ gitVersion: string }>('k8s/version')
            .then(k => setKubernetes(k.gitVersion || 'Unavailable')).catch(err => versionError(err, setKubernetes));
    }, [versionError]);

    useEffect(() => {
        if (!loaded || !canReadController) return;
        apiFetchJSON<{ version: string }>('k8s/apis/crd.antrea.io/v1beta1/antreacontrollerinfos/antrea-controller')
            .then(c => setAntrea(c.version || 'Unavailable')).catch(err => versionError(err, setAntrea));
    }, [loaded, canReadController, versionError]);

    return (
        <dl>
            <dt>Antrea UI Version</dt><dd>{ui}</dd>
            <dt>Antrea Version</dt><dd>{canReadController ? antrea : 'Unavailable'}</dd>
            <dt>Kubernetes Version</dt><dd>{kubernetes}</dd>
            <dt>Browser</dt><dd>{browserName()}</dd>
        </dl>
    );
}

export default function About() {
    const authenticated = useSelector((state: RootState) => state.session === 'authenticated');
    return authenticated ? <AboutButton /> : null;
}

function AboutButton() {
    const dialog = useRef<HTMLDialogElement>(null);
    const [open, setOpen] = useState(false);
    const logout = useLogout();
    const [expired, setExpired] = useState(false);

    // Either request can return 401 after the dialog closes. Redirect once per session.
    useEffect(() => {
        if (expired) logout('Your session has expired. Please log in again.');
    }, [expired, logout]);

    return (
        <>
            <antrea-button type="button" action="outline" aria-haspopup="dialog" onClick={() => {
                dialog.current?.showModal();
                setOpen(true);
            }}>About</antrea-button>
            <dialog className="about-dialog" ref={dialog} aria-labelledby="about-title" onClose={() => setOpen(false)}>
                <h2 id="about-title">About Antrea UI</h2>
                {open && <VersionDetails setExpired={setExpired} />}
                <antrea-button type="button" onClick={() => dialog.current?.close()}>Close</antrea-button>
            </dialog>
        </>
    );
}
