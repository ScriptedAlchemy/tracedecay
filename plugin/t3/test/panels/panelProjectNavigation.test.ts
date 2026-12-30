import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { join, resolve } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import type { FeatureClient } from '@t3tools/plugin-api/feature-client';
import type { PluginProjectDestination, PluginProjectNavigation, WorkspaceActionResult }
  from '@t3tools/plugin-api/ui';
import type { ComponentType, ReactNode } from 'react';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { identity } from '../../src/schema.ts';

const root = process.env.T3_ROOT;
const skip = !root && 'T3_ROOT is not set';
const pageId = 'tracedecay/workspace/squad';
const origin = { environmentId: 'environment', projectId: 'alpha', threadId: 'origin-thread' };
const projects: [PluginProjectDestination, PluginProjectDestination] = [
  { projectId: 'alpha', label: 'Shared name' },
  { projectId: 'beta', label: 'Shared name' },
];
const forbidden = { ok: false, code: 'forbidden', retryable: false };

type PageKind = 'navigation.page' | 'workspace.panel';
type Root = { render: (node: ReactNode) => void; unmount: () => void };
type ReadScope = { type?: string; environmentId: string; projectId: string; threadId?: string };
type ReadInput = { knownRevision?: number; cursor?: { afterKey?: string }; repository?: string };
type Read = (operation: { localId: string }, input: ReadInput,
  options: { scope: ReadScope; signal: AbortSignal }) => Promise<object>;
type Call = { operation: string; input: ReadInput; scope: ReadScope; signal: AbortSignal };
type Navigation = { -readonly [Key in keyof PluginProjectNavigation]: PluginProjectNavigation[Key] };
type OpenProject = Navigation['openProject'];
type PageProps = {
  scope: { environmentId: string; projectId: string; threadId?: string };
  projectNavigation?: Navigation;
  presentation?: object;
  followSession?: object;
  resultKey?: string;
  actions?: object;
};

// A host double with only the members the code under test calls.
const partial = <Host>(members: object) => members as Host;

let loaded: ReturnType<typeof loadModules> | undefined;

function load() {
  return loaded ??= loadModules();
}

async function loadModules() {
    assert.ok(root);
    const web = createRequire(join(root, 'apps/web/package.json'));
    const dashboard = createRequire(resolve(import.meta.dirname, '../../../../dashboard/package.json'));
    const ts = dashboard('typescript-compiler');
    const { JSDOM }: {
      JSDOM: new (html: string, options: object) => { window: Window & typeof globalThis };
    } = dashboard('jsdom');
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
      Object.defineProperty(globalThis, key, { value: key === 'window' ? dom.window : Reflect.get(dom.window, key), configurable: true });
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, __TRACEDECAY_IDENTITY__: identity });
    const [{ act, createElement }, { createRoot }, { FeatureClientProvider }, { uiPlugin }, { decisionResultKey },
      { ProjectNavigation, useProjectArrival, useProjectTravel }, { useRegionWalk }, { onSurface }] = await Promise.all([
      import('react'),
      // The plugin package has no react-dom types; the module comes from the T3 web app.
      import('react-dom/client' as string) as Promise<{ createRoot: (container: Element) => Root }>,
      import('@t3tools/plugin-api/feature-client'),
      import('../../src/ui.tsx'), import('../../src/decisionSearchSource.ts'), import('../../src/ProjectNavigation.tsx'),
      import('../../../../dashboard/src/workspaces/agents/squad/village/RegionWalk.tsx'), import('../hostSurface.mjs'),
      // The views load on demand. Warm them here so a mount does not wait for transpiling.
      import('../../src/client.tsx'),
    ]);
    return { act, createElement, createRoot, FeatureClientProvider, uiPlugin, decisionResultKey, dom,
      ProjectNavigation, useProjectArrival, useProjectTravel, useRegionWalk, onSurface };
}

function destinations(initial: readonly PluginProjectDestination[] = projects,
  open: OpenProject = async () => ({ status: 'completed' })) {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  const calls: Parameters<OpenProject>[] = [];
  const navigation: Navigation = {
    getSnapshot: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    async openProject(...args) { calls.push(args); return open(...args); },
  };
  return {
    calls, listeners,
    navigation,
    update(next: readonly PluginProjectDestination[], notify = true) {
      snapshot = next;
      if (notify) for (const listener of listeners) listener();
    },
  };
}

async function mount(t: TestContext, kind: PageKind, props: PageProps, read: Read = async () => forbidden) {
  const { act, createElement, createRoot, FeatureClientProvider, uiPlugin, dom, onSurface } = await load();
  const calls: Call[] = [];
  const client = partial<FeatureClient>({
    availability: () => ({ available: false }),
    commandAvailability: () => ({ available: false }),
    command() { throw new Error('Project travel must not issue a feature command'); },
    async invoke(_identity: unknown, operation: { localId: string }, input: ReadInput,
      options: { scope: ReadScope; signal: AbortSignal }) {
      calls.push({ operation: operation.localId, input, scope: options.scope, signal: options.signal });
      return read(operation, input, options);
    },
  });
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
  const render = async (next: PageProps, destination: PageKind = kind) => {
    const contribution = uiPlugin.contributions.find(contribution => contribution.kind === destination);
    assert.ok(contribution && 'Component' in contribution);
    const Component = contribution.Component as ComponentType<object>;
    await act(() => view.render(createElement(FeatureClientProvider, { client }, createElement(onSurface(Component), {
      ...(destination === 'workspace.panel' && { activity, actions }), ...next,
    }))));
    await settle();
  };
  const unmount = async () => {
    if (mounted) { mounted = false; await act(() => view.unmount()); }
  };
  t.onTestFinished(async () => { await unmount(); container.remove(); });
  const selector = () => container.querySelector<HTMLSelectElement>('.td-project-navigation-controls select');
  const button = () => [...container.querySelectorAll('button')].find(button => button.textContent === 'Visit project');
  const picker = () => { const found = selector(); assert.ok(found); return found; };
  const visitButton = () => { const found = button(); assert.ok(found); return found; };
  const select = async (projectId: string) => {
    await act(() => {
      picker().value = projectId;
      picker().dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
  };
  const click = async () => { await act(() => visitButton().click()); await settle(); };
  await render(props);
  return { act, container, calls, selector, picker, visitButton, select, click, render, settle, unmount };
}

for (const kind of ['navigation.page', 'workspace.panel'] as const) {
  test.skipIf(Boolean(skip))(`${kind} uses project IDs for duplicate names and keeps the current scope until the host remounts`, async t => {
      const host = destinations();
      const panel = await mount(t, kind, { scope: origin, projectNavigation: host.navigation });
      assert.deepEqual([...panel.picker().options].map(option => [option.value, option.textContent]), [
        ['alpha', 'Shared name · alpha (current)'], ['beta', 'Shared name · beta'],
      ]);
      assert.equal(panel.picker().value, 'alpha');
      assert.equal(panel.visitButton().disabled, true);
      assert.equal(panel.calls.length, 1);
      const [first] = panel.calls;
      assert.ok(first);
      assert.deepEqual(first.scope, { type: 'project', environmentId: origin.environmentId, projectId: 'alpha' });
      await panel.select('beta');
      await panel.click();
      assert.deepEqual(host.calls, [['beta', pageId]], 'Only the target ID and this plugin page cross the boundary');
      assert.equal(first.signal.aborted, false, 'A callback completion does not rewrite the mounted project');
      assert.equal(panel.calls.length, 1);

      const next = { environmentId: origin.environmentId, projectId: 'beta' };
      await panel.render({ scope: next, projectNavigation: host.navigation }, 'navigation.page');
      assert.equal(first.signal.aborted, true, 'The departing project read is cancelled');
      assert.equal(panel.picker().value, 'beta');
      assert.equal(panel.visitButton().disabled, true);
      assert.deepEqual(panel.calls.at(-1)?.scope, { type: 'project', environmentId: origin.environmentId, projectId: 'beta' });
      assert.equal(panel.calls.length, 2);
    }, 30000);

  test.skipIf(Boolean(skip))(`${kind} keeps the current project view when project navigation is absent or removed`, async t => {
      const panel = await mount(t, kind, { scope: origin });
      assert.equal(panel.selector(), null);
      assert.match(panel.container.textContent, /Project evidence is unavailable for this project/);
      const world = panel.container.querySelector('.td-project-world');
      const [first] = panel.calls;
      assert.ok(first);
      const host = destinations();
      await panel.render({ scope: origin, projectNavigation: host.navigation });
      assert.ok(panel.selector());
      await panel.render({ scope: origin });
      assert.equal(panel.selector(), null);
      assert.equal(panel.container.querySelector('.td-project-world'), world);
      assert.equal(first.signal.aborted, false);
      assert.equal(panel.calls.length, 1, 'Capability changes do not restart current-project evidence');
      assert.equal(host.listeners.size, 0);
    }, 30000);
}

test.skipIf(Boolean(skip))('live destination withdrawal clears selection, blocks a stale click, and shows host refusals', async t => {
    let complete: ((result: WorkspaceActionResult) => void) | undefined;
    const host = destinations(projects, () => new Promise<WorkspaceActionResult>(resolve => { complete = resolve; }));
    const panel = await mount(t, 'workspace.panel', { scope: origin, projectNavigation: host.navigation });
    await panel.select('beta');
    host.update([projects[0]], false);
    await panel.click();
    assert.equal(host.calls.length, 0, 'The click rechecks a list withdrawn before notification');
    assert.equal(panel.picker().value, 'alpha');
    assert.match(panel.container.textContent, /This project is no longer available/);
    await panel.act(() => host.update(projects));
    assert.equal(panel.picker().value, 'alpha', 'Restored access does not restore the old destination choice');
    await panel.select('beta');
    await panel.click();
    assert.equal(panel.visitButton().disabled, true);
    assert.equal(panel.picker().disabled, true);
    await panel.act(() => host.update([{ projectId: 'alpha', label: 'Renamed project' }]));
    assert.ok(complete);
    await panel.act(() => complete?.({ status: 'refused', reason: 'permission-denied' }));
    assert.deepEqual(host.calls, [['beta', pageId]]);
    assert.equal(panel.picker().value, 'alpha');
    assert.match(panel.container.textContent, /Access to this project was withdrawn/);
    assert.match(panel.picker().textContent, /Renamed project \(current\)/);
    assert.doesNotMatch(panel.picker().textContent, /Shared name|beta/);
    await panel.act(() => host.update([]));
    assert.equal(panel.picker().disabled, true);
    assert.equal(panel.visitButton().disabled, true);
    assert.match(panel.container.textContent, /Project navigation is unavailable/);
    assert.equal(panel.calls.length, 1, 'Travel refusal never reads another project');
  }, 30000);

test.skipIf(Boolean(skip))('controller replacement and unmount ignore late project-navigation completions', async t => {
    let finishOld: ((result: WorkspaceActionResult) => void) | undefined;
    let finishCurrent: ((result: WorkspaceActionResult) => void) | undefined;
    const old = destinations(projects, () => new Promise<WorkspaceActionResult>(resolve => { finishOld = resolve; }));
    const current = destinations(projects, () => new Promise<WorkspaceActionResult>(resolve => { finishCurrent = resolve; }));
    const panel = await mount(t, 'navigation.page', { scope: origin, projectNavigation: old.navigation });
    await panel.select('beta');
    await panel.click();
    assert.match(panel.container.textContent, /Opening project/);
    await panel.render({ scope: origin, projectNavigation: current.navigation });
    assert.equal(old.listeners.size, 0);
    assert.equal(current.listeners.size, 1);
    assert.equal(panel.picker().value, 'alpha');
    assert.doesNotMatch(panel.container.textContent, /Opening project/);
    assert.ok(finishOld);
    await panel.act(() => finishOld?.({ status: 'refused', reason: 'permission-denied' }));
    assert.doesNotMatch(panel.container.textContent, /Access to this project was withdrawn/);
    await panel.select('beta');
    await panel.click();
    await panel.unmount();
    assert.equal(current.listeners.size, 0);
    assert.equal(panel.calls[0]?.signal.aborted, true);
    assert.ok(finishCurrent);
    await panel.act(() => finishCurrent?.({ status: 'completed' }));
    assert.equal(panel.container.childElementCount, 0);
    assert.deepEqual(old.calls, [['beta', pageId]]);
    assert.deepEqual(current.calls, [['beta', pageId]]);
  }, 30000);

test.skipIf(Boolean(skip))('a first visit opens the world during roster paging without exposing a partial roster', async t => {
    Object.assign(globalThis, { __TRACEDECAY_HAS_ENGINE__: true });
    t.onTestFinished(() => { Reflect.deleteProperty(globalThis, '__TRACEDECAY_HAS_ENGINE__'); });
    let finish: ((result: object) => void) | undefined;
    const thread = { type: 'thread', threadId: 'first', revision: 'r', watermark: 1, operations: [], requests: [], gaps: [],
      actors: [{ id: JSON.stringify(['thread', 'first']), name: 'First resident', provider: 'codex', parentId: null,
        link: 'root', status: 'running', startedAt: null, endedAt: null }] };
    const read: Read = async (operation, input) => operation.localId !== 'squad' ? forbidden
      : input.cursor ? new Promise<object>(resolve => { finish = resolve; })
      : { ok: true, value: { revision: 1, state: 'ready', next: { revision: 1, afterKey: 'first' }, threads: [thread] } };
    const panel = await mount(t, 'navigation.page', { scope: origin, projectNavigation: destinations().navigation }, read);
    assert.ok(finish);
    const board = panel.container.querySelector('.td-squad');
    assert.ok(board, 'The first page already admits the project');
    assert.doesNotMatch(panel.container.textContent, /First resident|0 pending requests/);
    await panel.act(() => finish?.({ ok: true, value: { revision: 1, state: 'ready', next: null, threads: [] } }));
    await panel.settle();
    assert.match(panel.container.textContent, /First resident/);
    assert.equal(panel.container.querySelector('.td-squad'), board);

    const denied = await mount(t, 'navigation.page', { scope: origin, projectNavigation: destinations().navigation }, read);
    assert.ok(denied.container.querySelector('.td-squad'));
    await denied.act(() => finish?.(forbidden));
    await denied.settle();
    assert.equal(denied.container.querySelector('.td-squad'), null);
    assert.match(denied.container.textContent, /Project evidence is unavailable for this project/);
  }, 30000);

test.skipIf(Boolean(skip))('a page kept across projects starts every reading again and ignores the last project’s late replies', async t => {
    Object.assign(globalThis, { __TRACEDECAY_HAS_ENGINE__: true });
    t.onTestFinished(() => { Reflect.deleteProperty(globalThis, '__TRACEDECAY_HAS_ENGINE__'); });
    const { uiPlugin } = await load();
    const page = uiPlugin.contributions.find(({ kind }) => kind === 'navigation.page');
    assert.ok(page && 'retainAcrossProjects' in page);
    assert.equal(page.retainAcrossProjects, true);
    const thread = (id: string) => ({ type: 'thread', threadId: id, revision: 'r', watermark: 1, operations: [], requests: [], gaps: [],
      actors: [{ id: JSON.stringify(['thread', id]), name: id + ' resident', provider: 'codex', parentId: null, link: 'root',
        status: 'running', startedAt: null, endedAt: null }] });
    const roster = (id: string) => ({ ok: true, value: { revision: 1, state: 'ready', next: null, threads: [thread(id)] } });
    const held: (() => void)[] = [];
    let hold = false;
    const read: Read = async (operation, _input, { scope }) => operation.localId !== 'squad' ? forbidden
      : hold ? new Promise<object>(resolve => held.push(() => resolve(roster(scope.projectId)))) : roster(scope.projectId);
    const at = (projectId: string) => ({ scope: { environmentId: origin.environmentId, projectId }, projectNavigation: destinations().navigation });
    const panel = await mount(t, 'navigation.page', at('alpha'), read);
    const board = panel.container.querySelector('.td-squad');
    assert.match(panel.container.textContent, /alpha resident/);
    hold = true;
    await panel.render(at('beta'));
    assert.equal(panel.container.querySelector('.td-squad'), board, 'The world stays mounted');
    assert.doesNotMatch(panel.container.textContent, /alpha resident/);
    assert.match(panel.container.textContent, /Reading project evidence/);
    assert.equal(panel.picker().value, 'beta');
    hold = false;
    await panel.render(at('alpha'));
    hold = true;
    await panel.render(at('beta'));
    const [stale] = held;
    assert.ok(stale);
    await panel.act(() => stale());
    assert.doesNotMatch(panel.container.textContent, /alpha resident|beta resident/, 'A reply from the first visit to beta is not this visit’s');
    const live = held.at(-1);
    assert.ok(live);
    await panel.act(() => live());
    await panel.settle();
    assert.match(panel.container.textContent, /beta resident/);
    assert.equal(panel.container.querySelector('.td-squad'), board);
  }, 30000);

test.skipIf(Boolean(skip))('a surface shows the scene that the last one parks, before its own roster arrives', async t => {
    Object.assign(globalThis, { __TRACEDECAY_HAS_ENGINE__: true });
    const { dom } = await load();
    const { crossingFor } = await import('../../../../dashboard/src/workspaces/agents/squad/village/threadTravel.ts');
    class Observer { observe() {} disconnect() {} }
    const browser = { WebGL2RenderingContext: class {}, IntersectionObserver: Observer, ResizeObserver: Observer };
    Object.assign(globalThis, browser);
    Object.assign(dom.window, { matchMedia: () => Object.assign(new dom.window.EventTarget(), { matches: true }) });
    t.onTestFinished(() => { for (const key of ['__TRACEDECAY_HAS_ENGINE__', ...Object.keys(browser)]) Reflect.deleteProperty(globalThis, key); });
    const pending: Read = async () => new Promise<object>(() => {});
    const surfaces: [PageKind, object?][] = [['navigation.page'], ['workspace.panel'], ['workspace.panel', {}]];
    for (const [kind, followSession] of surfaces) {
      const presentation = Object.freeze({});
      const canvas = document.createElement('canvas');
      const renderer = { domElement: canvas, renderLists: { dispose() {} }, dispose() {}, forceContextLoss() {},
        getContext: () => ({ isContextLost: () => false }) };
      type Park = Parameters<ReturnType<typeof crossingFor>['park']>;
      crossingFor(presentation).park(partial<Park[0]>(renderer), partial<Park[1]>({ close() {} }),
        partial<NonNullable<Park[2]>>({ origin: { pose: { path: 'hall', distance: 1, side: 0, facing: 1 } }, dispose() {} }));
      t.onTestFinished(crossingFor(presentation).release);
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
  }, 30000);

test.skipIf(Boolean(skip))('losing a project during a move takes its world away', async t => {
    Object.assign(globalThis, { __TRACEDECAY_HAS_ENGINE__: true });
    t.onTestFinished(() => { Reflect.deleteProperty(globalThis, '__TRACEDECAY_HAS_ENGINE__'); });
    let refuse = false;
    const read: Read = async operation => operation.localId !== 'squad' || refuse ? forbidden
      : { ok: true, value: { revision: 1, state: 'ready', next: null, threads: [] } };
    const at = (projectId: string) => ({ scope: { environmentId: origin.environmentId, projectId }, projectNavigation: destinations().navigation });
    const panel = await mount(t, 'navigation.page', at('alpha'), read);
    assert.ok(panel.container.querySelector('.td-squad'));
    refuse = true;
    await panel.render(at('beta'));
    await panel.settle();
    assert.equal(panel.container.querySelector('.td-squad'), null);
    assert.match(panel.container.textContent, /Project evidence is unavailable for this project/);
  }, 30000);

test.skipIf(Boolean(skip))('replacing the host’s shared identity ends the visit, and its late arrival does not', async t => {
    Object.assign(globalThis, { __TRACEDECAY_HAS_ENGINE__: true });
    t.onTestFinished(() => { Reflect.deleteProperty(globalThis, '__TRACEDECAY_HAS_ENGINE__'); });
    const read: Read = async operation => operation.localId !== 'squad' ? forbidden
      : { ok: true, value: { revision: 1, state: 'ready', next: null, threads: [] } };
    for (const kind of ['navigation.page', 'workspace.panel'] as const) {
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
  }, 30000);

test.skipIf(Boolean(skip))('restoring the same controller after removal permits a fresh visit and ignores the old result', async t => {
    const pending: ((result: WorkspaceActionResult) => void)[] = [];
    const host = destinations(projects, () => new Promise<WorkspaceActionResult>(resolve => pending.push(resolve)));
    const settleVisit = (index: number, result: WorkspaceActionResult) => {
      const finish = pending[index];
      assert.ok(finish);
      return panel.act(() => finish(result));
    };
    const props = { scope: origin, projectNavigation: host.navigation };
    const panel = await mount(t, 'navigation.page', props);
    await panel.select('beta');
    await panel.click();
    await panel.render({ scope: origin });
    await panel.render(props);
    assert.equal(panel.picker().value, 'alpha');
    assert.equal(panel.picker().disabled, false);
    await panel.select('beta');
    await panel.click();
    assert.deepEqual(host.calls, [['beta', pageId], ['beta', pageId]]);
    await settleVisit(0, partial<WorkspaceActionResult>({ status: 'failed' }));
    assert.match(panel.container.textContent, /Opening project/);
    await settleVisit(1, { status: 'completed' });
    assert.equal(panel.picker().disabled, false);
    assert.doesNotMatch(panel.container.textContent, /Opening project|could not open/);
    assert.equal(panel.calls.length, 1, 'Restoring navigation does not restart the current project read');
  }, 30000);

test.skipIf(Boolean(skip))('a recreated project exposes its unchanged checkout only after a fresh listing', async t => {
    const { act, createElement, createRoot, ProjectNavigation, useProjectTravel, onSurface } = await load();
    Object.assign(globalThis, { __TRACEDECAY_HAS_ENGINE__: true });
    t.onTestFinished(() => { Reflect.deleteProperty(globalThis, '__TRACEDECAY_HAS_ENGINE__'); });
    const project = (generation: string) => [{ ...projects[0], generation }];
    const host = destinations(project('first'));
    const listing = (checkoutId: string) => ({ ok: true, value: { checkoutId, members: [], partial: false } });
    let reply = Promise.resolve(listing('root'));
    host.navigation.readProject = partial<NonNullable<Navigation['readProject']>>(
      (_identity: unknown, operation: { localId: string }) => operation.localId === 'project-members' ? reply : Promise.resolve(forbidden));
    function Checkout() {
      const travel = useProjectTravel();
      const current = travel?.places?.find(place => place.id === origin.projectId);
      return createElement('output', null, current?.checkoutId ?? 'unknown');
    }
    const container = document.createElement('div');
    const view = createRoot(container);
    t.onTestFinished(() => act(() => view.unmount()));
    await act(() => view.render(createElement(onSurface(ProjectNavigation), {
      environmentId: origin.environmentId, projectId: origin.projectId, navigation: host.navigation,
      children: createElement(Checkout),
    })));
    const checkout = () => container.querySelector('output')?.textContent;
    assert.equal(checkout(), 'root');

    const stale = Promise.withResolvers<ReturnType<typeof listing>>();
    reply = stale.promise;
    await act(() => host.update(project('second')));
    assert.equal(checkout(), 'unknown');
    const fresh = Promise.withResolvers<ReturnType<typeof listing>>();
    reply = fresh.promise;
    await act(() => host.update(project('third')));
    await act(() => stale.resolve(listing('obsolete')));
    assert.equal(checkout(), 'unknown');
    await act(() => fresh.resolve(listing('root')));
    assert.equal(checkout(), 'root');
  }, 30000);

test.skipIf(Boolean(skip))('a destination replaced under the same ID and title withdraws its streets and rooms before another read', async t => {
    const { act, createElement, createRoot, ProjectNavigation, useProjectTravel, useRegionWalk, onSurface } = await load();
    Object.assign(globalThis, { __TRACEDECAY_HAS_ENGINE__: true });
    t.onTestFinished(() => { Reflect.deleteProperty(globalThis, '__TRACEDECAY_HAS_ENGINE__'); });
    const entries = [{ path: 'src/index.ts', folder: false, files: 1, changed: 0, extension: '.ts' }];
    const survey = { checkoutId: 'beta-tree', branch: 'main', head: 'head', baseline: null, shallow: false, count: 1,
      total: 1, partial: false, observedAt: 1, tips: [], largest: [], changes: [], entries };
    const reads: string[][] = [];
    const host = destinations([
      { ...projects[0], generation: 'alpha-1' }, { ...projects[1], label: 'Visited', generation: 'beta-1' },
    ]);
    let members: Record<string, object[]> | undefined = { alpha: [], beta: [{ key: 'a'.repeat(64), name: 'inner', path: 'inner', generation: 'one', repository: 'inner-id' }] };
    const readProject: Read = async (operation, input, options) => {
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
    host.navigation.readProject = partial<NonNullable<Navigation['readProject']>>(
      (_identity: unknown, ...request: Parameters<Read>) => readProject(...request));
    let region: ReturnType<typeof useRegionWalk> | undefined;
    let travel: ReturnType<typeof useProjectTravel>;
    const walk = () => { assert.ok(region); return region; };
    const places = () => { assert.ok(travel?.places); return travel.places; };
    const inner = () => places().filter(place => place.project === 'beta').map(place => place.label);
    function Region() {
      travel = useProjectTravel();
      // Any truthy `home` without a reader or page: the walk has a home but nothing to read from it.
      region = useRegionWalk('scope', travel, partial<NonNullable<Parameters<typeof useRegionWalk>[2]>>({}));
      return null;
    }
    const container = document.createElement('div');
    const view = createRoot(container);
    t.onTestFinished(() => act(() => view.unmount()));
    await act(() => view.render(createElement(onSurface(ProjectNavigation), {
      environmentId: origin.environmentId, projectId: origin.projectId, navigation: host.navigation,
      children: createElement(Region),
    })));
    const visit = () => act(() => walk().enter({ id: 'beta', label: 'Visited', group: origin.environmentId }));
    const doors = () => walk().sites.filter(site => site.region?.project.id === 'beta').length;
    const rooms = () => [...walk().directories.values()].filter(door => door.site.region?.project.id === 'beta' && door.read).length;
    await visit();
    assert.equal(doors(), 1);
    assert.equal(rooms(), 1);
    assert.deepEqual(inner(), ['inner']);
    // A checkout inside the project is read by its own address, and has no agents of its own.
    const [checkout] = places().filter(place => place.project === 'beta');
    assert.ok(checkout);
    const { id } = checkout;
    const { signal } = new AbortController();
    assert.ok(travel?.readRegion);
    await travel.readRegion(id, { directory: '', offset: 0, branches: false }, signal);
    assert.deepEqual(reads.at(-1), ['project-map', 'beta', 'inner-id']);
    const asked = reads.length;
    assert.ok(travel.readRegionSquad);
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
  }, 30000);

test.skipIf(Boolean(skip))('another project’s agents are read in its own scope, bounded, and refused as a denial', async t => {
    const { act, createElement, createRoot, ProjectNavigation, useProjectTravel, onSurface } = await load();
    Object.assign(globalThis, { __TRACEDECAY_HAS_ENGINE__: true });
    t.onTestFinished(() => { Reflect.deleteProperty(globalThis, '__TRACEDECAY_HAS_ENGINE__'); });
    const thread = (id: string) => ({ type: 'thread', threadId: id, revision: 'r', watermark: 1, operations: [], requests: [], gaps: [],
      actors: [{ id: JSON.stringify(['thread', id]), name: id, provider: 'codex', parentId: null, link: 'root',
        status: 'running', startedAt: null, endedAt: null }] });
    const reads: [string, ReadScope, ReadInput][] = [];
    let reply = (input: ReadInput): object => ({ ok: true, value: { revision: 3, state: 'ready', threads: [thread('t' + (input.cursor?.afterKey ?? 0))],
      next: { revision: 3, afterKey: String(Number(input.cursor?.afterKey ?? 0) + 1) } } });
    const host = destinations();
    const readProject: Read = async (operation, input, options) => {
      if (operation.localId === 'project-members') return forbidden;
      reads.push([operation.localId, options.scope, input]);
      return reply(input);
    };
    host.navigation.readProject = partial<NonNullable<Navigation['readProject']>>(
      (_identity: unknown, ...request: Parameters<Read>) => readProject(...request));
    let travel: ReturnType<typeof useProjectTravel>;
    function Travel() { travel = useProjectTravel(); return null; }
    const view = createRoot(document.createElement('div'));
    t.onTestFinished(() => act(() => view.unmount()));
    const render = () => act(() => view.render(createElement(onSurface(ProjectNavigation), {
      environmentId: origin.environmentId, projectId: origin.projectId, navigation: host.navigation,
      children: createElement(Travel),
    })));
    await render();
    const reader = travel?.readRegionSquad;
    assert.ok(reader);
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
    assert.deepEqual(reads.at(-1)?.[2], { knownRevision: 3 });
    for (const [code, state] of [['forbidden', 'denied'], ['invalid-scope', 'denied'], ['incompatible', 'unavailable'], ['cancelled', 'waiting']]) {
      reply = () => ({ ok: false, code, retryable: false });
      assert.deepEqual(await reader('beta', 3, signal), { state }, code);
    }
    await render();
    assert.equal(travel?.readRegionSquad, reader, 'A render does not restart the reads');
  }, 30000);

test.skipIf(Boolean(skip))('the cited file’s button keeps focus while its source opens, so the host can return to it', async t => {
    const { decisionResultKey } = await load();
    const shown = Promise.withResolvers<object>();
    const origins: (Element | null)[] = [];
    let reads = 0, reread = Promise.withResolvers<void>();
    const decision = { path: 'src/account.ts', revision: 7, note: 'Check totals', threadId: 'author',
      digest: 'a'.repeat(64), worktree: 'b'.repeat(64) };
    const panel = await mount(t, 'navigation.page', { scope: origin, resultKey: decisionResultKey(decision.path, decision.revision),
      actions: { openSource() { origins.push(document.activeElement); return shown.promise; } } }, async () => {
      if (reads++) await reread.promise;
      return { ok: true, value: { state: 'ready', decisions: [decision] } };
    });
    const button = [...panel.container.querySelectorAll('button')].find(row => row.textContent === 'Open cited file');
    assert.ok(button);
    button.focus();
    await panel.act(() => button.click());
    // A browser moves focus to the page body when the focused control becomes disabled.
    assert.equal(button.disabled, false);
    assert.equal(button.getAttribute('aria-disabled'), 'true');
    await panel.act(() => button.click());
    await panel.act(async () => reread.resolve());
    await panel.settle();
    assert.equal(reads, 2, 'A second press while opening does nothing');
    assert.equal(origins.length, 1);
    assert.ok(origins[0] === button);
    await panel.act(async () => shown.resolve({ status: 'completed' }));
    assert.equal(button.getAttribute('aria-disabled'), 'false');
  }, 30000);

test.skipIf(Boolean(skip))('the project page returns from a request to the walk that the user left', async t => {
    const { dom } = await load();
    class Observer { observe() {} disconnect() {} }
    const browser = { WebGL2RenderingContext: class {}, IntersectionObserver: Observer, ResizeObserver: Observer };
    Object.assign(globalThis, { __TRACEDECAY_HAS_ENGINE__: true, ...browser });
    Object.assign(dom.window, { matchMedia: () => Object.assign(new dom.window.EventTarget(), { matches: true }) });
    t.onTestFinished(() => { for (const key of ['__TRACEDECAY_HAS_ENGINE__', ...Object.keys(browser)]) Reflect.deleteProperty(globalThis, key); });
    const scope = { environmentId: 'env', projectId: 'alpha' };
    const lead = { name: 'Lead', id: JSON.stringify(['thread', 'lead']), provider: 'codex', parentId: null,
      link: 'root', status: 'waiting', startedAt: null, endedAt: null };
    const read: Read = async ({ localId }) => localId !== 'squad' ? forbidden : { ok: true, value: {
      revision: 1, state: 'ready', next: null, threads: [{ type: 'thread', threadId: 'lead', revision: '1', watermark: 1, gaps: [],
        actors: [lead], operations: [], requests: [{ owner: { ...scope, threadId: 'lead', requestId: 'review' }, kind: 'command',
          reason: 'Check', implicated: { actorId: lead.id, precision: 'exact' }, response: { type: 'live' } }] }],
    } };
    const focus = Promise.withResolvers<WorkspaceActionResult>();
    const visit = () => mount(t, 'navigation.page', { scope, projectNavigation: destinations().navigation,
      actions: { openRuntimeRequest: () => focus.promise } }, read);
    const press = (container: Element, label: string) => {
      const found = [...container.querySelectorAll('button')].find(row => (row.getAttribute('aria-label') ?? row.textContent) === label);
      assert.ok(found, label);
      found.click();
    };
    // Without a renderer the village gives up soon after its first render. Only the map offers to start a walk.
    const views: string[] = [];
    const watch = new MutationObserver(records => {
      for (const node of records.flatMap(record => [...record.addedNodes])) {
        const town = node instanceof Element && (node.matches('.td-town') ? node : node.querySelector('.td-town'));
        if (!town) continue;
        const start = town.querySelector<HTMLButtonElement>('button[aria-label="Walk Bramblewick"]');
        views.push(start ? 'map' : 'walk');
        if (views.length === 1) start?.click();
      }
    });
    watch.observe(document.body, { childList: true, subtree: true });
    t.onTestFinished(() => watch.disconnect());
    const first = await visit();
    assert.deepEqual(views, ['map']);
    await first.act(() => press(first.container, 'Requests'));
    await first.act(() => press(first.container, 'Open request'));
    await first.unmount();
    await first.act(async () => focus.resolve({ status: 'completed' }));
    const back = await visit();
    assert.match(back.container.querySelector('[aria-label="Attention"]')?.textContent ?? '', /Open request/);
    assert.deepEqual(views, ['map', 'walk']);
  }, 30000);

test.skipIf(Boolean(skip))('a selected decision can travel without forwarding its thread, result or source actions', async t => {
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
    const [decision] = panel.calls;
    assert.ok(decision);
    assert.deepEqual(decision.scope, origin);
    await panel.select('beta');
    await panel.click();
    assert.deepEqual(host.calls, [['beta', pageId]]);
    await panel.render({ scope: { environmentId: origin.environmentId, projectId: 'beta' }, projectNavigation: host.navigation });
    assert.equal(decision.signal.aborted, true);
    assert.doesNotMatch(panel.container.textContent, /Origin-only decision|src\/account.ts/);
    assert.equal(panel.calls.length, 2);
    assert.deepEqual(panel.calls.at(-1)?.scope, { type: 'project', environmentId: origin.environmentId, projectId: 'beta' });
    assert.equal(panel.picker().value, 'beta');
  }, 30000);

test.skipIf(Boolean(skip))('the project page restores the lead request once when the host confirms focus after departure', async t => {
    Object.assign(globalThis, { __TRACEDECAY_HAS_ENGINE__: true });
    t.onTestFinished(() => { Reflect.deleteProperty(globalThis, '__TRACEDECAY_HAS_ENGINE__'); });
    const scope = { environmentId: 'env', projectId: 'library' };
    const owner = { ...scope, threadId: 'lead', requestId: 'library-review' };
    const actor = (name: string, parent?: { id: string }) => ({
      name, id: JSON.stringify(['thread', name.toLowerCase()]), provider: 'codex', parentId: parent?.id ?? null,
      link: parent ? 'linked' : 'root', status: 'waiting', startedAt: null, endedAt: null,
    });
    const lead = actor('Lead');
    const tester = actor('Tester', lead);
    const reviewer = actor('Reviewer', tester);
    const id = 'a'.repeat(64) + '.' + 'f'.repeat(64);
    let catchingUp = false;
    const read: Read = async operation => {
      if (operation.localId === 'project-map') return { ok: true, value: {
        source: 'workspace', checkoutId: '0'.repeat(64), branch: null, head: null, baseline: null, shallow: false,
        count: 0, total: 0, partial: true, observedAt: 1, tips: [], largest: [], changes: [], entries: [],
      } };
      if (operation.localId === 'project-repositories') return { ok: true, value: { repositories: [{ id, name: 'api' }] } };
      return operation.localId === 'squad' ? { ok: true, value: {
        revision: 1, state: catchingUp ? 'updating' : 'ready', next: null, threads: [{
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
    let focus = Promise.withResolvers<WorkspaceActionResult>();
    const opened: object[] = [];
    const props = { scope, actions: { openRuntimeRequest(request: object) { opened.push(request); return focus.promise; } } };
    const visit = () => mount(t, 'navigation.page', props, read);
    const first = await visit();
    const element = (parent: Element, selector: string) => {
      const found = parent.querySelector<HTMLElement>(selector);
      assert.ok(found, 'Missing ' + selector);
      return found;
    };
    const card = (container: Element) => [...container.querySelectorAll('li.td-squad-request')]
      .find(row => row.textContent?.includes(owner.requestId));
    const button = (container: Element) => {
      const row = card(container);
      assert.ok(row);
      return element(row, 'button[aria-describedby]');
    };
    await first.act(() => element(first.container, '[aria-label="Requests"]').click());
    const row = card(first.container);
    assert.ok(row);
    await first.act(() => element(row, '.td-squad-link').click());
    await first.act(() => button(first.container).click());
    await first.act(async () => focus.resolve({ status: 'refused', reason: 'permission-denied' }));
    assert.match(element(row, '[role="alert"]').textContent ?? '', /do not have permission/);
    assert.deepEqual(opened.splice(0), [{ kind: 'runtime-request', ...owner }]);
    focus = Promise.withResolvers<WorkspaceActionResult>();
    await first.act(() => button(first.container).click());
    assert.equal(row.querySelector('[role="alert"]'), null);
    assert.deepEqual(opened, [{ kind: 'runtime-request', ...owner }]);
    await first.unmount();
    await first.act(async () => focus.resolve({ status: 'completed' }));
    const back = await visit();
    assert.match(element(back.container, '[aria-label="Selected agent"]').textContent ?? '', /Reviewer/);
    assert.equal(document.activeElement?.tagName, 'BUTTON');
    assert.equal(document.activeElement?.textContent, 'Open request');
    assert.equal(document.activeElement, button(back.container));
    // T3 can answer the returning page with saved activity first. Its request opens only once T3 has caught up.
    focus = Promise.withResolvers<WorkspaceActionResult>();
    await back.act(() => button(back.container).click());
    await back.unmount();
    await back.act(async () => focus.resolve({ status: 'completed' }));
    catchingUp = true;
    const early = await visit();
    assert.match(early.container.textContent ?? '', /Showing saved activity while T3 catches up/);
    assert.equal(card(early.container)?.querySelector('button[aria-describedby]'), null);
    assert.equal(document.activeElement?.textContent, 'Attention');
    catchingUp = false;
    await early.act(() => document.dispatchEvent(new window.Event('visibilitychange')));
    await early.settle();
    assert.ok(document.activeElement === button(early.container), 'The saved page returns to its request');
    assert.equal(opened.length, 2);
    opened.pop();
    await early.unmount();
    const again = await visit();
    assert.notEqual(document.activeElement, button(again.container));
    assert.equal(opened.length, 1);

    await again.act(() => document.dispatchEvent(new window.Event('visibilitychange')));
    await again.settle();
    assert.ok(again.selector());
    focus = Promise.withResolvers<WorkspaceActionResult>();
    await again.act(() => button(again.container).click());
    assert.equal(opened.length, 2);
    for (const value of [id, '']) {
      await again.select(value);
      assert.equal(again.picker().value, value);
    }
    await again.unmount();
    await again.act(async () => focus.resolve({ status: 'completed' }));
    const changed = await visit();
    assert.notEqual(document.activeElement, button(changed.container),
      'A round trip to another repository cancels the pending return');
    // A page that stays mounted returns to the request only once its roster names it.
    focus = Promise.withResolvers<WorkspaceActionResult>();
    if (!card(changed.container)) await changed.act(() => element(changed.container, '[aria-label="Requests"]').click());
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
    assert.match(element(changed.container, '[aria-label="Selected agent"]').textContent ?? '', /Reviewer/);
  }, 30000);


test.skipIf(Boolean(skip))('cross-project file and request actions preserve refusals, including an interrupted session', async t => {
  const { act, createElement, createRoot, ProjectNavigation, useProjectTravel, onSurface } = await load();
  const host = destinations();
  let reply: WorkspaceActionResult;
  const calls: string[][] = [];
  const actions = Object.fromEntries(['openSource', 'openRuntimeRequest'].map(name =>
    [name, async (request: { projectId: string }) => { calls.push([name, request.projectId]); return reply; }]));
  let travel!: NonNullable<ReturnType<typeof useProjectTravel>>;
  function Travel() { travel = useProjectTravel()!; return null; }
  const view = createRoot(document.createElement('div'));
  t.onTestFinished(() => act(() => view.unmount()));
  await act(() => view.render(createElement(onSurface(ProjectNavigation), { environmentId: 'environment', projectId: 'alpha',
    navigation: host.navigation, scope: origin, actions }, createElement(Travel))));
  const owner = { environmentId: 'environment', projectId: 'beta', threadId: 'worker', requestId: 'r1' };
  const { openSource, openRequest } = travel;
  assert.ok(openSource && openRequest);
  const actor = partial<Parameters<typeof openSource>[1]>({
    id: JSON.stringify(['thread', 'worker']), checkout: { id: 'tree', digest: 'a'.repeat(64) },
  });
  for (const open of [() => openRequest(owner), () => openSource('beta', actor, 'src/main.ts')]) {
    for (const reason of ['inactive', 'unavailable', 'permission-denied', 'scope-mismatch'] as const) {
      reply = { status: 'refused', reason };
      await assert.rejects(open(), { reason });
    }
  }
  host.update([{ projectId: 'alpha', label: 'Alpha' }]);
  const before = calls.length;
  assert.ok(travel.openRequest);
  await assert.rejects(travel.openRequest(owner), /no longer available/);
  assert.equal(calls.length, before, 'A withdrawn project is never asked');
}, 30000);

test.skipIf(Boolean(skip))('a completed project visit starts only its destination on foot once', async t => {
  const { act, createElement, createRoot, ProjectNavigation, useProjectArrival, useProjectTravel, onSurface } = await load();
  let outcome: WorkspaceActionResult = { status: 'completed' };
  const host = destinations(projects, async () => outcome);
  let travel: ReturnType<typeof useProjectTravel>;
  let arrived: boolean;
  function Travel({ id }: { id: string }) {
    travel = useProjectTravel();
    arrived = useProjectArrival(origin.environmentId, id);
    return null;
  }
  const view = createRoot(document.createElement('div'));
  t.onTestFinished(() => act(() => view.unmount()));
  const Page = onSurface(ProjectNavigation);
  const show = (projectId: string) => act(() => view.render(createElement(Page, {
    environmentId: origin.environmentId, projectId, navigation: host.navigation,
    scope: { environmentId: origin.environmentId, projectId },
  }, createElement(Travel, { id: projectId }))));
  await show('alpha');
  assert.equal(arrived!, false);
  await act(async () => { travel!.visit!('beta'); });
  await act(() => host.update([]));
  await show('beta');
  assert.equal(travel, undefined);
  assert.equal(arrived!, true);
  await act(() => host.update(projects));
  assert.equal(arrived!, true);
  await show('alpha');
  await show('beta');
  assert.equal(arrived!, false);
  outcome = { status: 'refused', reason: 'permission-denied' };
  await act(async () => { travel!.visit!('alpha'); });
  await show('alpha');
  assert.equal(arrived!, false);
});
