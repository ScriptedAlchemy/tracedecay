import { PLUGIN_OPERATION_MAX_DEADLINE_MS } from '@t3tools/contracts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { join, resolve } from 'node:path';
import { rs, test, type TestContext } from '@rstest/core';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type { ComponentType, ReactNode } from 'react';
import type { FeatureClient } from '@t3tools/plugin-api/feature-client';
import { identity } from '../../src/schema.ts';
import type { ProjectWork, SquadViewProps } from '../../../../dashboard/src/workspaces/agents/squad/model.ts';

type Project = { environmentId: string; projectId: string };
type Scope = Project & { threadId?: string; type?: 'project' };
type World = ProjectWork & { onOpenRequest?: SquadViewProps['onOpenRequest'] };
type Input = { worktree?: string; repository?: string };
type Reply = { ok: true; value: unknown } | { ok: false; code: string; retryable: boolean };
type Handler = (input: Input, signal?: AbortSignal) => Reply | Promise<Reply> | undefined;
type Request = Parameters<NonNullable<SquadViewProps['onOpenRequest']>>[0];
type Host = {
  actions?: { openRuntimeRequest: (request: Request) => { status: 'completed' } };
  navigation?: { subscribe: () => () => void; getSnapshot: () => { projectId: string; label: string }[] };
} & Partial<Record<'squad' | 'code-repositories' | 'checkout-map' | 'project-repositories' |
  'project-map' | 'project-graph' | 'project-places' | 'open-issues' | 'open-pull-requests' | 'project-worktrees', Handler>>;

declare const globalThis: typeof global & {
  IS_REACT_ACT_ENVIRONMENT: boolean;
  __TRACEDECAY_HAS_ENGINE__: boolean;
  __TRACEDECAY_IDENTITY__: typeof identity;
  tdWorld?: World;
};

const root = process.env.T3_ROOT;
const skip = !root && 'T3_ROOT is not set';
const thread = { environmentId: 'environment', projectId: 'project', threadId: 'thread' };
const page = { directory: '', offset: 0, branches: false };
const api = { id: 'a'.repeat(64) + '.' + 'f'.repeat(64), name: 'api' };
const web = { id: 'b'.repeat(64) + '.' + 'f'.repeat(64), name: 'web' };
const survey = (checkoutId: string, source?: string) => ({ ...(source && { source }), checkoutId, branch: null, head: null, baseline: null,
  shallow: false, count: 0, total: 0, partial: true, observedAt: 1, tips: [], largest: [], changes: [], entries: [] });
const forbidden = { ok: false, code: 'forbidden', retryable: false } as const;
let loaded: ReturnType<typeof loadFixture> | undefined;

// The world is replaced by a recorder. These checks cover what the panel hands to it.
async function loadFixture() {
    assert.ok(root);
    const web = createRequire(join(root, 'apps/web/package.json'));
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
        if (url.endsWith('/squad/SquadView.tsx')) return { format: 'module', shortCircuit: true,
          source: `import { createElement } from 'react';
            export function SquadView(props) {
              globalThis.tdWorld = { ...props.projectWork, onOpenRequest: props.onOpenRequest };
              return createElement('div', null,
                createElement('button', { className: 'inspect', onKeyDown: e => {
                  if (e.key === 'Enter') props.projectWork.inspectPath('src/a.ts');
                } }, 'Inspect'),
                createElement('button', { className: 'td-symbol-open' }, 'Symbols'));
            }` };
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
    for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'Event', 'MutationObserver'])
      Object.defineProperty(globalThis, key, { value: key === 'window' ? dom.window : dom.window[key], configurable: true });
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    globalThis.__TRACEDECAY_HAS_ENGINE__ = true;
    globalThis.__TRACEDECAY_IDENTITY__ = identity;
    const reactDomClient = 'react-dom/client';
    const rootModule: Promise<{ createRoot(container: HTMLElement): { render(node: ReactNode): void; unmount(): void } }> = import(reactDomClient);
    const [{ act, createElement, StrictMode }, { createRoot }, { FeatureClientProvider }, { uiPlugin }, { onSurface }] = await Promise.all([
      import('react'), rootModule, import('@t3tools/plugin-api/feature-client'), import('../../src/ui.tsx'), import('../hostSurface.mjs'),
      // The views load on demand. Warm them here so a mount does not wait for transpiling.
      import('../../src/client.tsx'),
    ]);
    return { act, createElement, createRoot, FeatureClientProvider, StrictMode, uiPlugin, onSurface, dom };

}

async function mount(t: TestContext, kind: 'workspace.panel' | 'navigation.page', scope: Scope, host: Host, popout = false) {
  const { act, createElement, createRoot, FeatureClientProvider, StrictMode, uiPlugin, onSurface, dom } = await (loaded ??= loadFixture());
  const calls: { operation: string; input: Input; scope: Scope }[] = [];
  const client = {
    availability: () => ({ available: false }),
    commandAvailability: () => ({ available: false }),
    command() { throw new Error('Choosing a repository must not issue a feature command'); },
    async invoke(_identity: unknown, operation: { localId: string }, input: Input, { scope, signal, deadlineMs }: { scope: Scope; signal?: AbortSignal; deadlineMs?: number }) {
      // T3 refuses a longer read before it leaves the browser.
      assert.ok(deadlineMs === undefined || deadlineMs <= PLUGIN_OPERATION_MAX_DEADLINE_MS, operation.localId + ' asks for ' + deadlineMs + ' ms');
      calls.push({ operation: operation.localId, input, scope });
      if (operation.localId === 'squad' && !host.squad) return { ok: true, value: { revision: 1, state: 'ready', threads: [], next: null } };
      const handler = host[operation.localId as keyof Host];
      return (typeof handler === 'function' ? handler(input, signal) : undefined) ?? forbidden;
    },
  };
  const activity = { subscribe: () => () => {}, getSnapshot: () => ({ items: [] }) };
  const actions = {
    openResource() { throw new Error('Choosing a repository must not open a request'); },
    openSource() { throw new Error('Choosing a repository must not open a source file'); },
  };
  const container = document.createElement('div');
  document.body.append(container);
  const frame = popout ? document.body.appendChild(document.createElement('iframe')) : undefined;
  const target = frame?.contentDocument?.body ?? container;
  const reactDom = 'react-dom';
  const { createPortal } = await import(reactDom);
  const view = createRoot(container);
  const unmount = () => act(() => view.unmount());
  t.onTestFinished(async () => { await unmount(); frame?.remove(); container.remove(); delete globalThis.tdWorld; });
  const settle = () => act(() => new Promise(done => setTimeout(done, 0)));
  const contribution = uiPlugin.contributions.find(contribution => contribution.kind === kind);
  assert.ok(contribution && 'Component' in contribution);
  const Component = contribution.Component as unknown as ComponentType<Record<string, unknown>>;
  async function render(next: Scope) {
    const panel = createElement(StrictMode, null,
      createElement(FeatureClientProvider, { client: client as unknown as FeatureClient },
        createElement(onSurface(Component), { scope: next, ...(kind === 'workspace.panel' ? { activity, actions } : {
          projectNavigation: host.navigation, actions: host.actions,
        }) })));
    await act(() => view.render(frame ? createPortal(panel, target) : panel));
    await settle();
  }
  await render(scope);
  const control = () => [...target.querySelectorAll('label')].find(label => label.firstChild?.textContent === 'Repository')
    ?.querySelector('select');
  const world = () => {
    assert.ok(globalThis.tdWorld);
    return globalThis.tdWorld;
  };
  const signal = new AbortController().signal;
  return {
    calls, container: target, act, control, settle, signal, unmount, render,
    async refresh() {
      await act(() => document.dispatchEvent(new dom.window.Event('visibilitychange')));
      await settle();
    },
    world,
    reads: (operation: string) => calls.filter(call => call.operation === operation),
    // Reads start in the world. Await them inside act so the panel can follow a new listing.
    async read<Value>(run: (world: World) => Promise<Value>) {
      let reply: { value: Value; error?: never } | { error: Error; value?: never } | undefined;
      await act(async () => { reply = await run(world()).then(value => ({ value }), error => ({ error })); });
      await settle();
      assert.ok(reply);
      return reply;
    },
    async choose(id: string) {
      await act(() => {
        control()!.value = id;
        control()!.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
      });
    },
    async focus() {
      await act(async () => { control()!.dispatchEvent(new dom.window.Event('focusin', { bubbles: true })); });
      await settle();
    },
  };
}

for (const popout of [false, true]) {
  test.skipIf(Boolean(skip))(`Tools returns keyboard focus in the ${popout ? 'pop-out' : 'main window'}`, async t => {
    const panel = await mount(t, 'workspace.panel', thread, {}, popout);
    const doc = panel.container.ownerDocument;
    const view = doc.defaultView!;
    const drawer = panel.container.querySelector<HTMLDetailsElement>('.td-world-tools')!;
    const origin = panel.container.querySelector<HTMLButtonElement>('.inspect')!;
    const symbols = panel.container.querySelector<HTMLButtonElement>('.td-symbol-open')!;
    drawer.querySelector<HTMLElement>('details')!.scrollIntoView = () => {};
    origin.focus();
    await panel.act(async () => {
      origin.dispatchEvent(new view.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await panel.settle();
    assert.ok(drawer.open && drawer.contains(doc.activeElement));
    await panel.act(() => symbols.click());
    await panel.settle();
    assert.equal(drawer.open, false);
    assert.equal(doc.activeElement, origin);
  });
}

test.skipIf(Boolean(skip))('only the pop-out document controls its roster refresh', async t => {
  const { dom } = await (loaded ??= loadFixture());
  const opener = dom.window.document;
  Object.defineProperty(opener, 'hidden', { configurable: true, value: true });
  t.onTestFinished(() => { Reflect.deleteProperty(opener, 'hidden'); });
  const panel = await mount(t, 'workspace.panel', thread, {}, true);
  const doc = panel.container.ownerDocument;
  assert.notEqual(doc, opener);
  const reads = () => panel.reads('squad').length;
  assert.equal(reads(), 1);
  async function visibility(hidden: boolean) {
    Object.defineProperty(doc, 'hidden', { configurable: true, value: hidden });
    await panel.act(() => doc.dispatchEvent(new doc.defaultView!.Event('visibilitychange')));
    await panel.settle();
  }
  await visibility(true);
  Reflect.deleteProperty(opener, 'hidden');
  await panel.refresh();
  assert.equal(reads(), 1);
  await visibility(false);
  assert.equal(reads(), 2);
  await panel.unmount();
  await visibility(false);
  assert.equal(reads(), 2);
});

test.skipIf(Boolean(skip))('the thread panel offers registered repositories for a plain folder and reads only the chosen one', async t => {
    rs.useFakeTimers({ toFake: ['Date'], now: 0 });
    t.onTestFinished(() => { rs.useRealTimers(); });
    let listing = [api, web];
    let refuse = false;
    const maps: Promise<Reply>[] = [];
    const panel = await mount(t, 'workspace.panel', thread, {
      'code-repositories': () => ({ ok: true, value: { repositories: listing, partial: false } }),
      'checkout-map': input => {
        if (maps.length) return maps.shift();
        if (input.repository === undefined) return { ok: true, value: survey('0'.repeat(64), 'workspace') } as const;
        return refuse ? { ok: false, code: 'plugin-error', retryable: false }
          : { ok: true, value: survey(input.repository.slice(0, 64)) };
      },
    });
    const { signal } = panel;

    // Nothing is listed or offered until the world finds a plain folder.
    assert.equal(panel.control(), undefined);
    assert.equal(panel.reads('code-repositories').length, 0);
    assert.equal(typeof panel.world().inspectPath, 'function');
    assert.equal((await panel.read(world => world.readMap!(page, signal))).value!.source, 'workspace');
    assert.deepEqual(panel.reads('code-repositories').map(call => [call.input, call.scope]), [[{}, thread]]);
    assert.deepEqual([...panel.control()!.options].map(option => [option.value, option.textContent]),
      [['', 'Project folder'], [api.id, 'api'], [web.id, 'web']]);
    assert.equal(panel.control()!.value, '');
    assert.equal(typeof panel.world().inspectPath, 'function');
    assert.deepEqual(panel.reads('checkout-map').map(call => call.input), [page]);

    // The chosen repository has its own address. Thread-owned inspection does not follow it there.
    await panel.choose(api.id);
    assert.equal(panel.control()!.value, api.id);
    assert.equal(panel.world().inspectPath, undefined);
    const chosen = await panel.read(world => world.readMap!({ ...page, search: 'run' }, signal));
    assert.equal(chosen.value!.checkoutId, api.id.slice(0, 64));
    assert.deepEqual(panel.reads('checkout-map').at(-1), { operation: 'checkout-map', scope: thread,
      input: { ...page, search: 'run', repository: api.id } });

    // Opening the choice asks T3 again, so a repository registered since then can be chosen.
    await panel.focus();
    assert.equal(panel.reads('code-repositories').length, 1);
    rs.advanceTimersByTime(2_000);
    await panel.focus();
    assert.equal(panel.reads('code-repositories').length, 2);
    assert.equal(panel.control()!.value, api.id);

    // A reply for the earlier choice arrives after the next one and is dropped.
    const reply = Promise.withResolvers<Reply>();
    maps.push(reply.promise);
    const earlier = panel.world().readMap!(page, signal);
    await panel.choose(web.id);
    reply.resolve({ ok: true, value: survey(api.id.slice(0, 64)) });
    await assert.rejects(earlier, { name: 'AbortError' });
    assert.equal(panel.world().inspectPath, undefined);
    assert.equal((await panel.read(world => world.readMap!(page, signal))).value!.checkoutId, web.id.slice(0, 64));
    assert.equal(panel.reads('checkout-map').at(-1)?.input.repository, web.id);

    // T3 replaces the chosen repository with another of the same name. The choice ends.
    const replacement = { id: 'c'.repeat(64) + '.' + 'f'.repeat(64), name: web.name };
    listing = [api, replacement];
    refuse = true;
    rs.advanceTimersByTime(5_000);
    assert.equal((await panel.read(world => world.readMap!(page, signal))).error!.message, 'Repository map unavailable');
    assert.equal(panel.reads('code-repositories').length, 3);
    assert.equal(panel.control()!.value, '');
    assert.deepEqual([...panel.control()!.options].map(option => option.textContent), ['Project folder', 'api', 'web']);
    assert.match(panel.container.textContent, /That repository is no longer available\. Showing the project folder\./);
    assert.equal(typeof panel.world().inspectPath, 'function');
    assert.equal((await panel.read(world => world.readMap!(page, signal))).value!.source, 'workspace');
    assert.deepEqual(panel.reads('checkout-map').at(-1)?.input, page);
    assert.ok(panel.calls.every(call => call.input.repository !== replacement.id));
    // No choice, reply or withdrawal started a read of the thread's own files.
    assert.deepEqual(panel.reads('impact'), []);

    // Returning to the folder clears the notice.
    await panel.choose(api.id);
    await panel.choose('');
    assert.doesNotMatch(panel.container.textContent, /no longer available/);
    assert.equal(typeof panel.world().inspectPath, 'function');

    // Unmount revokes the mounted reader even if its host ignores cancellation.
    const late = Promise.withResolvers<Reply>();
    maps.push(late.promise);
    const pending = panel.world().readMap!(page, signal);
    await panel.unmount();
    late.resolve({ ok: true, value: survey('0'.repeat(64), 'workspace') });
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(panel.reads('code-repositories').length, 3);
  }, 30000);

test.skipIf(Boolean(skip))('the project page keeps its folder survey and never asks for a thread repository', async t => {
  const project = { environmentId: thread.environmentId, projectId: thread.projectId };
  const panel = await mount(t, 'navigation.page', project, {
    'project-map': () => ({ ok: true, value: survey('0'.repeat(64), 'workspace') }),
  });
  assert.equal((await panel.read(world => world.readMap!(page, panel.signal))).value!.source, 'workspace');
  assert.deepEqual(panel.reads('project-map').map(call => [call.input, call.scope]), [[page, { type: 'project', ...project }]]);
  assert.equal(panel.reads('code-repositories').length, 0);
  assert.equal(panel.control(), undefined);
}, 30000);

test.skipIf(Boolean(skip))('an opened project with no threads owns its repository choice, gates and in-flight reads', async t => {
    const project = { environmentId: thread.environmentId, projectId: 'alpha' };
    const other = { ...project, projectId: 'beta' };
    const destinations = [project, other].map(({ projectId }) => ({ projectId, label: projectId }));
    const a = '1'.repeat(64) + '.' + 'a'.repeat(64);
    const b = '2'.repeat(64) + '.' + 'b'.repeat(64);
    const replacement = '2'.repeat(64) + '.' + 'c'.repeat(64);
    const address = { checkoutId: 'a'.repeat(64), head: null };
    const folder = { ok: true, value: survey('0'.repeat(64), 'workspace') } as const;
    const choices = { ok: true, value: { repositories: [{ id: a, name: 'app' }, { id: b, name: 'app' }] } } as const;
    const opened: Request[] = [];
    const host: Host = {
      actions: { openRuntimeRequest: request => { opened.push(request); return { status: 'completed' }; } },
      navigation: { subscribe: () => () => {}, getSnapshot: () => destinations },
      'project-repositories': () => choices,
      'project-map': input => input.repository ? { ok: true, value: survey(address.checkoutId) } : folder,
      'project-graph': () => ({ ok: true, value: { ...address, state: 'partial' } }),
      'project-places': () => ({ ok: true, value: { ...address, state: 'search' } }),
    };
    const panel = await mount(t, 'navigation.page', project, host);
    const { signal } = panel;
    assert.equal(panel.control(), undefined);
    assert.equal(panel.reads('project-repositories').length, 0);
    await panel.read(world => world.readMap!(page, signal));
    assert.deepEqual([...panel.control()!.options].map(option => [option.value, option.textContent]),
      [['', 'Project folder'], [a, 'app'], [b, 'app (2)']]);
    assert.equal(panel.control()!.value, '');
    const initial = panel.world();
    assert.equal(typeof initial.onOpenRequest, 'function');
    await panel.choose(a);
    const first = panel.world();
    assert.equal(first.onOpenRequest, undefined);
    assert.equal(first.selectedRepository, a);
    for (const key of ['inspectPath', 'journey', 'operator', 'currentActorId', 'readChecks'] as const)
      assert.equal(first[key], undefined);
    const graph = { ...address, paths: ['app.ts'] };
    const places = { ...address, search: 'load' };
    assert.equal((await first.readMap!(page, signal)).checkoutId, address.checkoutId);
    assert.equal((await first.readGraph!(graph, signal)).state, 'partial');
    assert.equal((await first.readPlaces!(places, signal)).state, 'search');
    assert.deepEqual(panel.calls.slice(-3).map(({ operation, input }) => [operation, input]), [
      ['project-map', { ...page, repository: a }], ['project-graph', { ...graph, repository: a }],
      ['project-places', { ...places, repository: a }],
    ]);
    assert.ok(panel.calls.every(call => call.scope.type === 'project' && call.scope.projectId === 'alpha' &&
      !('threadId' in call.scope) && !call.operation.startsWith('checkout-') && call.operation !== 'code-repositories'));

    const listing = Promise.withResolvers<Reply>();
    let pendingListing: AbortSignal | undefined;
    host['project-repositories'] = (_, signal) => {
      pendingListing = signal;
      return listing.promise;
    };
    await panel.focus();
    const reply = Promise.withResolvers<Reply>();
    host['project-map'] = host['project-graph'] = host['project-places'] = () => reply.promise;
    host['open-issues'] = () => reply.promise;
    const pending = [first.readMap!(page, signal), first.readGraph!(graph, signal), first.readPlaces!(places, signal),
      first.readIssues!(signal)];
    await panel.choose(b);
    await panel.choose(a);
    assert.equal(pendingListing?.aborted, true);
    listing.resolve(forbidden);
    host['project-repositories'] = () => choices;
    reply.resolve({ ok: true, value: survey(address.checkoutId) });
    const [map, structure, directory, issues] = await Promise.allSettled(pending);
    assert.equal(issues?.status, 'rejected');
    assert.equal(issues.reason.name, 'AbortError');
    assert.equal(map?.status, 'rejected');
    assert.equal(map.reason.name, 'AbortError');
    assert.equal(structure?.status, 'rejected');
    assert.equal(structure.reason.name, 'AbortError');
    assert.equal(directory?.status, 'fulfilled');
    assert.deepEqual(directory.value, { state: 'unavailable' });
    const revoked = async (world: World) => {
      const count = panel.calls.length;
      await assert.rejects(world.readMap!(page, signal), { name: 'AbortError' });
      await assert.rejects(world.readGraph!(graph, signal), { name: 'AbortError' });
      assert.deepEqual(await world.readPlaces!(places, signal), { state: 'unavailable' });
      await assert.rejects(world.readIssues!(signal), { name: 'AbortError' });
      const path = 'old.ts';
      world.rememberGate!({ ...address, branch: null, path,
        pose: { path, distance: 0, side: 0, facing: 1 }, route: { path, near: 0, far: 1, length: 1 },
      });
      assert.equal(panel.world().returnGate!(address.checkoutId), undefined);
      assert.equal(panel.calls.length, count);
    };
    assert.equal(panel.world().selectedRepository, a);
    await revoked(first);
    await panel.choose('');
    await initial.onOpenRequest!({ ...thread, projectId: project.projectId, requestId: 'old' });
    assert.equal(opened.length, 0);
    await panel.read(world => world.onOpenRequest!({ ...thread, projectId: project.projectId, requestId: 'current' }));
    assert.deepEqual(opened.map(request => request.requestId), ['current']);
    await panel.choose(a);
    const selected = panel.world();
    const delayed = Promise.withResolvers<Reply>();
    host['project-map'] = () => delayed.promise;
    const earlier = selected.readMap!(page, signal);
    await panel.render(other);
    assert.equal(panel.control(), undefined);
    assert.equal(panel.world().selectedRepository, undefined);
    await panel.render(project);
    delayed.resolve(folder);
    await assert.rejects(earlier, { name: 'AbortError' });
    await revoked(selected);

    host['project-map'] = () => folder;
    await panel.read(world => world.readMap!(page, signal));
    await panel.choose(b);
    const removed = panel.world();
    host['project-repositories'] = () => ({ ok: true, value: { repositories: [
      choices.value.repositories[0], { id: replacement, name: 'app' },
    ] } });
    host['project-map'] = () => ({ ok: false, code: 'plugin-error', retryable: false });
    await panel.read(world => world.readMap!(page, signal));
    assert.equal(panel.control()!.value, '');
    assert.match(panel.container.textContent, /no longer available/);
    assert.deepEqual([...panel.control()!.options].map(option => option.value), ['', a, replacement]);
    assert.ok(panel.calls.every(call => call.input.repository !== replacement));
    await revoked(removed);
    await panel.choose(replacement);
    const denied = panel.world();
    host['project-places'] = () => forbidden;
    await panel.read(world => world.readPlaces!(places, signal));
    assert.equal(panel.control(), undefined);
    await revoked(denied);

    host['project-map'] = () => folder;
    await panel.read(world => world.readMap!(page, signal));
    await panel.choose(a);
    const last = panel.world();
    host.squad = () => forbidden;
    await panel.refresh();
    assert.equal(panel.control(), undefined);
    assert.match(panel.container.textContent, /evidence is unavailable/);
    await assert.rejects(last.readMap!(page, signal), { name: 'AbortError' });
  }, 30000);


test.skipIf(Boolean(skip))('a project page reads its open pull requests, and enters and leaves a linked worktree', async t => {
  const project = { environmentId: thread.environmentId, projectId: thread.projectId };
  const id = ['a', 'b', 'c'].map(letter => letter.repeat(64)).join('.');
  const open = { state: 'listed', incomplete: true, pullRequests: [] };
  let refused: string | undefined;
  const panel = await mount(t, 'navigation.page', project, {
    'open-pull-requests': () => ({ ok: true, value: open }),
    'project-worktrees': input => refused ? { ok: false, code: refused, retryable: false } : { ok: true, value: { state: 'listed', incomplete: false,
      worktrees: [{ id, name: 'topic', branch: 'topic', ...(input.repository && { checkoutId: 'linked' }) }] } },
    'project-map': input => ({ ok: true, value: survey(input.worktree ? 'linked' : 'home') }),
  });
  assert.deepEqual((await panel.read(world => world.readPullRequests!(panel.signal))).value, open);
  const worktrees = () => panel.read(world => world.readWorktrees!('repository', panel.signal));
  assert.deepEqual((await worktrees()).value, { state: 'listed', incomplete: false,
    worktrees: [{ id, name: 'topic', branch: 'topic', checkoutId: 'linked' }] });
  refused = 'forbidden';
  assert.deepEqual((await worktrees()).value, { state: 'denied' });
  refused = 'deadline';
  assert.match(String((await worktrees()).error), /Linked worktrees unavailable/);
  refused = undefined;
  const { act } = await (loaded ??= loadFixture());
  const tip = { name: 'topic', worktree: 'topic', checkoutId: 'linked', current: false, primary: false, prunable: false, at: null, ahead: null, behind: null };
  const found = (await panel.read(world => world.findWorktree!(tip, panel.signal))).value;
  assert.ok(found?.state === 'found');
  await act(async () => found.enter());
  const linked = globalThis.tdWorld?.worktree;
  assert.ok(linked);
  assert.deepEqual([globalThis.tdWorld?.selectedRepository, linked.id], [id, id]);
  assert.equal((await panel.read(world => world.readMap!(page, panel.signal))).value?.checkoutId, 'linked');
  assert.equal(panel.control()?.selectedOptions[0]?.textContent, 'Worktree · topic · topic');
  await act(async () => linked.leave());
  assert.ok(globalThis.tdWorld);
  assert.equal(globalThis.tdWorld.worktree, undefined);
  assert.equal((await panel.read(world => world.readMap!(page, panel.signal))).value?.checkoutId, 'home');
}, 30000);
