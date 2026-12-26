import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = process.env.T3_ROOT;
const skip = !root && 'T3_ROOT is not set';
const pageId = 'tracedecay/workspace/squad';
const origin = { environmentId: 'environment', projectId: 'alpha', threadId: 'origin-thread' };
const projects = [
  { projectId: 'alpha', label: 'Shared name' },
  { projectId: 'beta', label: 'Shared name' },
];
const forbidden = { ok: false, code: 'forbidden', retryable: false };
let loaded;

async function load() {
  if (loaded) return loaded;
  loaded = (async () => {
    const web = createRequire(join(root, 'apps/web/package.json'));
    const dashboard = createRequire(resolve(import.meta.dirname, '../../../dashboard/package.json'));
    const ts = dashboard('typescript-compiler');
    const { JSDOM } = dashboard('jsdom');
    const react = new Map(['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom', 'react-dom/client']
      .map(specifier => [specifier, pathToFileURL(web.resolve(specifier)).href]));
    registerHooks({
      resolve(specifier, context, next) {
        const url = react.get(specifier);
        if (url) return { url, shortCircuit: true, format: 'commonjs' };
        return next(specifier, context);
      },
      load(url, context, next) {
        if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
        // The browser bundler imports Three's typeface JSON without Node import attributes.
        if (url.endsWith('.typeface.json')) return {
          format: 'module', source: `export default ${readFileSync(fileURLToPath(url), 'utf8')};`, shortCircuit: true,
        };
        if (!url.endsWith('.tsx')) return next(url, context);
        const { outputText } = ts.transpileModule(readFileSync(fileURLToPath(url), 'utf8'), {
          fileName: fileURLToPath(url),
          compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023,
            verbatimModuleSyntax: true, allowImportingTsExtensions: true, rewriteRelativeImportExtensions: false },
        });
        return { format: 'module', source: outputText, shortCircuit: true };
      },
    });
    const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://127.0.0.1/', pretendToBeVisual: true });
    for (const key of ['window', 'document', 'navigator', 'Element', 'HTMLElement', 'Node', 'Event', 'MutationObserver'])
      Object.defineProperty(globalThis, key, { value: key === 'window' ? dom.window : dom.window[key], configurable: true });
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const [{ act, createElement }, { createRoot }, { FeatureClientProvider }, { uiPlugin }, { decisionResultKey },
      { ProjectNavigation, useProjectTravel }, { useRegionWalk }, { onSurface }] = await Promise.all([
      import('react'), import('react-dom/client'), import('@t3tools/plugin-api/feature-client'),
      import('../src/client.tsx'), import('../src/decisionSearchSource.ts'), import('../src/ProjectNavigation.tsx'),
      import('../../../dashboard/src/workspaces/agents/squad/village/RegionWalk.tsx'), import('./hostSurface.mjs'),
    ]);
    return { act, createElement, createRoot, FeatureClientProvider, uiPlugin, decisionResultKey, dom,
      ProjectNavigation, useProjectTravel, useRegionWalk, onSurface };
  })();
  return loaded;
}

function destinations(initial = projects, open = async () => ({ status: 'completed' })) {
  let snapshot = initial;
  const listeners = new Set();
  const calls = [];
  return {
    calls, listeners,
    navigation: {
      getSnapshot: () => snapshot,
      subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      async openProject(...args) { calls.push(args); return open(...args); },
    },
    update(next, notify = true) {
      snapshot = next;
      if (notify) for (const listener of listeners) listener();
    },
  };
}

async function mount(t, kind, props, read = async () => forbidden) {
  const { act, createElement, createRoot, FeatureClientProvider, uiPlugin, dom, onSurface } = await load();
  const calls = [];
  const client = {
    availability: () => ({ available: false }),
    commandAvailability: () => ({ available: false }),
    command() { throw new Error('Project travel must not issue a feature command'); },
    async invoke(_identity, operation, input, options) {
      calls.push({ operation: operation.localId, input, scope: options.scope, signal: options.signal });
      return read(operation, input, options);
    },
  };
  const activity = { subscribe: () => () => {} };
  const actions = {
    openResource() { throw new Error('Project travel must not reopen the originating request'); },
    openSource() { throw new Error('Project travel must not reopen the originating source'); },
  };
  const container = document.createElement('div');
  document.body.append(container);
  const view = createRoot(container);
  let mounted = true;
  const settle = () => act(() => new Promise(done => setTimeout(done, 0)));
  const render = async (next, destination = kind) => {
    const { Component } = uiPlugin.contributions.find(contribution => contribution.kind === destination);
    await act(() => view.render(createElement(FeatureClientProvider, { client }, createElement(onSurface(Component), {
      ...(destination === 'workspace.panel' && { activity, actions }), ...next,
    }))));
    await settle();
  };
  const unmount = async () => {
    if (mounted) { mounted = false; await act(() => view.unmount()); }
  };
  t.after(async () => { await unmount(); container.remove(); });
  const selector = () => container.querySelector('.td-project-navigation-controls select');
  const button = () => [...container.querySelectorAll('button')].find(button => button.textContent === 'Visit project');
  const select = async projectId => {
    await act(() => {
      selector().value = projectId;
      selector().dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
  };
  const click = async () => { await act(() => button().click()); await settle(); };
  await render(props);
  return { act, container, calls, selector, button, select, click, render, settle, unmount };
}

for (const kind of ['navigation.page', 'workspace.panel']) {
  test(`${kind} uses project IDs for duplicate names and keeps the current scope until the host remounts`,
    { skip, timeout: 30000 }, async t => {
      const host = destinations();
      const panel = await mount(t, kind, { scope: origin, projectNavigation: host.navigation });
      assert.deepEqual([...panel.selector().options].map(option => [option.value, option.textContent]), [
        ['alpha', 'Shared name · alpha (current)'], ['beta', 'Shared name · beta'],
      ]);
      assert.equal(panel.selector().value, 'alpha');
      assert.equal(panel.button().disabled, true);
      assert.equal(panel.calls.length, 1);
      const first = panel.calls[0];
      assert.deepEqual(first.scope, { type: 'project', environmentId: origin.environmentId, projectId: 'alpha' });
      await panel.select('beta');
      await panel.click();
      assert.deepEqual(host.calls, [['beta', pageId]], 'Only the target ID and this plugin page cross the boundary');
      assert.equal(first.signal.aborted, false, 'A callback completion does not rewrite the mounted project');
      assert.equal(panel.calls.length, 1);

      const next = { environmentId: origin.environmentId, projectId: 'beta' };
      await panel.render({ scope: next, projectNavigation: host.navigation }, 'navigation.page');
      assert.equal(first.signal.aborted, true, 'The departing project read is cancelled');
      assert.equal(panel.selector().value, 'beta');
      assert.equal(panel.button().disabled, true);
      assert.deepEqual(panel.calls.at(-1).scope, { type: 'project', environmentId: origin.environmentId, projectId: 'beta' });
      assert.equal(panel.calls.length, 2);
    });

  test(`${kind} keeps the current project view when project navigation is absent or removed`,
    { skip, timeout: 30000 }, async t => {
      const panel = await mount(t, kind, { scope: origin });
      assert.equal(panel.selector(), null);
      assert.match(panel.container.textContent, /Project evidence is unavailable for this project/);
      const world = panel.container.querySelector('.td-project-world');
      const first = panel.calls[0];
      const host = destinations();
      await panel.render({ scope: origin, projectNavigation: host.navigation });
      assert.ok(panel.selector());
      await panel.render({ scope: origin });
      assert.equal(panel.selector(), null);
      assert.equal(panel.container.querySelector('.td-project-world'), world);
      assert.equal(first.signal.aborted, false);
      assert.equal(panel.calls.length, 1, 'Capability changes do not restart current-project evidence');
      assert.equal(host.listeners.size, 0);
    });
}

test('live destination withdrawal clears selection, blocks a stale click, and shows host refusals',
  { skip, timeout: 30000 }, async t => {
    let complete;
    const host = destinations(projects, () => new Promise(resolve => { complete = resolve; }));
    const panel = await mount(t, 'workspace.panel', { scope: origin, projectNavigation: host.navigation });
    await panel.select('beta');
    host.update([projects[0]], false);
    await panel.click();
    assert.equal(host.calls.length, 0, 'The click rechecks a list withdrawn before notification');
    assert.equal(panel.selector().value, 'alpha');
    assert.match(panel.container.textContent, /This project is no longer available/);
    await panel.act(() => host.update(projects));
    assert.equal(panel.selector().value, 'alpha', 'Restored access does not restore the old destination choice');
    await panel.select('beta');
    await panel.click();
    assert.equal(panel.button().disabled, true);
    assert.equal(panel.selector().disabled, true);
    await panel.act(() => host.update([{ projectId: 'alpha', label: 'Renamed project' }]));
    await panel.act(() => complete({ status: 'refused', reason: 'permission-denied' }));
    assert.deepEqual(host.calls, [['beta', pageId]]);
    assert.equal(panel.selector().value, 'alpha');
    assert.match(panel.container.textContent, /Access to this project was withdrawn/);
    assert.match(panel.selector().textContent, /Renamed project \(current\)/);
    assert.doesNotMatch(panel.selector().textContent, /Shared name|beta/);
    await panel.act(() => host.update([]));
    assert.equal(panel.selector().disabled, true);
    assert.equal(panel.button().disabled, true);
    assert.match(panel.container.textContent, /Project navigation is unavailable/);
    assert.equal(panel.calls.length, 1, 'Travel refusal never reads another project');
  });

test('controller replacement and unmount ignore late project-navigation completions',
  { skip, timeout: 30000 }, async t => {
    let finishOld;
    let finishCurrent;
    const old = destinations(projects, () => new Promise(resolve => { finishOld = resolve; }));
    const current = destinations(projects, () => new Promise(resolve => { finishCurrent = resolve; }));
    const panel = await mount(t, 'navigation.page', { scope: origin, projectNavigation: old.navigation });
    await panel.select('beta');
    await panel.click();
    assert.match(panel.container.textContent, /Opening project/);
    await panel.render({ scope: origin, projectNavigation: current.navigation });
    assert.equal(old.listeners.size, 0);
    assert.equal(current.listeners.size, 1);
    assert.equal(panel.selector().value, 'alpha');
    assert.doesNotMatch(panel.container.textContent, /Opening project/);
    await panel.act(() => finishOld({ status: 'refused', reason: 'permission-denied' }));
    assert.doesNotMatch(panel.container.textContent, /Access to this project was withdrawn/);
    await panel.select('beta');
    await panel.click();
    await panel.unmount();
    assert.equal(current.listeners.size, 0);
    assert.equal(panel.calls[0].signal.aborted, true);
    await panel.act(() => finishCurrent({ status: 'completed' }));
    assert.equal(panel.container.childElementCount, 0);
    assert.deepEqual(old.calls, [['beta', pageId]]);
    assert.deepEqual(current.calls, [['beta', pageId]]);
  });

test('a page kept across projects starts every reading again and ignores the last project’s late replies',
  { skip, timeout: 30000 }, async t => {
    globalThis.__TRACEDECAY_HAS_ENGINE__ = true;
    t.after(() => { delete globalThis.__TRACEDECAY_HAS_ENGINE__; });
    const { uiPlugin } = await load();
    assert.equal(uiPlugin.contributions.find(({ kind }) => kind === 'navigation.page').retainAcrossProjects, true);
    const thread = id => ({ type: 'thread', threadId: id, revision: 'r', watermark: 1, operations: [], requests: [], gaps: [],
      actors: [{ id: JSON.stringify(['thread', id]), name: id + ' resident', provider: 'codex', parentId: null, link: 'root',
        status: 'running', startedAt: null, endedAt: null }] });
    const roster = id => ({ ok: true, value: { revision: 1, state: 'ready', next: null, threads: [thread(id)] } });
    const held = [];
    let hold = false;
    const read = async (operation, _input, { scope }) => operation.localId !== 'squad' ? forbidden
      : hold ? new Promise(resolve => held.push(() => resolve(roster(scope.projectId)))) : roster(scope.projectId);
    const at = projectId => ({ scope: { environmentId: origin.environmentId, projectId }, projectNavigation: destinations().navigation });
    const panel = await mount(t, 'navigation.page', at('alpha'), read);
    const board = panel.container.querySelector('.td-squad');
    assert.match(panel.container.textContent, /alpha resident/);
    hold = true;
    await panel.render(at('beta'));
    assert.equal(panel.container.querySelector('.td-squad'), board, 'The world stays mounted');
    assert.doesNotMatch(panel.container.textContent, /alpha resident/);
    assert.match(panel.container.textContent, /Reading project evidence/);
    assert.equal(panel.selector().value, 'beta');
    hold = false;
    await panel.render(at('alpha'));
    hold = true;
    await panel.render(at('beta'));
    await panel.act(() => held[0]());
    assert.doesNotMatch(panel.container.textContent, /alpha resident|beta resident/, 'A reply from the first visit to beta is not this visit’s');
    await panel.act(() => held.at(-1)());
    await panel.settle();
    assert.match(panel.container.textContent, /beta resident/);
    assert.equal(panel.container.querySelector('.td-squad'), board);
  });

test('a surface shows the scene that the last one parks, before its own roster arrives',
  { skip, timeout: 30000 }, async t => {
    globalThis.__TRACEDECAY_HAS_ENGINE__ = true;
    const { dom } = await load();
    const { crossingFor } = await import('../../../dashboard/src/workspaces/agents/squad/village/threadTravel.ts');
    class Observer { observe() {} disconnect() {} }
    const browser = { WebGL2RenderingContext: class {}, IntersectionObserver: Observer, ResizeObserver: Observer };
    Object.assign(globalThis, browser);
    dom.window.matchMedia = () => Object.assign(new dom.window.EventTarget(), { matches: true });
    t.after(() => { for (const key of ['__TRACEDECAY_HAS_ENGINE__', ...Object.keys(browser)]) delete globalThis[key]; });
    const pending = async () => new Promise(() => {});
    for (const [kind, followSession] of [['navigation.page'], ['workspace.panel'], ['workspace.panel', {}]]) {
      const presentation = Object.freeze({});
      const canvas = document.createElement('canvas');
      const renderer = { domElement: canvas, renderLists: { dispose() {} }, dispose() {}, forceContextLoss() {},
        getContext: () => ({ isContextLost: () => false }) };
      crossingFor(presentation).park(renderer, { close() {} },
        { origin: { pose: { path: 'hall', distance: 1, side: 0, facing: 1 } }, dispose() {} });
      t.after(crossingFor(presentation).release);
      // The stand-in renderer cannot draw, so the village gives the canvas up again soon after.
      let adopted = false;
      const watch = new MutationObserver(() => { adopted ||= !!canvas.closest('.td-town'); });
      watch.observe(document.body, { childList: true, subtree: true });
      const panel = await mount(t, kind, { scope: origin, presentation, ...(followSession && { followSession }),
        projectNavigation: destinations().navigation }, pending);
      assert.ok(panel.container.querySelector('.td-squad'), kind + ' shows its world at once');
      watch.disconnect();
      assert.ok(adopted, kind + ' adopts the parked canvas');
      assert.doesNotMatch(panel.container.textContent, /Opening streets/);
      await panel.unmount();
    }
  });

test('losing a project during a move takes its world away', { skip, timeout: 30000 }, async t => {
    globalThis.__TRACEDECAY_HAS_ENGINE__ = true;
    t.after(() => { delete globalThis.__TRACEDECAY_HAS_ENGINE__; });
    let refuse = false;
    const read = async operation => operation.localId !== 'squad' || refuse ? forbidden
      : { ok: true, value: { revision: 1, state: 'ready', next: null, threads: [] } };
    const at = projectId => ({ scope: { environmentId: origin.environmentId, projectId }, projectNavigation: destinations().navigation });
    const panel = await mount(t, 'navigation.page', at('alpha'), read);
    assert.ok(panel.container.querySelector('.td-squad'));
    refuse = true;
    await panel.render(at('beta'));
    await panel.settle();
    assert.equal(panel.container.querySelector('.td-squad'), null);
    assert.match(panel.container.textContent, /Project evidence is unavailable for this project/);
  });

test('replacing the host’s shared identity ends the visit, and its late arrival does not',
  { skip, timeout: 30000 }, async t => {
    globalThis.__TRACEDECAY_HAS_ENGINE__ = true;
    t.after(() => { delete globalThis.__TRACEDECAY_HAS_ENGINE__; });
    const read = async operation => operation.localId !== 'squad' ? forbidden
      : { ok: true, value: { revision: 1, state: 'ready', next: null, threads: [] } };
    for (const kind of ['navigation.page', 'workspace.panel']) {
      const props = { scope: origin, projectNavigation: destinations().navigation };
      const panel = await mount(t, kind, props, read);
      const world = panel.container.querySelector('.td-project-world');
      const presentation = Object.freeze({});
      await panel.render({ ...props, presentation });
      assert.equal(panel.container.querySelector('.td-project-world'), world);
      await panel.render(props);
      assert.equal(panel.container.querySelector('.td-project-world'), world);
      await panel.render({ ...props, presentation: Object.freeze({}) });
      assert.notEqual(panel.container.querySelector('.td-project-world'), world);
      await panel.unmount();
    }
  });

test('restoring the same controller after removal permits a fresh visit and ignores the old result',
  { skip, timeout: 30000 }, async t => {
    const pending = [];
    const host = destinations(projects, () => new Promise(resolve => pending.push(resolve)));
    const props = { scope: origin, projectNavigation: host.navigation };
    const panel = await mount(t, 'navigation.page', props);
    await panel.select('beta');
    await panel.click();
    await panel.render({ scope: origin });
    await panel.render(props);
    assert.equal(panel.selector().value, 'alpha');
    assert.equal(panel.selector().disabled, false);
    await panel.select('beta');
    await panel.click();
    assert.deepEqual(host.calls, [['beta', pageId], ['beta', pageId]]);
    await panel.act(() => pending[0]({ status: 'failed' }));
    assert.match(panel.container.textContent, /Opening project/);
    await panel.act(() => pending[1]({ status: 'completed' }));
    assert.equal(panel.selector().disabled, false);
    assert.doesNotMatch(panel.container.textContent, /Opening project|could not open/);
    assert.equal(panel.calls.length, 1, 'Restoring navigation does not restart the current project read');
  });

test('a destination replaced under the same ID and title withdraws its streets and rooms before another read',
  { skip, timeout: 30000 }, async t => {
    const { act, createElement, createRoot, ProjectNavigation, useProjectTravel, useRegionWalk, onSurface } = await load();
    globalThis.__TRACEDECAY_HAS_ENGINE__ = true;
    t.after(() => { delete globalThis.__TRACEDECAY_HAS_ENGINE__; });
    const entries = [{ path: 'src/index.ts', folder: false, files: 1, changed: 0, extension: '.ts' }];
    const survey = { checkoutId: 'beta-tree', branch: 'main', head: 'head', baseline: null, shallow: false, count: 1,
      total: 1, partial: false, observedAt: 1, tips: [], largest: [], changes: [], entries };
    const reads = [];
    const host = destinations([
      { ...projects[0], generation: 'alpha-1' }, { ...projects[1], label: 'Visited', generation: 'beta-1' },
    ]);
    let members = { alpha: [], beta: [{ key: 'a'.repeat(64), name: 'inner', path: 'inner', generation: 'one', repository: 'inner-id' }] };
    host.navigation.readProject = async (_identity, operation, input, options) => {
      // A listing names checkouts. It is not a street read.
      if (operation.localId === 'project-members') return members
        ? { ok: true, value: { members: members[options.scope.projectId], partial: false } } : { ok: false, code: 'timeout', retryable: true };
      reads.push([operation.localId, options.scope.projectId, ...(input.repository ? [input.repository] : [])]);
      if (operation.localId === 'project-land' && input.repository)
        return { ok: true, value: { gate: 2 ** 20 + 3, land: [{ band: 3, bands: 1, width: 1 }], settled: 3 } };
      if (operation.localId === 'project-land') return { ok: true, value: options.scope.projectId === 'beta'
        ? { gate: 1, land: [{ band: 2, bands: 1, width: 1 }], settled: 2 } : { gate: 0, land: [{ band: 1, bands: 1, width: 1 }], settled: 1 } };
      return operation.localId === 'project-map' ? { ok: true, value: survey } : forbidden;
    };
    let region;
    let travel;
    const inner = () => travel.places.filter(place => place.project === 'beta').map(place => place.label);
    function Region() {
      travel = useProjectTravel();
      region = useRegionWalk('scope', travel, 1);
      return null;
    }
    const container = document.createElement('div');
    const view = createRoot(container);
    t.after(() => act(() => view.unmount()));
    await act(() => view.render(createElement(onSurface(ProjectNavigation), {
      environmentId: origin.environmentId, projectId: origin.projectId, navigation: host.navigation,
    }, createElement(Region))));
    const visit = () => act(() => region.enter({ id: 'beta', label: 'Visited', group: origin.environmentId }));
    const doors = () => region.sites.filter(site => site.region?.project.id === 'beta').length;
    const rooms = () => [...region.directories.values()].filter(door => door.site.region?.project.id === 'beta' && door.read).length;
    await visit();
    assert.equal(doors(), 1);
    assert.equal(rooms(), 1);
    assert.deepEqual(inner(), ['inner']);
    // A checkout inside the project is read by its own address, and has no agents of its own.
    const [{ id }] = travel.places.filter(place => place.project === 'beta');
    const { signal } = new AbortController();
    await travel.readRegion(id, { directory: '', offset: 0, branches: false }, signal);
    assert.deepEqual(reads.at(-1), ['project-map', 'beta', 'inner-id']);
    const asked = reads.length;
    assert.deepEqual(await travel.readRegionSquad(id, undefined, signal), { state: 'unavailable' });
    assert.equal(reads.length, asked);
    // From here no listing answers, so only the replacement itself can withdraw them.
    members = undefined;
    const visited = reads.length;

    await act(() => host.update([
      { ...projects[0], generation: 'alpha-1' }, { ...projects[1], label: 'Visited', generation: 'beta-1' },
    ]));
    assert.equal(doors(), 1, 'A republished snapshot with the same incarnation keeps the visited street');
    assert.equal(rooms(), 1, 'A republished snapshot with the same incarnation keeps the open room');

    await act(() => host.update([
      { ...projects[0], generation: 'alpha-1' }, { ...projects[1], label: 'Visited', generation: 'beta-2' },
    ]));
    assert.equal(doors(), 0, 'The replaced root leaves no streets under the same ID and title');
    assert.equal(rooms(), 0, 'The replaced root leaves no open room reader');
    assert.deepEqual(inner(), [], 'The checkouts inside the replaced root leave with it');
    assert.equal(reads.length, visited, 'Withdrawal happens before any further destination read');
    await visit();
    assert.equal(doors(), 1);
    assert.deepEqual(reads.at(-2), ['project-map', 'beta']);
  });

test('another project’s agents are read in its own scope, bounded, and refused as a denial',
  { skip, timeout: 30000 }, async t => {
    const { act, createElement, createRoot, ProjectNavigation, useProjectTravel, onSurface } = await load();
    globalThis.__TRACEDECAY_HAS_ENGINE__ = true;
    t.after(() => { delete globalThis.__TRACEDECAY_HAS_ENGINE__; });
    const thread = id => ({ type: 'thread', threadId: id, revision: 'r', watermark: 1, operations: [], requests: [], gaps: [],
      actors: [{ id: JSON.stringify(['thread', id]), name: id, provider: 'codex', parentId: null, link: 'root',
        status: 'running', startedAt: null, endedAt: null }] });
    const reads = [];
    let reply = input => ({ ok: true, value: { revision: 3, state: 'ready', threads: [thread('t' + (input.cursor?.afterKey ?? 0))],
      next: { revision: 3, afterKey: String(Number(input.cursor?.afterKey ?? 0) + 1) } } });
    const host = destinations();
    host.navigation.readProject = async (_identity, operation, input, options) => {
      if (operation.localId === 'project-members') return forbidden;
      reads.push([operation.localId, options.scope, input]);
      return reply(input);
    };
    let travel;
    function Travel() { travel = useProjectTravel(); return null; }
    const view = createRoot(document.createElement('div'));
    t.after(() => act(() => view.unmount()));
    const render = () => act(() => view.render(createElement(onSurface(ProjectNavigation), {
      environmentId: origin.environmentId, projectId: origin.projectId, navigation: host.navigation,
    }, createElement(Travel))));
    await render();
    const reader = travel.readRegionSquad;
    const { signal } = new AbortController();
    const ready = await reader('beta', undefined, signal);
    assert.equal(ready.state, 'ready');
    assert.equal(ready.revision, 3);
    assert.deepEqual(ready.squad.actors.map(actor => actor.name), ['t0', 't1', 't2', 't3']);
    assert.equal(ready.squad.coverage.actors, 'partial', 'An unread page is reported, not hidden');
    assert.equal(reads.length, 4, 'A neighbor never reads its whole history');
    assert.ok(reads.every(([id, scope]) => id === 'squad' && scope.type === 'project' && scope.projectId === 'beta' &&
      scope.environmentId === origin.environmentId && !('threadId' in scope)));
    reply = input => ({ ok: true, value: { revision: input.knownRevision, state: 'unchanged', threads: [], next: null } });
    assert.deepEqual(await reader('beta', 3, signal), { state: 'unchanged' });
    assert.deepEqual(reads.at(-1)[2], { knownRevision: 3 });
    for (const [code, state] of [['forbidden', 'denied'], ['invalid-scope', 'denied'], ['incompatible', 'unavailable'], ['cancelled', 'waiting']]) {
      reply = () => ({ ok: false, code, retryable: false });
      assert.deepEqual(await reader('beta', 3, signal), { state }, code);
    }
    await render();
    assert.equal(travel.readRegionSquad, reader, 'A render does not restart the reads');
  });

test('a selected decision can travel without forwarding its thread, result or source actions',
  { skip, timeout: 30000 }, async t => {
    const { decisionResultKey } = await load();
    const host = destinations();
    const panel = await mount(t, 'navigation.page', {
      scope: origin, projectNavigation: host.navigation, resultKey: decisionResultKey('src/account.ts', 7),
      actions: {
        openSource() { throw new Error('A project change must not carry the source action'); },
        openRuntimeRequest() { throw new Error('A project change must not carry the runtime request'); },
      },
    }, async operation => operation.localId === 'decision-search' ? { ok: true, value: { state: 'ready', decisions: [
      { path: 'src/account.ts', revision: 7, note: 'Origin-only decision' },
    ] } } : forbidden);
    assert.match(panel.container.textContent, /Origin-only decision/);
    const decision = panel.calls[0];
    assert.deepEqual(decision.scope, origin);
    await panel.select('beta');
    await panel.click();
    assert.deepEqual(host.calls, [['beta', pageId]]);
    await panel.render({ scope: { environmentId: origin.environmentId, projectId: 'beta' }, projectNavigation: host.navigation });
    assert.equal(decision.signal.aborted, true);
    assert.doesNotMatch(panel.container.textContent, /Origin-only decision|src\/account.ts/);
    assert.equal(panel.calls.length, 2);
    assert.deepEqual(panel.calls.at(-1).scope, { type: 'project', environmentId: origin.environmentId, projectId: 'beta' });
    assert.equal(panel.selector().value, 'beta');
  });

test('the project page restores the lead request once when the host confirms focus after departure',
  { skip, timeout: 30000 }, async t => {
    globalThis.__TRACEDECAY_HAS_ENGINE__ = true;
    t.after(() => { delete globalThis.__TRACEDECAY_HAS_ENGINE__; });
    const scope = { environmentId: 'env', projectId: 'library' };
    const owner = { ...scope, threadId: 'lead', requestId: 'library-review' };
    const actor = (name, parent) => ({
      name, id: JSON.stringify(['thread', name.toLowerCase()]), provider: 'codex', parentId: parent?.id ?? null,
      link: parent ? 'linked' : 'root', status: 'waiting', startedAt: null, endedAt: null,
    });
    const lead = actor('Lead');
    const tester = actor('Tester', lead);
    const reviewer = actor('Reviewer', tester);
    const id = 'a'.repeat(64) + '.' + 'f'.repeat(64);
    const read = async operation => {
      if (operation.localId === 'project-map') return { ok: true, value: {
        source: 'workspace', checkoutId: '0'.repeat(64), branch: null, head: null, baseline: null, shallow: false,
        count: 0, total: 0, partial: true, observedAt: 1, tips: [], largest: [], changes: [], entries: [],
      } };
      if (operation.localId === 'project-repositories') return { ok: true, value: { repositories: [{ id, name: 'api' }] } };
      return operation.localId === 'squad' ? { ok: true, value: {
        revision: 1, state: 'ready', next: null, threads: [{
          type: 'thread', threadId: 'lead', revision: '1', watermark: 1, gaps: [],
          actors: [lead, tester, reviewer], operations: [], requests: [{
            owner: { ...owner, requestId: 'build' }, kind: 'command', reason: 'Check the build',
            implicated: { actorId: lead.id, precision: 'exact' }, response: { type: 'live' },
          }, {
            owner, kind: 'command', reason: 'Check the library changes',
            implicated: { actorId: reviewer.id, precision: 'ancestor' }, response: { type: 'live' },
          }],
        }],
      } } : forbidden;
    };
    let focus = Promise.withResolvers();
    const opened = [];
    const props = { scope, actions: { openRuntimeRequest(request) { opened.push(request); return focus.promise; } } };
    const visit = () => mount(t, 'navigation.page', props, read);
    const first = await visit();
    const card = container => [...container.querySelectorAll('li.td-squad-request')]
      .find(row => row.textContent.includes(owner.requestId));
    const button = container => card(container).querySelector('button[aria-describedby]');
    await first.act(() => first.container.querySelector('[aria-label="Requests"]').click());
    await first.act(() => card(first.container).querySelector('.td-squad-link').click());
    await first.act(() => button(first.container).click());
    assert.deepEqual(opened, [{ kind: 'runtime-request', ...owner }]);
    await first.unmount();
    await first.act(async () => focus.resolve({ status: 'completed' }));
    const back = await visit();
    assert.match(back.container.querySelector('[aria-label="Selected agent"]').textContent, /Reviewer/);
    assert.equal(document.activeElement.tagName, 'BUTTON');
    assert.equal(document.activeElement.textContent, 'Open request');
    assert.equal(document.activeElement, button(back.container));
    await back.unmount();
    const again = await visit();
    assert.notEqual(document.activeElement, button(again.container));
    assert.equal(opened.length, 1);

    await again.act(() => document.dispatchEvent(new window.Event('visibilitychange')));
    await again.settle();
    assert.ok(again.selector());
    focus = Promise.withResolvers();
    await again.act(() => button(again.container).click());
    assert.equal(opened.length, 2);
    for (const value of [id, '']) {
      await again.select(value);
      assert.equal(again.selector().value, value);
    }
    await again.unmount();
    await again.act(async () => focus.resolve({ status: 'completed' }));
    const changed = await visit();
    assert.notEqual(document.activeElement, button(changed.container),
      'A round trip to another repository cancels the pending return');
    // A page that stays mounted returns to the request only once its roster names it.
    focus = Promise.withResolvers();
    if (!card(changed.container)) await changed.act(() => changed.container.querySelector('[aria-label="Requests"]').click());
    await changed.act(() => button(changed.container).click());
    await changed.render({ ...props, scope: { ...scope, projectId: 'elsewhere' } });
    await changed.act(async () => focus.resolve({ status: 'completed' }));
    await changed.render(props);
    await changed.settle();
    assert.ok(document.activeElement === button(changed.container), 'The kept page returns to its request');
    // Without a request to return to, a second visit still shows the agent that was chosen here.
    await changed.render({ ...props, scope: { ...scope, projectId: 'elsewhere' } });
    assert.equal(changed.container.querySelector('[aria-label="Selected agent"]'), null);
    await changed.render(props);
    await changed.settle();
    assert.match(changed.container.querySelector('[aria-label="Selected agent"]').textContent, /Reviewer/);
  });

test('an open that a later one overtakes is not a failure, and a refused one is', { skip, timeout: 30000 }, async t => {
  const { act, createElement, createRoot, ProjectNavigation, useProjectTravel, onSurface } = await load();
  const host = destinations();
  let reply;
  const calls = [];
  const actions = Object.fromEntries(['openSource', 'openRuntimeRequest'].map(name =>
    [name, async request => { calls.push([name, request.projectId]); return reply; }]));
  let travel;
  function Travel() { travel = useProjectTravel(); return null; }
  const view = createRoot(document.createElement('div'));
  t.after(() => act(() => view.unmount()));
  await act(() => view.render(createElement(onSurface(ProjectNavigation), { environmentId: 'environment', projectId: 'alpha',
    navigation: host.navigation, scope: origin, actions }, createElement(Travel))));
  // An older host has no action hook, and its world keeps the visit to the other project.
  if (!('usePluginActions' in await import('@t3tools/plugin-api/ui'))) return assert.equal(travel.openSource, undefined);
  const owner = { environmentId: 'environment', projectId: 'beta', threadId: 'worker', requestId: 'r1' };
  const actor = { id: JSON.stringify(['thread', 'worker']), checkout: { id: 'tree', digest: 'a'.repeat(64) } };
  for (const open of [() => travel.openRequest(owner), () => travel.openSource('beta', actor, 'src/main.ts')]) {
    reply = { status: 'refused', reason: 'inactive' };
    await open();
    reply = { status: 'refused', reason: 'unavailable' };
    await assert.rejects(open(), /T3 could not open/);
  }
  host.update([{ projectId: 'alpha', label: 'Alpha' }]);
  const before = calls.length;
  await assert.rejects(travel.openRequest(owner), /no longer available/);
  assert.equal(calls.length, before, 'A withdrawn project is never asked');
});
