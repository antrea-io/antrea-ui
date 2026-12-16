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

// Start "yarn vite" in client/web/antrea-ui-components, then run
// "node --test service-map-layout.test.mjs" here with the benchmark browser dependencies installed.
import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';

test('Service Map fills the remaining height and Flow List retains its natural height', async t => {
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 1200 } });
    const origin = process.env.VITE_ORIGIN ?? 'http://localhost:5173';
    await page.route(origin + '/', route => route.fulfill({ contentType: 'text/html',
        body: '<!doctype html><body style="height:1100px"><antrea-flow-visibility-page></antrea-flow-visibility-page>' }));
    await page.route('**/api/v1/access-summary**', route => route.fulfill({ json: {
        username: 'alice', groups: [], clusterAdmin: false, namespaces: ['default'],
        rules: { resourceRules: [], nonResourceRules: [], incomplete: false },
    } }));
    await page.route('**/flows/stream**', route => route.fulfill({ contentType: 'text/event-stream', body: '' }));
    await page.goto(origin);
    await page.evaluate(async () => {
        history.replaceState(null, '', '?namespace=default');
        await import('/src/pages/antrea-flow-visibility-page.ts');
    });
    const host = page.locator('antrea-flow-visibility-page');
    const list = host.locator('.flow-list-scroll');
    await list.waitFor();
    const listHeight = (await host.boundingBox()).height;
    assert.ok(listHeight < 1100);

    await host.evaluate(el => { el.viewMode = 'map'; });
    const map = host.locator('.map-container');
    await map.waitFor();
    const bounds = await map.boundingBox();
    const bottom = await host.evaluate(el => el.parentElement.getBoundingClientRect().bottom
        - parseFloat(getComputedStyle(el.shadowRoot.querySelector('main')).paddingBottom));
    assert.ok(bounds.height > 600);
    assert.ok(Math.abs(bounds.y + bounds.height - bottom) < 1);

    // Constrain the parent independently of the viewport to exercise both minimums.
    await page.evaluate(() => { document.body.style.height = '400px'; });
    assert.equal((await map.boundingBox()).height, 600);
    await page.setViewportSize({ width: 1440, height: 640 });
    assert.equal((await map.boundingBox()).height, 360);

    await page.setViewportSize({ width: 1440, height: 1200 });
    await page.evaluate(() => { document.body.style.height = '1100px'; });
    await host.evaluate(el => { el.viewMode = 'list'; });
    await list.waitFor();
    assert.equal((await host.boundingBox()).height, listHeight);
});
