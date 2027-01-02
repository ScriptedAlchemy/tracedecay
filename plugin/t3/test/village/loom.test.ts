import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Actor } from '../../../../dashboard/src/workspaces/agents/squad/model.ts';
import { formatMoment } from '../../../../dashboard/src/workspaces/loom/tracks.ts';
import { test } from '@rstest/core';
import type { ReactNode } from 'react';
import { activityCursor, cyclicParentage, observationTime, projectThreads } from '../../src/loom/project.ts';
import { threadScene } from '../../src/loom/scene.ts';
import { squadForProject, threadKey } from '../../src/projection.ts';
import type { ThreadSummary } from '../../src/schema.ts';

const start = Date.parse('2026-03-04T12:00:00.000Z') / 1000;
const seconds = (minute: number) => start + minute * 60;
const at = (minute: number) => new Date(seconds(minute) * 1000).toISOString();
type Row = ThreadSummary['actors'][number];
const row = (id: string, over: Partial<Row> = {}): Row => ({
  id: threadKey(id), name: id, provider: 'codex', parentId: null, link: 'root', status: null, startedAt: null, endedAt: null, ...over,
});
/** The record a parent thread holds of a thread that it delegated to. */
const delegation = (id: string, parent: string, over: Partial<Row> = {}) =>
  row(id, { childThreadId: id, parentId: threadKey(parent), link: 'linked', status: 'completed', startedAt: at(10), endedAt: at(30), ...over });
const thread = (threadId: string, actors: Row[], over: Partial<ThreadSummary> = {}): ThreadSummary => ({
  type: 'thread', threadId, revision: '1', watermark: 1, actors, operations: [], requests: [], gaps: [], ...over,
});
const project = (...threads: ThreadSummary[]) => {
  const squad = squadForProject('scope', threads, false);
  return { squad, threads, ...projectThreads({ squad, threads }) };
};

const lead = row('lead', {
  startedAt: at(0), tools: [{ id: 'suite', at: at(40), kind: 'test', status: 'completed', checkoutId: null, exitCode: 0 }],
});
const child = row('child', {
  provider: 'claudeAgent', parentId: threadKey('lead'), link: 'linked', startedAt: at(12),
  files: [{ id: 'edit', path: 'src/a.ts', at: at(25), kind: 'file_change', status: 'completed', checkoutId: null }],
});
const message = { messageId: 'message', senderThreadId: 'lead', recipientThreadId: 'child', at: at(20) };
const pair = () => project(thread('lead', [lead, delegation('child', 'lead')]), thread('child', [child], { deliveries: [message] }));

test('a lead and its delegate become two lanes, one link and their dated activity', () => {
  const { projection, stops, weave, problems } = pair();
  assert.deepEqual(projection.lanes.map(({ sessionId, provider, parentId, depth, isSubagent, start, end, messages, editedFileCount }) =>
    ({ sessionId, provider, parentId, depth, isSubagent, start, end, messages, editedFileCount })), [
    { sessionId: 'lead', provider: 'codex', parentId: null, depth: 0, isSubagent: false,
      start: seconds(0), end: seconds(40), messages: 0, editedFileCount: 0 },
    { sessionId: 'child', provider: 'claudeAgent', parentId: threadKey('lead'), depth: 1, isSubagent: true,
      start: seconds(10), end: seconds(30), messages: 1, editedFileCount: 1 },
  ]);
  assert.deepEqual(projection.extent, { start: seconds(0), end: seconds(40) });
  assert.deepEqual(projection.relations.map(({ id: _id, ...link }) => link), [{
    kind: 'spawn', fromLaneId: threadKey('lead'), toLaneId: threadKey('child'), time: seconds(10), grade: 'explicit', basis: 'lead → child',
  }]);
  assert.deepEqual(stops.map(stop => [(stop.time - start) / 60, stop.laneId, stop.kind, stop.detail]), [
    [0, threadKey('lead'), 'session_start', null],
    [10, threadKey('lead'), 'spawn', null],
    [10, threadKey('child'), 'session_start', null],
    [12, threadKey('child'), 'session_start', null],
    [20, threadKey('child'), 'message_other', 'From lead'],
    [25, threadKey('child'), 'file_edit', 'src/a.ts'],
    [30, threadKey('child'), 'session_end', null],
    [40, threadKey('lead'), 'test_run', 'Exit code 0'],
  ]);
  assert.deepEqual(weave.map(({ lane, fork }) => [lane.sessionId, fork?.fromLaneId]), [['lead', undefined], ['child', threadKey('lead')]]);
  assert.deepEqual(problems, []);
});

test('the scene at a message draws the delegation and nothing that came later', () => {
  const { projection, stops } = pair();
  const stop = stops.find(({ kind }) => kind === 'message_other')!;
  const scene = threadScene(projection, 900, null, stop);
  assert.deepEqual(scene.nodes.map(({ id }) => id).sort(), stops.filter(({ time }) => time <= seconds(20)).map(({ id }) => id).sort());
  assert.deepEqual(scene.paths.filter(({ kind }) => kind === 'spawn').map(({ fromId, toId }) => [fromId, toId]), [[threadKey('lead'), threadKey('child')]]);
  const reached = scene.nodes.find(({ id }) => id === stop.id)!;
  assert.deepEqual([scene.cursor?.laneId, scene.cursor?.x], [threadKey('child'), reached.x]);
  assert.equal(threadScene(projection, 900, null, null).nodes.length, stops.length);
});

test('a link that the records contradict is hidden and named, and both threads stay', () => {
  const own = (id: string) => row(id, { startedAt: at(5) });
  const cases: [problem: string, ThreadSummary[]][] = [
    ['Cyclic delegations are hidden.', [thread('lead', [own('lead'), delegation('child', 'lead')]), thread('child', [own('child'), delegation('lead', 'child')])]],
    ['Conflicting delegation links are hidden.', [thread('lead', [own('lead'), delegation('child', 'lead')]),
      thread('child', [{ ...own('child'), parentId: threadKey('other'), link: 'linked' }]), thread('other', [own('other')])]],
    ['Ambiguous delegations are hidden.', [thread('lead', [own('lead'), delegation('child', 'lead')]), thread('child', [own('child')]),
      thread('other', [own('other'), delegation('child', 'other')])]],
    ['Inconsistent delegation dates are hidden.', [thread('lead', [own('lead'), delegation('child', 'lead', { endedAt: at(9) })]), thread('child', [own('child')])]],
  ];
  for (const [problem, threads] of cases) {
    const { projection, problems, stops } = project(...threads);
    assert.deepEqual(problems, [problem]);
    assert.deepEqual(projection.relations, [], problem);
    assert.deepEqual(projection.lanes.map(({ sessionId, parentId }) => [sessionId, parentId]), threads.map(({ threadId }) => [threadId, null]), problem);
    assert.ok(stops.every(({ kind }) => kind !== 'spawn'), problem);
  }
});

test('an observation with a bad timestamp is reported and makes no event', () => {
  const tool = lead.tools![0]!;
  for (const bad of ['yesterday', '2026-02-30T09:00:00.000Z', '2026-03-04', '2026-03-04T12:20:00']) {
    const { stops, problems, projection } = project(
      thread('lead', [{ ...lead, tools: [tool, { ...tool, id: 'bad', at: bad }] }]),
      thread('child', [child], { deliveries: [{ ...message, at: bad }] }));
    assert.deepEqual(stops.map(({ ref, kind }) => [kind, ref]),
      [['session_start', 'lead'], ['session_start', 'child'], ['file_edit', JSON.stringify(['edit', 'src/a.ts'])], ['test_run', 'suite']], bad);
    assert.deepEqual(projection.extent, { start: seconds(0), end: seconds(40) }, bad);
    assert.deepEqual(problems, ['Some observations had invalid dates.'], bad);
  }
});

test('only canonical worker timestamps reach the time axis, preserving milliseconds', () => {
  for (const ms of [0, 1, 999, 1_782_698_304_567]) {
    assert.equal(observationTime(new Date(ms).toISOString()), ms / 1000);
  }
  for (const value of [null, '', 'yesterday', '2026-02-30T09:00:00.000Z', '2026-01-01', '2026-01-01T00:00:00']) {
    assert.equal(observationTime(value), null);
  }
});

test('pinned observation identity survives reordering and expiry never selects a replacement', () => {
  const before = [{ id: 'a' }, { id: 'b' }];
  const after = [{ id: 'c' }, ...before, { id: 'd' }];
  assert.equal(activityCursor(before, 'b'), 1);
  assert.equal(activityCursor(after, 'b'), 2);
  assert.equal(activityCursor(after.filter(item => item.id !== 'b'), 'b'), -1);
  assert.equal(activityCursor(before, null), 1);
  assert.equal(activityCursor(after, null), 3);
  assert.equal(activityCursor([], null), -1);
});

test('a truncated or empty project never produces a thread, time extent or replay target', () => {
  for (const partial of [false, true]) {
    const squad = squadForProject('scope', [], partial);
    const result = projectThreads({ squad, threads: [] });
    assert.equal(result.projection.extent, null);
    assert.deepEqual(result.weave, []);
    assert.deepEqual(result.stops, []);
    assert.deepEqual(result.projection.relations, []);
    for (const width of [320, 1280]) {
      const model = threadScene(result.projection, width, null, null);
      assert.equal(model.cursor, null);
      assert.deepEqual(model.nodes, []);
      assert.deepEqual(model.lanes, []);
    }
  }
});

test('delegation links reject self-edges and longer cycles without crossing missing parents', () => {
  const graph = new Map<string, Pick<Actor, 'link' | 'parentId'>>([
    ['a', { link: 'linked', parentId: 'b' }],
    ['b', { link: 'linked', parentId: 'c' }],
  ]);
  assert.equal(cyclicParentage('a', graph), false);
  graph.set('c', { link: 'linked', parentId: 'c' });
  assert.equal(cyclicParentage('c', graph), true);
  graph.set('c', { link: 'linked', parentId: 'a' });
  assert.equal(cyclicParentage('a', graph), true);
  graph.set('c', { link: 'missing_parent', parentId: 'a' });
  assert.equal(cyclicParentage('a', graph), false);
});

type ReactDomClient = { createRoot(container: Element): { render(node: ReactNode): void; unmount(): void } };

// Mounts the real screen in jsdom with the T3 web app's React. TSX is transpiled in memory.
// jsdom has no canvas or layout, so the field is 900 by 500 pixels and its drawing calls do nothing.
async function loadLoom() {
  const web = createRequire(join(process.env.T3_ROOT!, 'apps/web/package.json'));
  const dashboard = createRequire(resolve(import.meta.dirname, '../../../../dashboard/package.json'));
  const ts = dashboard('typescript-compiler');
  const { JSDOM } = dashboard('jsdom');
  const react = new Map(['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom', 'react-dom/client']
    .map(specifier => [specifier, pathToFileURL(web.resolve(specifier)).href]));
  registerHooks({
    resolve(specifier, context, next) {
      const url = react.get(specifier);
      return url ? { url, shortCircuit: true, format: 'commonjs' } : next(specifier, context);
    },
    load(url, context, next) {
      if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
      if (!url.endsWith('.tsx')) return next(url, context);
      const { outputText } = ts.transpileModule(readFileSync(fileURLToPath(url), 'utf8'), {
        fileName: fileURLToPath(url),
        compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023,
          verbatimModuleSyntax: true, allowImportingTsExtensions: true, rewriteRelativeImportExtensions: false },
      });
      return { format: 'module', source: outputText, shortCircuit: true };
    },
  });
  const { window } = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://127.0.0.1/', pretendToBeVisual: true });
  const gradient = { addColorStop() {} };
  const context = new Proxy({}, { get: (_, name) => () => name === 'measureText' ? { width: 50 } : gradient, set: () => true });
  window.HTMLCanvasElement.prototype.getContext = () => context;
  const globals = { window, ResizeObserver: class {
    constructor(private readonly callback: (entries: object[]) => void) {}
    observe() { this.callback([{ contentRect: { width: 900, height: 500 } }]); }
    disconnect() {}
  }, CanvasRenderingContext2D: class {}, IS_REACT_ACT_ENVIRONMENT: true };
  for (const key of ['document', 'navigator', 'HTMLElement', 'Node', 'Event', 'Image', 'MutationObserver', 'AbortController', 'requestAnimationFrame', 'cancelAnimationFrame'])
    Object.defineProperty(globalThis, key, { value: window[key], configurable: true });
  Object.assign(globalThis, globals);
  const [{ act, createElement }, { createRoot }, { ThreadLoom }] = await Promise.all([
    import('react'), // The plugin has no react-dom types. The assertion keeps the specifier literal for the bundler.
    import('react-dom/client' as string) as Promise<ReactDomClient>, import('../../src/loom/ThreadLoom.tsx'),
  ]);
  return { act, createElement, createRoot, ThreadLoom, window };
}

test.skipIf(!process.env.T3_ROOT)('a person picks a delegation in the Loom, zooms, steps back and returns to the village', { timeout: 30_000 }, async t => {
  const { act, createElement, createRoot, ThreadLoom, window } = await loadLoom();
  const { squad, threads } = pair();
  let closed = 0;
  const container: HTMLElement = window.document.querySelector('#root');
  const root = createRoot(container);
  t.onTestFinished(() => act(async () => root.unmount()));
  const draw = () => act(async () => { for (let i = 0; i < 2; i++) await new Promise(window.requestAnimationFrame); });
  const press = async (target: Element | undefined, event: Event = new window.MouseEvent('click', { bubbles: true })) => {
    assert.ok(target);
    await act(async () => { target.dispatchEvent(event); });
    await draw();
  };
  const find = (selector: string, text = '') => [...container.querySelectorAll(selector)].find(element => element.textContent?.includes(text));
  const shown = () => [find('.loom-clock small')?.textContent, find('.loom-reading strong')?.textContent];
  const frames = (from: number, to: number) => assert.ok(find('.td-thread-coverage summary')?.textContent
    ?.endsWith(`${formatMoment(seconds(from))} – ${formatMoment(seconds(to))}`), `${from} to ${to}: ${find('.td-thread-coverage summary')?.textContent}`);
  const choice = () => container.querySelector('select')?.value;
  const escape = () => press(container.querySelector('[role=listbox]')!, new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

  await act(async () => root.render(createElement(ThreadLoom, { snapshot: { squad, threads }, notice: null, currentId: undefined, onClose: () => { closed++; } })));
  await draw();
  assert.deepEqual(shown(), ['Following latest', 'lead · test · completed']);
  frames(-1, 41);

  await press(find('[role=option]', 'lead → child'));
  assert.equal(choice(), threadKey('child'));
  assert.deepEqual(shown(), ['Following latest', 'child · Delegation ended']);
  frames(7.4, 32.6); // The 20 minutes of the delegation, 8% around them and a minute on each side.
  await press(find('button[aria-label="Zoom in"]'));
  frames(18.7, 31.3); // Half as wide around minute 30, which is being read.
  await press(find('button', 'Fit'));
  frames(-1, 41);

  await press(find('button[aria-label="Previous observation"]'));
  await press(find('button[aria-label="Previous observation"]'));
  assert.deepEqual(shown(), ['Paused', 'child · Message received']);
  assert.match(find('.loom-reading')?.textContent ?? '', /3\/5 · From lead/);
  await press(find('button', 'Follow latest'));
  assert.deepEqual(shown(), ['Following latest', 'child · Delegation ended']);

  await escape();
  assert.deepEqual([choice(), closed], ['', 0]);
  await escape();
  assert.equal(closed, 1);
});
