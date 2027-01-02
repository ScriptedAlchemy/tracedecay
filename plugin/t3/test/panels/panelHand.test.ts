import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { openPanel } from '../openPanel.mjs';

type Scope = { environmentId: string; projectId: string; threadId?: string };
type Thread = { threadId: string; projectId: string };
type Show = { project: string; thread?: Thread; returning?: boolean };
declare const window: Window & {
  mount: (client: unknown, state: unknown) => Promise<void>;
  show: (next: Show) => Promise<void>;
  calls: { operation: string; scope: Scope }[];
  /** Holds the roster of a project until the test lets it through. */
  held: Set<string>;
  refresh: () => void;
  trips: string[];
  drawn: number;
};

/** Moves one mounted world as T3 does: a client for each stay and thread, and everything else as new props. */
const install = () => {
  const listeners = new Set<() => void>();
  const resident = (threadId: string, name: string) => ({
    type: 'thread', threadId, revision: 'opaque', watermark: 1, gaps: [], operations: [], requests: [],
    actors: [{ id: JSON.stringify(['thread', threadId]), name, provider: 'codex', status: 'running', parentId: null, link: 'root',
      startedAt: null, endedAt: null, files: [], work: [] }],
  });
  const rosters: Record<string, object[]> = { home: [resident('first', 'Aster'), resident('second', 'Briar')], away: [resident('other', 'Cleo')] };
  const clientFor = (projectId: string, threadId?: string) => {
    const mayUse = (scope: Scope) => scope.threadId === undefined || (scope.threadId === threadId && scope.projectId === projectId);
    const availability = (...args: unknown[]) => ({ available: mayUse(args.at(-1) as Scope) });
    return {
      availability, commandAvailability: availability, projectCollectionAvailability: availability,
      watchProjectCollection: (_identity: unknown, _collection: string, { signal }: { signal: AbortSignal }) =>
        new Promise(done => signal.addEventListener('abort', done)),
      async invoke(_identity: unknown, operation: { localId: string }, _input: unknown, { scope, signal }: { scope: Scope; signal: AbortSignal }) {
        window.calls.push({ operation: operation.localId, scope });
        if (!mayUse(scope)) return { ok: false, code: 'invalid-scope', retryable: false };
        if (operation.localId !== 'roster') return { ok: false, code: 'unavailable', retryable: true };
        while (window.held.has(scope.projectId) && !signal.aborted) await new Promise(next => setTimeout(next, 20));
        return { ok: true, value: { revision: 1, state: 'ready', next: null, threads: rosters[scope.projectId] } };
      },
    };
  };
  const listed = [{ projectId: 'home', label: 'Home' }, { projectId: 'away', label: 'Away' }];
  window.calls = [];
  window.held = new Set();
  window.trips = [];
  window.drawn = 0;
  window.refresh = () => { for (const listener of listeners) listener(); };
  let stays = 0, at: Show | undefined, client: unknown;
  window.show = async next => {
    const { project, thread, returning } = next;
    const here = thread?.projectId === project ? thread : undefined;
    if (at?.project !== project) stays++;
    if (at?.project !== project || at.thread?.threadId !== thread?.threadId) client = clientFor(project, here?.threadId);
    at = next;
    await window.mount(client, {
      scope: { environmentId: 'env', projectId: project, threadId: here?.threadId }, stay: String(stays),
      activity: { subscribe(listener: () => void) { listeners.add(listener); return () => listeners.delete(listener); } },
      ...(thread && !here && { away: thread }), returning,
      projects: { getSnapshot: () => listed, subscribe: () => () => {} },
      async back() {
        window.trips.push(thread!.projectId);
        await window.show({ ...next, returning: true });
        await window.show({ project: thread!.projectId, thread: thread! });
        return { status: 'completed' };
      },
      ready() { window.drawn++; },
    });
  };
};

test.skipIf(!process.env.T3_ROOT)('a visit keeps the tools waiting with their text, and the next thread keeps the roster and the scene', async t => {
  const page = await openPanel(t, { pageOptions: { reducedMotion: 'reduce' } });
  await page.evaluate(install);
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
  await page.waitForFunction(() => window.drawn === 1);
  const back = page.getByRole('button', { name: 'Return', exact: true });
  assert.equal(await back.count(), 0, 'the thread is at home');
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
  await back.click();
  await back.waitFor({ state: 'detached' });
  assert.deepEqual(await page.evaluate(() => window.trips), ['home']);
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
  assert.equal(await page.evaluate(() => window.drawn), 1, 'T3 hears once that the world is drawn');
  assert.deepEqual(errors, []);
}, 60000);
