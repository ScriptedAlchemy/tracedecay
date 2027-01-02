import { rs, test } from '@rstest/core';
import type { Page } from '@playwright/test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AuthOrchestrationReadScope } from '@t3tools/contracts';
import type { PluginScreenView } from '@t3tools/contracts/pluginScreens';
import type { FeaturePluginRelease } from '@t3tools/plugin-api/feature-release';
import type { PortableSquad } from '../../src/bramblewickScreen.ts';
import { withVillageHost } from '../installedVillageHost.mjs';
import { recordedRun } from '../recordedWork.mjs';

type Drawn = { file: string; at: number[] };
type Part = { userData: { threadId?: string; visit?: { path?: string } }; position: { toArray(): number[] }; visible: boolean };
type Scene = {
  isScene?: boolean;
  traverse(visit: (part: Part) => void): void;
  onAfterRender(...args: unknown[]): void;
};
type Host = {
  scope: { projectId: string };
  workspaceRoot: string;
  destination: string;
  release: Pick<FeaturePluginRelease, 'artifacts'>;
  addNeighbour(id: string, title: string): Promise<void>;
  writeActivity(events: unknown[]): Promise<unknown>;
  read(operation: 'bramblewick-screen', input: unknown, project?: string,
    principal?: { sessionId: string; scopes: readonly string[] }): Promise<PluginScreenView>;
};
declare const window: Window & {
  ReactNativeWebView: { postMessage(message: string): void };
  __THREE_DEVTOOLS__: EventTarget;
  drawn?: Drawn;
  steps: Drawn[];
  ready: string[];
};

test.skipIf(!process.env.T3_ROOT)('the installed phone scene walks a resident to new work in the next roster', { timeout: 120_000 }, async t => {
  await withVillageHost(t, async (host: Host) => {
    const thread = 'moving-agent', from = 'src/library.ts', to = 'app/index.ts';
    const run = recordedRun(thread) as { begin(): unknown[]; read(path: string, start: number, end?: number): unknown[] };
    await host.addNeighbour(thread, 'Moving agent');
    await host.writeActivity([...run.begin(), ...run.read(join(host.workspaceRoot, from), 1, 2)]);
    const input = { screenId: 'bramblewick', parameters: {}, canShowVisual: true };
    const responseAt = async (path: string) => {
      let answer: NonNullable<PluginScreenView['visual']> | undefined;
      await rs.waitFor(async () => {
        const view: PluginScreenView = await host.read('bramblewick-screen', input);
        assert.ok(view.visual);
        const model: PortableSquad = JSON.parse(view.visual.data);
        assert.ok(!model.coverage.stale);
        assert.ok(model.residentSurvey?.entries.some(entry => entry.path === path && entry.parcel !== undefined));
        answer = view.visual;
      }, { timeout: 15_000 });
      assert.ok(answer);
      return answer;
    };
    const initial = await responseAt(from);
    const root = process.env.T3_ROOT!;
    const require = createRequire(join(root, 'apps/web/package.json'));
    const { chromium } = require('playwright') as typeof import('@playwright/test');
    const { loadPluginVisual, pluginVisualUpdate } = await import(pathToFileURL(
      join(root, 'packages/client-runtime/src/pluginCatalog/visual.ts')).href);
    const entry = host.release.artifacts.web?.entry;
    assert.ok(entry, 'the installed companion has a web artifact');
    const web = dirname(entry);
    const script = await readFile(join(host.destination, 'public', web, 'bramblewick.visual.js'));
    const server = createServer((request, response) => {
      if (request.url === web + '/bramblewick.visual.js') response.end(script);
      else response.writeHead(404).end();
    });
    server.listen(0, '127.0.0.1');
    t.onTestFinished(() => { server.close(); });
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const inventory = web.split('/').at(-2);
    assert.ok(inventory);
    const html = await loadPluginVisual(`http://127.0.0.1:${address.port}`,
      { localId: 'bramblewick', source: { webInventory: inventory } }, initial, t.signal);
    const browser = await chromium.launch({ headless: true, args: ['--enable-unsafe-swiftshader'] });
    t.onTestFinished(() => browser.close());
    const page: Page = await browser.newPage({ viewport: { width: 390, height: 820 }, hasTouch: true });
    page.setDefaultTimeout(15_000);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.evaluate((id) => {
      window.ready = [];
      window.steps = [];
      window.ReactNativeWebView = { postMessage: value => window.ready.push(value) };
      window.__THREE_DEVTOOLS__ = new EventTarget();
      window.__THREE_DEVTOOLS__.addEventListener('observe', event => {
        const { detail: scene } = event as CustomEvent<Scene>;
        if (!scene.isScene) return;
        const draw = scene.onAfterRender;
        scene.onAfterRender = function (...args) {
          draw.apply(this, args);
          scene.traverse(part => {
            const file = part.userData.visit?.path;
            if (!part.visible || part.userData.threadId !== id || !file) return;
            const at = part.position.toArray();
            window.drawn = { file, at };
            if (at.join() !== window.steps.at(-1)?.at.join()) window.steps.push(window.drawn);
          });
        };
      });
    }, thread);
    await page.setContent(html);
    await page.waitForFunction(() => window.ready.includes('t3-visual-ready'));
    await page.getByRole('button', { name: 'Walk Bramblewick', exact: true }).tap();
    await page.waitForFunction(path => window.drawn?.file === path, from);
    await page.getByRole('button', { name: 'Agents', exact: true }).tap();
    await page.getByRole('button', { name: /^Moving agent,/ }).tap();
    await page.getByRole('button', { name: 'Follow in world', exact: true }).tap();
    const arrived = (path: string) => page.waitForFunction(path => {
      const road = document.querySelector<HTMLElement>('.td-walk[data-follow="arrived"]')?.dataset.road;
      return road?.startsWith('["path"') && JSON.parse(road)[2] === path;
    }, path);
    await arrived(from);
    const start = await page.evaluate(() => {
      window.steps.length = 0;
      return window.drawn!.at;
    });
    await host.writeActivity(run.read(join(host.workspaceRoot, to), 3));
    const next = await responseAt(to);
    const model: PortableSquad = JSON.parse(next.data);
    assert.ok(model.residentSurvey?.entries.some(entry => entry.path === from), 'the departure stays on the map');
    await page.evaluate(pluginVisualUpdate(next.data));
    const walked = await page.waitForFunction(({ to, start }) =>
      window.drawn?.file === to && window.steps.filter(({ at }) => at.join() !== start.join()).length >= 3,
    { to, start });
    assert.equal(await walked.jsonValue(), true);
    await arrived(to);
    assert.deepEqual(await page.evaluate(() => window.ready), ['t3-visual-ready']);
    assert.deepEqual(errors, []);

    const viewer: PluginScreenView = await host.read('bramblewick-screen', input, host.scope.projectId,
      { sessionId: 'viewer', scopes: [AuthOrchestrationReadScope] });
    const visible: PortableSquad = JSON.parse(viewer.visual!.data);
    assert.equal(visible.residentSurvey, undefined);
  });
});
