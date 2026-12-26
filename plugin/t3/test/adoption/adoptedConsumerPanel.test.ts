import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { join, resolve } from 'node:path';
import { test } from '@rstest/core';
import type { WorkspacePanelProps } from '@t3tools/plugin-api/ui';
import type { FeatureClient } from '@t3tools/plugin-api/feature-client';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Renders the real panel in jsdom with the T3 web app's React. TSX is
// transpiled in memory per import; nothing is written or bundled.
const root = process.env.T3_ROOT;

// A host double with only the members the panel calls.
const partial = <Host>(members: object) => members as Host;
type Call = [op: string, input: unknown, scope: unknown];
type Reader = 'adopted-decisions' | 'adopted-summaries';
type Operation = { localId: Reader; version: string; access: string };
type Scope = { environmentId: string; projectId: string; threadId: string };
type Root = { render: (node: unknown) => void; unmount: () => void };
// The fixture's `next = null` default narrows its inferred parameter to null.
type Page = (records: object[], next?: number | null) => unknown;

async function load() {
  assert.ok(root);
  const web = createRequire(join(root, 'apps/web/package.json'));
  const dashboard = createRequire(resolve(import.meta.dirname, '../../../../dashboard/package.json'));
  const ts = dashboard('typescript-compiler');
  const { JSDOM } = dashboard('jsdom');
  // One React for the panel, the plugin API context and react-dom, resolved before hooks apply.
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
      if (!url.endsWith('.tsx')) return next(url, context);
      const { outputText } = ts.transpileModule(readFileSync(fileURLToPath(url), 'utf8'), {
        fileName: fileURLToPath(url),
        compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023,
          verbatimModuleSyntax: true, allowImportingTsExtensions: true, rewriteRelativeImportExtensions: false },
      });
      return { format: 'module', source: outputText, shortCircuit: true };
    },
  });
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://127.0.0.1/' });
  for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'Event', 'MutationObserver'])
    Object.defineProperty(globalThis, key, { value: key === 'window' ? dom.window : dom.window[key], configurable: true });
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const [{ act, createElement }, { createRoot }, { FeatureClientProvider }, { AdoptedPanel }, fixture] = await Promise.all([
    import('react'),
    // The plugin package has no react-dom types; the module comes from the T3 web app.
    import('react-dom/client' as string) as Promise<{ createRoot: (container: Element) => Root }>,
    import('@t3tools/plugin-api/feature-client'),
    import('../../src/AdoptedPanel.tsx'), import('../adoptedConsumerFixture.mjs'),
  ]);
  return { act, createElement, createRoot, FeatureClientProvider, AdoptedPanel, fixture, dom };
}

test.skipIf(!root)('adopted panel shows a reviewed snapshot read-only and closes on unavailable or retraction',
  { timeout: 30000 }, async () => {
    const { act, createElement, createRoot, FeatureClientProvider, AdoptedPanel, fixture: f, dom } = await load();
    const scope = { environmentId: 'env', projectId: 'project', threadId: 'thread' };
    const replies: Record<Reader, unknown[]> = { 'adopted-decisions': [], 'adopted-summaries': [] };
    const decisions = f.decisionsPage as Page;
    const summaries = f.summariesPage as Page;
    const invocations: { plugin: string; op: string; access: string; input: unknown; scope: Scope; deadlineMs: number }[] = [];
    let granted = false;
    const listeners = new Set<() => void>();
    const client = partial<FeatureClient>({
      availability: (_identity: unknown, operation: Operation, readScope: Scope) => ({ available: granted &&
        readScope.threadId === 'thread' && ['adopted-decisions', 'adopted-summaries'].includes(operation.localId) }),
      commandAvailability: () => ({ available: false }),
      async command() { throw new Error('the adopted panel must never issue a command'); },
      async invoke(identity: { pluginId: string }, operation: Operation, input: unknown,
        options: { scope: Scope; deadlineMs: number }) {
        invocations.push({ plugin: identity.pluginId, op: `${operation.localId}@${operation.version}`, access: operation.access,
          input, scope: options.scope, deadlineMs: options.deadlineMs });
        const reply = replies[operation.localId]?.shift();
        if (!reply) throw new Error(`unscripted ${operation.localId}`);
        return reply;
      },
    });
    const activity = partial<WorkspacePanelProps['activity']>({
      subscribe(listener: () => void) { listeners.add(listener); return () => listeners.delete(listener); },
    });
    const container = document.getElementById('root');
    assert.ok(container);
    const view = createRoot(container);
    const render = () => act(() => view.render(createElement(FeatureClientProvider, { client },
      createElement(AdoptedPanel, { scope, activity }))));
    const settle = () => act(() => new Promise(done => setTimeout(done, 0)));
    const text = () => container.textContent;
    const button = (name: string) => [...container.querySelectorAll('button')].find(item => item.textContent === name);
    const click = async (name: string) => {
      await act(() => {
        const target = button(name);
        assert.ok(target);
        target.click();
      });
      await settle();
    };

    // Without the host's read grant nothing is rendered and nothing is read.
    await render();
    assert.equal(container.innerHTML, '');
    assert.equal(invocations.length, 0);

    granted = true;
    replies['adopted-decisions'].push(decisions([
      f.saved('f1', 'Rust builds go through Bazel', { verdict: { value: 'standing', by: 'person', at: '2026-12-01T00:00:00Z' },
        supersedes: 'f0' }),
      f.forgotten('f2'),
    ], 2), decisions([f.saved('f3', 'Keep T3 generic')]));
    replies['adopted-summaries'].push(summaries([f.summary('s1')]));
    await render();
    assert.match(text(), /^Adopted decisions and summaries$/);
    assert.equal(invocations.length, 0, 'collapsed panel does not read');

    const details = container.querySelector('details');
    assert.ok(details);
    await act(async () => {
      details.open = true;
      details.dispatchEvent(new dom.window.Event('toggle'));
    });
    await settle();
    assert.match(text(), /Reviewed snapshot revision 3 from project source-project\.\s*Read-only\. In the command palette, type adopted:[^]*Only a direct recall command adds a decision to model context\./);
    assert.match(text(), /tracedecay recall-adopted f1/);
    assert.match(text(), /tracedecay recall-adopted f3/);
    assert.doesNotMatch(text(), /tracedecay recall-adopted f2/);
    assert.match(text(), /Decisions \(3\)/);
    assert.match(text(), /Rust builds go through Bazel/);
    assert.match(text(), /standing \(by person\)/);
    assert.match(text(), /Supersedes f0/);
    assert.match(text(), /forgotten before adoption\. Only its tombstone was adopted\./);
    assert.match(text(), /Keep T3 generic/);
    assert.match(text(), /Summaries for this thread \(1\)/);
    assert.match(text(), /s1 · s1/);
    assert.deepEqual(invocations.map(call => [call.op, call.access, call.input]), [
      ['adopted-decisions@1', 'read', {}],
      ['adopted-decisions@1', 'read', { offset: 2, digest: f.digest('a') }],
      ['adopted-summaries@1', 'read', {}],
    ]);
    assert.ok(invocations.every(call => call.plugin === 'tracedecay/workspace' &&
      JSON.stringify(call.scope) === JSON.stringify(scope) && call.deadlineMs === 20000));

    // A refused verification keeps the record listed with an explicit reason.
    replies['adopted-summaries'].push(f.refused('evidence-unavailable'));
    await click('Verify sources');
    assert.deepEqual(invocations.at(-1)?.input, { summaryId: 's1' });
    assert.match(text(), /cannot be verified\. The record stays listed\./);
    assert.match(text(), /Keep T3 generic/);

    // A retraction observed by any read hides everything shown from the snapshot.
    replies['adopted-summaries'].push(f.retracted());
    await click('Verify sources');
    assert.match(text(), /retracted at revision 4\. Its decisions and summaries are no longer shown\./);
    assert.doesNotMatch(text(), /Bazel|Keep T3 generic|Summaries for this thread/);

    // Thread activity rechecks; loss of the handoff reads as unavailable.
    replies['adopted-decisions'].push(f.closed('unavailable'));
    await act(() => listeners.forEach(listener => listener()));
    await act(() => new Promise(done => setTimeout(done, 1100)));
    assert.match(text(), /No reviewed adoption is available here\./);
    assert.doesNotMatch(text(), /Bazel|retracted/);

    replies['adopted-decisions'].push(
      decisions([f.saved('f1', 'Old decision text')], 1), decisions([f.forgotten('f1')]));
    await click('Refresh adopted history');
    assert.match(text(), /could not be read, so nothing from it is shown/);
    assert.doesNotMatch(text(), /Old decision text|recall-adopted|Summaries for this thread/);

    // A release or generation change during verification withdraws the entire listing.
    replies['adopted-decisions'].push(decisions([f.saved('f1', 'Old decision text')]));
    replies['adopted-summaries'].push(summaries([f.summary('s1')]), { ok: false, code: 'incompatible', retryable: false });
    await click('Refresh adopted history');
    assert.match(text(), /Old decision text/);
    await click('Verify sources');
    assert.match(text(), /No reviewed adoption is available here/);
    assert.doesNotMatch(text(), /Old decision text|recall-adopted|Summaries for this thread/);

    // A storage fault is shown as such, never as an empty adoption.
    replies['adopted-decisions'].push({ ok: false, code: 'plugin-error', retryable: false,
      pluginError: { _tag: 'FeatureProjectStorageError', reason: 'invalid-record' } });
    await click('Refresh adopted history');
    assert.match(text(), /could not be read, so nothing from it is shown\./);

    assert.ok(invocations.every(call => call.access === 'read'));
    // Renewed access must not silently reopen a previously expanded panel.
    const beforeRenewal = invocations.length;
    granted = false;
    await render();
    assert.equal(container.innerHTML, '');
    granted = true;
    await render();
    assert.equal(container.querySelector('details')?.open, false);
    assert.equal(invocations.length, beforeRenewal);
    await act(() => view.unmount());
  });

test.skipIf(!root)('palette selection rereads only the exact adopted match and labels its source',
  { timeout: 30000 }, async () => {
    const { act, createElement, createRoot, FeatureClientProvider, fixture: f } = await load();
    const { DecisionSearchResult } = await import('../../src/DecisionSearchResult.tsx');
    const { searchDecisions } = await import('../../src/decisionSearchSource.ts');
    const scope = { environmentId: 'host', projectId: 'source-project', threadId: 'thread' };
    const match = { id: 'fact-1', index: 7, revision: 4 };
    const { results: [hit] } = await searchDecisions({
      query: 'adopted: Bazel', limit: 10, scope, signal: new AbortController().signal,
      invoke: partial<Parameters<typeof searchDecisions>[0]['invoke']>(
        async () => f.ok({ state: 'matches', adoption: f.adoption(), matches: [match] })),
    });
    assert.ok(hit?.destination);
    const resultKey = hit.destination.resultKey;
    const row = { state: 'recalled', adoption: f.adoption(), ...match, content: 'Use Bazel.', evidenceRevision: 'ev-1',
      sources: f.saved(match.id, 'Use Bazel.').sources };
    const root = document.getElementById('root');
    assert.ok(root);
    const view = createRoot(root);
    const calls: Call[] = [];
    const render = async (reply: unknown) => {
      const client = partial<FeatureClient>({ invoke: async (_: unknown, op: Operation, input: unknown, { scope }: { scope: Scope }) => {
        calls.push([op.localId, input, scope]);
        return typeof reply === 'function' ? reply() : reply;
      } });
      await act(() => view.render(createElement(FeatureClientProvider, { client },
        createElement(DecisionSearchResult, { scope, resultKey }))));
    };
    let current: unknown = f.ok(row);
    await render(() => current);
    assert.deepEqual(calls, [['adopted-decisions', { recall: { digest: f.digest('a'), index: 7 } }, scope]]);
    assert.match(root.textContent, /Adopted · fact-1 · revision 4/);
    assert.match(root.textContent, /snapshot revision 3 from source-env \/ source-project/);
    assert.match(root.textContent, /Use Bazel\.[^]*evidence revision ev-1[^]*Thread thread · message m-fact-1/);
    current = f.retracted();
    await act(() => window.dispatchEvent(new window.Event('focus')));
    assert.match(root.textContent, /decision is unavailable/);
    assert.doesNotMatch(root.textContent, /Bazel|fact-1/);
    for (const reply of [f.closed('stale'), f.ok({ ...row, index: 8 }),
      f.ok({ ...row, adoption: f.adoption({ digest: f.digest('d') }) }),
      f.ok({ ...row, sources: [{ ...row.sources[0], threadId: 'sibling' }] }),
      f.decisionsPage([f.saved('fact-1', 'Archive only.')]), { ok: false, code: 'forbidden' }]) {
      await render(reply);
      assert.match(root.textContent, /decision is unavailable/);
      assert.doesNotMatch(root.textContent, /Bazel|Archive only|fact-1/);
    }
    await act(() => view.unmount());
  });
