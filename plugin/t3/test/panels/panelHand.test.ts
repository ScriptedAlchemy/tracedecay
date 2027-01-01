import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from '@rstest/core';
import { openPanel } from '../openPanel.mjs';
import { identity } from '../../src/schema.ts';

type Scope = { environmentId: string; projectId: string; threadId?: string };
type Show = { project: string; thread?: { threadId: string; projectId: string } };
declare const window: Window & {
  show: (next: Show) => Promise<void>;
  calls: { operation: string; scope: Scope }[];
  /** Holds the roster of a project until the test lets it through. */
  held: Set<string>;
  refresh: () => void;
};

const source = resolve(import.meta.dirname, '../../src');

/** No surface of T3 changes the place or the thread of a mounted world yet, so this feeds ProjectPanel itself. */
async function openWorld(t: Parameters<typeof openPanel>[0]) {
  return openPanel(t, {
    pageOptions: { reducedMotion: 'reduce' },
    async configureHost({ root }) {
      const entry = join(root, 'world.mjs');
      await writeFile(entry, `
        import { createElement } from 'react';
        import { createRoot } from 'react-dom/client';
        import { flushSync } from 'react-dom';
        import { FeatureClientProvider } from '@t3tools/plugin-api/feature-client';
        import { ProjectPanel } from ${JSON.stringify(join(source, 'client.tsx'))};
        import { passage } from ${JSON.stringify(resolve(source, '../../../dashboard/src/workspaces/agents/squad/village/threadTravel.ts'))};
        const bridge = passage(), session = {}, listeners = new Set();
        let root;
        window.calls = [];
        window.held = new Set();
        window.refresh = () => { for (const listener of listeners) listener(); };
        const resident = (threadId, name) => ({
          type: 'thread', threadId, revision: 'opaque', watermark: 1, gaps: [], operations: [], requests: [],
          actors: [{ id: JSON.stringify(['thread', threadId]), name, provider: 'codex', status: 'running', parentId: null, link: 'root',
            startedAt: null, endedAt: null, files: [], work: [] }],
        });
        const rosters = { home: [resident('first', 'Aster'), resident('second', 'Briar')], away: [resident('other', 'Cleo')] };
        // T3 binds a client to the place, and to the thread only while that is its project.
        const clientFor = (projectId, threadId) => {
          const mayUse = scope => scope.threadId === undefined || (scope.threadId === threadId && scope.projectId === projectId);
          const availability = (...args) => ({ available: mayUse(args.at(-1)) });
          return {
            availability, commandAvailability: availability, projectCollectionAvailability: availability,
            watchProjectCollection: (_identity, _collection, { signal }) => new Promise(done => signal.addEventListener('abort', done)),
            async invoke(_identity, operation, _input, { scope, signal }) {
              window.calls.push({ operation: operation.localId, scope });
              if (!mayUse(scope)) return { ok: false, code: 'invalid-scope', retryable: false };
              if (operation.localId !== 'squad') return { ok: false, code: 'unavailable', retryable: true };
              while (window.held.has(scope.projectId) && !signal.aborted) await new Promise(next => setTimeout(next, 20));
              return { ok: true, value: { revision: 1, state: 'ready', next: null, threads: rosters[scope.projectId] } };
            },
          };
        };
        const clients = new Map();
        window.show = async ({ project, thread }) => {
          const here = thread?.projectId === project;
          const key = project + (here ? thread.threadId : '');
          if (!clients.has(key)) clients.set(key, clientFor(project, here ? thread.threadId : undefined));
          const tools = here && {
            scope: { environmentId: 'env', ...thread },
            activity: { subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); } },
            actions: { openResource: () => ({ status: 'completed' }) },
          };
          const standing = !thread ? { at: 'project' } : here ? { at: 'home', tools } : { at: 'visit', thread };
          root ??= createRoot(document.getElementById('root'));
          flushSync(() => root.render(createElement(FeatureClientProvider, { client: clients.get(key) },
            createElement(ProjectPanel, { place: { environmentId: 'env', projectId: project }, standing, session, bridge, pageBridge: bridge }))));
        };
      `);
      // The world's own packages resolve React beside them. One page has one React, which is the host's.
      return { resolve: { dedupe: ['react', 'react-dom'] },
        tools: { swc: { jsc: { transform: { react: { runtime: 'automatic' } } } } },
        source: { preEntry: [entry], define: {
        __TRACEDECAY_HAS_ENGINE__: 'false', __TRACEDECAY_IDENTITY__: JSON.stringify(identity),
      } } };
    },
  });
}

test.skipIf(!process.env.T3_ROOT)('a visit keeps the tools waiting with their text, and the next thread keeps the roster and the scene', async t => {
  const page = await openWorld(t);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const first = { threadId: 'first', projectId: 'home' }, second = { ...first, threadId: 'second' };
  const show = (next: Show) => page.evaluate(next => window.show(next), next);
  const calls = () => page.evaluate(() => window.calls.splice(0));
  const tools = page.locator('details.td-world-tools');
  const path = page.getByLabel('Repository path');
  const search = page.getByLabel('Search the summaries');
  const memory = page.getByLabel('Search project memory');
  const waiting = tools.getByText('They wait, with what you typed');

  await show({ project: 'home', thread: first });
  await page.locator('.td-town[data-ready="true"]').waitFor();
  await page.evaluate(() => { document.querySelector('canvas')!.dataset.kept = 'yes'; });
  await tools.locator(':scope > summary').click();
  await tools.getByText('Code impact and decisions', { exact: true }).click();
  await path.fill('src/unsent.rs');
  await tools.getByText('Project summaries', { exact: true }).click();
  await search.fill('half a question');
  await tools.getByText('Project memory', { exact: true }).click();
  await memory.fill('a fact to find');

  // Another project. Its world reads, and the thread's tools neither ask nor fail.
  await calls();
  await show({ project: 'away', thread: first });
  await waiting.waitFor();
  await page.getByRole('button', { name: /^(Residents|Agents)$/ }).first().waitFor();
  await page.waitForFunction(() => window.calls.some(({ scope }) => scope.projectId === 'away'));
  await page.evaluate(() => window.refresh());
  assert.equal(await tools.evaluate(element => (element as HTMLDetailsElement).open), true, 'Tools stays open');
  assert.equal(await path.isVisible(), false);
  assert.equal(await tools.getByText(/unavailable|interrupted|could not|denied/i).filter({ visible: true }).count(), 0, 'waiting is not an error');
  assert.deepEqual((await calls()).filter(({ scope }) => scope.threadId !== undefined), [], 'nothing asks for the thread during the visit');

  // Back home. The tools wait for the roster of this stay, then go on where they were.
  await page.evaluate(() => { window.held.add('home'); });
  await show({ project: 'home', thread: first });
  await tools.getByText('Its tools return after that').waitFor();
  assert.equal(await path.isVisible(), false);
  await page.evaluate(() => { window.held.clear(); });
  await path.waitFor();
  assert.equal(await path.inputValue(), 'src/unsent.rs');
  assert.equal(await search.inputValue(), 'half a question');
  assert.equal(await memory.inputValue(), 'a fact to find');
  await path.press('End');
  await page.keyboard.type('x');
  assert.equal(await path.inputValue(), 'src/unsent.rsx', 'the form works again');

  // Another thread of the same project. The roster stays although the next read has not answered.
  await page.evaluate(() => { window.held.add('home'); });
  await show({ project: 'home', thread: second });
  assert.equal(await page.getByText('Reading project evidence…').count(), 0);
  await page.getByRole('button', { name: 'Loom', exact: true }).waitFor();
  assert.equal(await tools.evaluate(element => (element as HTMLDetailsElement).open), false, 'the last thread’s Tools are gone');
  await tools.locator(':scope > summary').click();
  await tools.getByText('Code impact and decisions', { exact: true }).click();
  assert.equal(await path.inputValue(), '', 'no text passes from one thread to another');

  assert.equal(await page.locator('canvas').count(), 1);
  assert.equal(await page.locator('canvas').getAttribute('data-kept'), 'yes', 'one canvas from the first thread to the last');
  assert.equal(await page.evaluate(() => document.querySelector('canvas')!.getContext('webgl2')?.isContextLost()), false);
  assert.deepEqual(errors, []);
}, 60000);
