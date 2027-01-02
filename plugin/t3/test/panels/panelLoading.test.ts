import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from '@rstest/core';
import { openPanel } from '../openPanel.mjs';

type Client = { invoke: () => Promise<{ ok: false; code: 'unavailable'; retryable: true }> };
declare const window: Window & {
  mount: (client: Client, state: object) => Promise<void>;
  mountContribution: (client: Client, props: object, kind: string) => Promise<void>;
  unmount: () => Promise<void>;
};
type Manifest = { exposes: { path: string; assets: Record<'js' | 'css', { sync: string[] }> }[] };

const remote = process.env.TRACEDECAY_WEB_DIST ?? resolve(import.meta.dirname, '../../dist/web');

// T3 waits for the plugin's entry before it starts its own app, and gives up on a contribution that throws.
test.skipIf(!process.env.T3_ROOT)('The entry only registers, and a view whose download drops can be tried again', async t => {
  const { exposes }: Manifest = JSON.parse(await readFile(join(remote, 'mf-manifest.json'), 'utf8'));
  const assets = exposes.find(({ path }) => path === './ui')?.assets;
  assert.ok(assets);
  assert.deepEqual(assets.css.sync, [], 'the entry brings no view');

  const page = await openPanel(t, { remote });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const entry = new Set(['mf-manifest.json', 'remoteEntry.js', ...assets.js.sync]);
  let offline = false;
  let refused = 0;
  await page.route('**/remote/**', route => {
    if (!offline || entry.has(new URL(route.request().url()).pathname.slice('/remote/'.length))) return route.fallback();
    refused++;
    return route.abort('internetdisconnected');
  });
  // Resolves when React commits, and reports what that first commit drew.
  const open = () => page.evaluate(async () => {
    await window.mount({ invoke: async () => ({ ok: false, code: 'unavailable', retryable: true }) }, {
      scope: { environmentId: 'env', projectId: 'project' }, activity: { subscribe: () => () => {} }, actions: {},
    });
    return document.querySelectorAll('.td-project-world').length;
  });

  // Each view brings every style it uses, whichever opens first.
  await page.evaluate(() => window.mountContribution({ invoke: async () => ({ ok: false, code: 'unavailable', retryable: true }) }, {
    surface: 'file.preview.actions', scope: { environmentId: 'env', projectId: 'project', threadId: 'thread' },
    data: { path: 'src/a.ts', text: '', workspaceRevision: null },
  }, 'view.contribution'));
  assert.equal(await page.locator('.td-relationships > summary').evaluate(element => getComputedStyle(element).cursor), 'pointer');
  await page.evaluate(() => window.unmount());

  offline = true;
  assert.equal(await open(), 0);
  const retry = page.getByRole('button', { name: 'Try again' });
  await retry.waitFor();
  const first = refused;
  assert.ok(first > 0);
  await retry.click();
  await page.waitForFunction(() => document.querySelector('button')?.textContent === 'Try again');
  assert.ok(refused > first, 'each try asks again');
  offline = false;
  await retry.click();
  await page.locator('.td-project-world').waitFor();

  // T3 can end a scene and start another. Its code is here, so the next one draws at once.
  await page.evaluate(() => window.unmount());
  assert.equal(await open(), 1);
  assert.deepEqual(errors, []);
}, 60000);
