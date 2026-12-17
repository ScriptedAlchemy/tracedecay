import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = process.env.T3_ROOT;
const skip = !root && 'T3_ROOT is not set';
const thread = { environmentId: 'environment', projectId: 'project', threadId: 'thread' };
const page = { directory: '', offset: 0, branches: false };
const api = { id: 'a'.repeat(64) + '.' + 'f'.repeat(64), name: 'api' };
const web = { id: 'b'.repeat(64) + '.' + 'f'.repeat(64), name: 'web' };
const survey = (checkoutId, source) => ({ ...(source && { source }), checkoutId, branch: null, head: null, baseline: null,
  shallow: false, count: 0, total: 0, partial: true, observedAt: 1, tips: [], largest: [], changes: [], entries: [] });
const forbidden = { ok: false, code: 'forbidden', retryable: false };
let loaded;

// The world is replaced by a recorder. These checks cover what the panel hands to it.
async function load() {
  loaded ??= (async () => {
    const web = createRequire(join(root, 'apps/web/package.json'));
    const ts = createRequire(join(root, 'package.json'))(join(root, 'node_modules/.pnpm/node_modules/typescript'));
    const { JSDOM } = createRequire(resolve(import.meta.dirname, '../../../dashboard/package.json'))('jsdom');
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
          source: 'export function SquadView(props) { globalThis.tdWorld = props.projectWork; return null; }' };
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
    const [{ act, createElement, StrictMode }, { createRoot }, { FeatureClientProvider }, { uiPlugin }] = await Promise.all([
      import('react'), import('react-dom/client'), import('@t3tools/plugin-api/feature-client'), import('../src/client.tsx'),
    ]);
    return { act, createElement, createRoot, FeatureClientProvider, StrictMode, uiPlugin, dom };
  })();
  return loaded;
}

async function mount(t, kind, scope, host) {
  const { act, createElement, createRoot, FeatureClientProvider, StrictMode, uiPlugin, dom } = await load();
  const calls = [];
  const client = {
    availability: () => ({ available: false }),
    commandAvailability: () => ({ available: false }),
    command() { throw new Error('Choosing a repository must not issue a feature command'); },
    async invoke(_identity, operation, input, { scope, signal }) {
      calls.push({ operation: operation.localId, input, scope });
      if (operation.localId === 'squad') return { ok: true, value: { revision: 1, state: 'ready', threads: [], next: null } };
      return host[operation.localId]?.(input, signal) ?? forbidden;
    },
  };
  const activity = { subscribe: () => () => {}, getSnapshot: () => ({ items: [] }) };
  const actions = {
    openResource() { throw new Error('Choosing a repository must not open a request'); },
    openSource() { throw new Error('Choosing a repository must not open a source file'); },
  };
  const container = document.createElement('div');
  document.body.append(container);
  const view = createRoot(container);
  const unmount = () => act(() => view.unmount());
  t.after(async () => { await unmount(); container.remove(); delete globalThis.tdWorld; });
  const settle = () => act(() => new Promise(done => setTimeout(done, 0)));
  const { Component } = uiPlugin.contributions.find(contribution => contribution.kind === kind);
  await act(() => view.render(createElement(StrictMode, null,
    createElement(FeatureClientProvider, { client },
      createElement(Component, { scope, ...(kind === 'workspace.panel' && { activity, actions }) })))));
  await settle();
  const control = () => [...container.querySelectorAll('label')].find(label => label.firstChild?.textContent === 'Repository')
    ?.querySelector('select');
  const signal = new AbortController().signal;
  return {
    calls, container, control, settle, signal, unmount,
    world: () => globalThis.tdWorld,
    reads: operation => calls.filter(call => call.operation === operation),
    // Reads start in the world. Await them inside act so the panel can follow a new listing.
    async read(run) {
      let reply;
      await act(async () => { reply = await run(globalThis.tdWorld).then(value => ({ value }), error => ({ error })); });
      await settle();
      return reply;
    },
    async choose(id) {
      await act(() => {
        control().value = id;
        control().dispatchEvent(new dom.window.Event('change', { bubbles: true }));
      });
    },
    async focus() {
      await act(async () => { control().dispatchEvent(new dom.window.Event('focusin', { bubbles: true })); });
      await settle();
    },
  };
}

test('the thread panel offers registered repositories for a plain folder and reads only the chosen one',
  { skip, timeout: 30000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'] });
    let listing = [api, web];
    let refuse = false;
    const maps = [];
    const panel = await mount(t, 'workspace.panel', thread, {
      'code-repositories': () => ({ ok: true, value: { repositories: listing, partial: false } }),
      'checkout-map': input => {
        if (maps.length) return maps.shift();
        if (input.repository === undefined) return { ok: true, value: survey('0'.repeat(64), 'workspace') };
        return refuse ? { ok: false, code: 'plugin-error', retryable: false }
          : { ok: true, value: survey(input.repository.slice(0, 64)) };
      },
    });
    const { signal } = panel;

    // Nothing is listed or offered until the world finds a plain folder.
    assert.equal(panel.control(), undefined);
    assert.equal(panel.reads('code-repositories').length, 0);
    assert.equal(typeof panel.world().inspectPath, 'function');
    assert.equal((await panel.read(world => world.readMap(page, signal))).value.source, 'workspace');
    assert.deepEqual(panel.reads('code-repositories').map(call => [call.input, call.scope]), [[{}, thread]]);
    assert.deepEqual([...panel.control().options].map(option => [option.value, option.textContent]),
      [['', 'Project folder'], [api.id, 'api'], [web.id, 'web']]);
    assert.equal(panel.control().value, '');
    assert.equal(typeof panel.world().inspectPath, 'function');
    assert.deepEqual(panel.reads('checkout-map').map(call => call.input), [page]);

    // The chosen repository has its own address. Thread-owned inspection does not follow it there.
    await panel.choose(api.id);
    assert.equal(panel.control().value, api.id);
    assert.equal(panel.world().inspectPath, undefined);
    const chosen = await panel.read(world => world.readMap({ ...page, search: 'run' }, signal));
    assert.equal(chosen.value.checkoutId, api.id.slice(0, 64));
    assert.deepEqual(panel.reads('checkout-map').at(-1), { operation: 'checkout-map', scope: thread,
      input: { ...page, search: 'run', repository: api.id } });

    // Opening the choice asks T3 again, so a repository registered since then can be chosen.
    await panel.focus();
    assert.equal(panel.reads('code-repositories').length, 1);
    t.mock.timers.tick(2_000);
    await panel.focus();
    assert.equal(panel.reads('code-repositories').length, 2);
    assert.equal(panel.control().value, api.id);

    // A reply for the earlier choice arrives after the next one and is dropped.
    const reply = Promise.withResolvers();
    maps.push(reply.promise);
    const earlier = panel.world().readMap(page, signal);
    await panel.choose(web.id);
    reply.resolve({ ok: true, value: survey(api.id.slice(0, 64)) });
    await assert.rejects(earlier, { name: 'AbortError' });
    assert.equal(panel.world().inspectPath, undefined);
    assert.equal((await panel.read(world => world.readMap(page, signal))).value.checkoutId, web.id.slice(0, 64));
    assert.equal(panel.reads('checkout-map').at(-1).input.repository, web.id);

    // T3 replaces the chosen repository with another of the same name. The choice ends.
    const replacement = { id: 'c'.repeat(64) + '.' + 'f'.repeat(64), name: web.name };
    listing = [api, replacement];
    refuse = true;
    t.mock.timers.tick(5_000);
    assert.equal((await panel.read(world => world.readMap(page, signal))).error.message, 'Repository map unavailable');
    assert.equal(panel.reads('code-repositories').length, 3);
    assert.equal(panel.control().value, '');
    assert.deepEqual([...panel.control().options].map(option => option.textContent), ['Project folder', 'api', 'web']);
    assert.match(panel.container.textContent, /That repository is no longer available\. Showing the project folder\./);
    assert.equal(typeof panel.world().inspectPath, 'function');
    assert.equal((await panel.read(world => world.readMap(page, signal))).value.source, 'workspace');
    assert.deepEqual(panel.reads('checkout-map').at(-1).input, page);
    assert.ok(panel.calls.every(call => call.input.repository !== replacement.id));
    // No choice, reply or withdrawal started a read of the thread's own files.
    assert.deepEqual(panel.reads('impact'), []);

    // Returning to the folder clears the notice.
    await panel.choose(api.id);
    await panel.choose('');
    assert.doesNotMatch(panel.container.textContent, /no longer available/);
    assert.equal(typeof panel.world().inspectPath, 'function');

    // Unmount revokes the mounted reader even if its host ignores cancellation.
    const late = Promise.withResolvers();
    maps.push(late.promise);
    const pending = panel.world().readMap(page, signal);
    await panel.unmount();
    late.resolve({ ok: true, value: survey('0'.repeat(64), 'workspace') });
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(panel.reads('code-repositories').length, 3);
  });

test('the project page keeps its folder survey and never asks for a thread repository', { skip, timeout: 30000 }, async t => {
  const project = { environmentId: thread.environmentId, projectId: thread.projectId };
  const panel = await mount(t, 'navigation.page', project, {
    'project-map': () => ({ ok: true, value: survey('0'.repeat(64), 'workspace') }),
  });
  assert.equal((await panel.read(world => world.readMap(page, panel.signal))).value.source, 'workspace');
  assert.deepEqual(panel.reads('project-map').map(call => [call.input, call.scope]), [[page, { type: 'project', ...project }]]);
  assert.equal(panel.reads('code-repositories').length, 0);
  assert.equal(panel.control(), undefined);
});
