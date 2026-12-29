import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test, type TestContext } from '@rstest/core';
import type { ComponentType } from 'react';
import type { FeatureClient } from '@t3tools/plugin-api/feature-client';
import { identity } from '../../src/schema.ts';

type Scope = { environmentId: string; projectId: string; threadId: string };
type Held = { operation: string; input: Record<string, unknown>; signal: AbortSignal; reply: (value: unknown) => void };
type Collection = { onUpdate: (update: { type: string; requestId: string; cursor: string; revision: number }, attempt: { signal: AbortSignal }) => void };

const root = process.env.T3_ROOT;
const hostTest = test.skipIf(!root);
const scope: Scope = { environmentId: 'e', projectId: 'p', threadId: 't' };
let loaded: ReturnType<typeof loadFixture> | undefined;

// The panels are mounted as written. Every read waits until a test answers it, so the order of replies is the test's.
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
  for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'Event', 'MutationObserver', 'FormData'])
    Object.defineProperty(globalThis, key, { value: key === 'window' ? dom.window : dom.window[key], configurable: true });
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, __TRACEDECAY_HAS_ENGINE__: true, __TRACEDECAY_IDENTITY__: identity });
  const reactDomClient = 'react-dom/client';
  const rootModule: Promise<{ createRoot(container: HTMLElement): { render(node: unknown): void; unmount(): void } }> = import(reactDomClient);
  const summariesModule = '../../src/ProjectSummaries.tsx';
  const factsModule = '../../src/FactsPanel.tsx';
  const [{ act, createElement }, { createRoot }, { FeatureClientProvider }, { ProjectSummaries }, { FactsPanel }] = await Promise.all([
    import('react'), rootModule, import('@t3tools/plugin-api/feature-client'), import(summariesModule), import(factsModule),
  ]);
  return { act, createElement, createRoot, FeatureClientProvider, ProjectSummaries, FactsPanel, dom };
}

async function mount(t: TestContext, panel: 'summaries' | 'facts', client: Record<string, unknown>) {
  const { act, createElement, createRoot, FeatureClientProvider, ProjectSummaries, FactsPanel, dom } = await (loaded ??= loadFixture());
  const container = document.createElement('div');
  document.body.append(container);
  const view = createRoot(container);
  const unmount = () => act(() => view.unmount());
  t.onTestFinished(async () => { await unmount(); container.remove(); });
  const settle = () => act(() => new Promise(done => setTimeout(done, 0)));
  const Component = (panel === 'summaries' ? ProjectSummaries : FactsPanel) as ComponentType<{ scope: Scope }>;
  await act(() => view.render(createElement(FeatureClientProvider, { client: client as unknown as FeatureClient },
    createElement(Component, { scope }))));
  const button = (label: string) => [...container.querySelectorAll('button')].find(entry => entry.textContent === label);
  const click = async (label: string) => {
    const target = button(label);
    assert.ok(target, 'no button ' + label);
    await act(async () => target.click());
    await settle();
  };
  const type = async (element: HTMLInputElement | HTMLTextAreaElement, text: string) => {
    await act(async () => {
      const prototype = element instanceof dom.window.HTMLTextAreaElement ? dom.window.HTMLTextAreaElement : dom.window.HTMLInputElement;
      Object.getOwnPropertyDescriptor(prototype.prototype, 'value')!.set!.call(element, text);
      element.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
  };
  const openDetails = async () => {
    const details = container.querySelector('details')!;
    await act(async () => { details.open = true; details.dispatchEvent(new dom.window.Event('toggle')); });
    await settle();
  };
  const status = () => [...container.querySelectorAll('[role=status]')].map(entry => entry.textContent).filter(Boolean).join(' / ');
  return { act, container, settle, button, click, type, openDetails, status };
}

/** Reads that a test answers by hand, in any order. */
function heldReads() {
  const waiting: Held[] = [];
  return {
    waiting,
    ask: (operation: string, input: Record<string, unknown>, signal: AbortSignal) =>
      new Promise(reply => waiting.push({ operation, input, signal, reply })),
    async answer(at: number, value: unknown, view: Awaited<ReturnType<typeof mount>>) {
      const [one] = waiting.splice(at, 1);
      assert.ok(one, 'no read to answer at ' + at);
      await view.act(async () => one.reply(value));
      await view.settle();
    },
  };
}

// ProjectSummaries
const summary = { id: 's1', threadTitle: 'A thread', turn: 1, completedAt: '2026-12-01T00:00:00.000Z', truncated: false };
const found = (excerpt: string) => ({ ok: true, value: { state: 'ready', enabled: true, hidden: 0, next: null, summaries: [{ ...summary, excerpt }] } });
const listed = (view: { container: HTMLElement }) => view.container.querySelector('article p:nth-of-type(2)')?.textContent;

async function openSummaries(t: TestContext) {
  const reads = heldReads();
  const view = await mount(t, 'summaries', {
    invoke: (_identity: unknown, operation: { localId: string }, input: Record<string, unknown>, options: { signal: AbortSignal }) =>
      reads.ask(operation.localId, input, options.signal),
    command() { throw new Error('Reading summaries must not issue a command'); },
  });
  await view.openDetails();
  const search = async (text: string) => {
    await view.type(view.container.querySelector<HTMLInputElement>('input[name=query]')!, text);
    await view.click('Search summaries');
  };
  return { reads, view, search };
}

hostTest('an older summary search that answers last does not replace the newer one', async t => {
  const { reads, view, search } = await openSummaries(t);
  await search('first');
  await search('second');
  assert.deepEqual(reads.waiting.map(read => read.input.query), ['first', 'second']);
  await reads.answer(1, found('result of second'), view);
  await reads.answer(0, found('result of first'), view);
  assert.equal(listed(view), 'result of second', 'the list belongs to the last search');
  assert.equal(view.container.querySelector<HTMLInputElement>('input[name=query]')!.value, 'second');
});

hostTest('a summary search that fails is not hidden by an older search that answers late', async t => {
  const { reads, view, search } = await openSummaries(t);
  await search('first');
  await search('second');
  await reads.answer(1, { ok: false, code: 'unavailable', retryable: true }, view);
  await reads.answer(0, found('result of first'), view);
  assert.equal(listed(view), undefined, 'the older answer is not shown as the answer to the last search');
  assert.match(view.status(), /could not be read/);
});

hostTest('a double click on Show more asks for each piece of a message once', async t => {
  const { reads, view } = await openSummaries(t);
  await view.click('Search summaries');
  await reads.answer(0, found('short'), view);
  const piece = (offset: number, text: string, next: { source: number; offset: number } | null) => ({ ok: true, value: {
    state: 'ready', model: 'm', statements: [{ text: 'said', sources: [1] }], sources: [{ role: 'user', whole: true }],
    originals: [{ source: 1, offset, text }], next,
  } });
  await view.click('Show the original messages');
  await reads.answer(0, piece(0, 'PART-ONE', { source: 1, offset: 100 }), view);
  await view.click('Show more');
  await view.click('Show more');
  assert.equal(reads.waiting.length, 1, 'the second click waits for the first read');
  await reads.answer(0, piece(100, 'PART-TWO', null), view);
  assert.deepEqual([...view.container.querySelectorAll('blockquote')].map(entry => entry.textContent?.trim()), ['1. User PART-ONE', 'PART-TWO']);
  assert.equal(view.button('Show more'), undefined, 'the last piece has no next one');
});

// FactsPanel
type Fact = ReturnType<typeof fact>;
const fact = (letter: string, text: string, revision: number) => ({ type: 'fact', id: letter.repeat(20), kind: 'note', tags: [] as string[], text, truncated: false,
  threadId: 't', savedAt: '2026-12-01T00:00:00Z', revision, citations: [] as unknown[], supersededBy: null,
  feedback: { helpful: 0, unhelpful: 0, irrelevant: 0 } });
const memory = (memoryRevision: number, items: readonly Fact[]) => ({ ok: true, value: { memoryRevision, decisionRevision: 1, recall: false,
  coverage: 'complete', unreadable: 0, next: null, items } });
const unavailable = { ok: false, code: 'unavailable', retryable: true };

async function openFacts(t: TestContext) {
  const reads = heldReads();
  const watches = new Map<string, Collection>();
  const view = await mount(t, 'facts', {
    availability: () => ({ available: true }),
    projectCollectionAvailability: () => ({ available: true }),
    commandAvailability: () => ({ available: true }),
    invoke: (_identity: unknown, operation: { localId: string }, input: Record<string, unknown>, options: { signal: AbortSignal }) =>
      reads.ask(operation.localId, input, options.signal),
    command: () => new Promise(() => {}),
    watchProjectCollection: (_identity: unknown, collection: string, options: Collection) => {
      watches.set(collection, options);
      return new Promise(() => {});
    },
  });
  const update = (collection: string, revision: number, type = 'update') => view.act(async () =>
    watches.get(collection)!.onUpdate({ type, requestId: 'r', cursor: String(revision), revision }, { signal: new AbortController().signal }));
  await view.openDetails();
  await update('facts', 1, 'snapshot');
  await update('decisions', 1, 'snapshot');
  const answer = (at: number, value: unknown) => reads.answer(at, value, view);
  const list = () => [...view.container.querySelectorAll('blockquote')].map(entry => entry.textContent).join(', ') || 'nothing';
  const editing = async (text: string) => {
    const row = [...view.container.querySelectorAll('article')].find(entry => entry.textContent?.includes(text));
    assert.ok(row, 'no fact ' + text);
    await view.act(async () => [...row.querySelectorAll('button')].find(entry => entry.textContent === 'Edit')!.click());
    await view.settle();
  };
  const draft = () => view.container.querySelector('textarea')!.value;
  return { reads, view, update, answer, list, editing, draft };
}

hostTest('a refresh that fails says the list may be out of date', async t => {
  const { reads, view, update, answer, list } = await openFacts(t);
  await answer(0, memory(1, [fact('a', 'X', 1)]));
  assert.equal(view.status(), '');
  // Another conversation forgets X.
  await update('facts', 2);
  await answer(0, unavailable);
  assert.equal(reads.waiting.length, 0);
  assert.equal(list(), 'X');
  assert.match(view.status(), /out of date/);
  // The next read that works replaces the list and the notice.
  await update('facts', 3);
  await answer(0, memory(3, []));
  assert.equal(list(), 'nothing');
  assert.equal(view.status(), '');
});

hostTest('a search the user started and a change replaced still says when it fails', async t => {
  const { reads, view, update, answer, list } = await openFacts(t);
  await answer(0, memory(1, [fact('a', 'X', 1)]));
  await view.type(view.container.querySelector<HTMLInputElement>('input[type=search]')!, 'ledger');
  await view.click('Search');
  await update('facts', 2);
  assert.deepEqual(reads.waiting.map(read => [read.input.query, read.signal.aborted]), [['ledger', true], ['ledger', false]]);
  await answer(1, unavailable);
  assert.equal(list(), 'X');
  assert.match(view.status(), /unavailable/);
});

for (const [name, detail, message] of [
  ['forgotten', [] as Fact[], /forgotten or superseded/],
  ['changed', [fact('a', 'X, new text', 2)], /changed elsewhere/],
] as const) {
  hostTest(`a fact ${name} elsewhere puts no notice on the other fact being edited`, async t => {
    const { reads, view, update, answer, editing, draft } = await openFacts(t);
    await answer(0, memory(1, [fact('a', 'X', 1), fact('b', 'Y', 3)]));
    await editing('X');
    await update('facts', 2);
    await answer(0, memory(2, [...detail, fact('b', 'Y', 3)]));
    // The panel reads X again to see what became of it. Meanwhile the user moves on to Y.
    assert.deepEqual(reads.waiting.map(read => read.input), [{ id: 'a'.repeat(20) }]);
    await view.click('Cancel edit');
    await editing('Y');
    await answer(0, memory(2, detail));
    assert.equal(draft(), 'Y');
    assert.doesNotMatch(view.status(), message);
  });
}

hostTest('a fact forgotten elsewhere closes its own edit with a notice', async t => {
  const { view, update, answer, editing, draft } = await openFacts(t);
  await answer(0, memory(1, [fact('a', 'X', 1)]));
  await editing('X');
  await update('facts', 2);
  await answer(0, memory(2, []));
  await answer(0, memory(2, []));
  assert.equal(draft(), '');
  assert.match(view.status(), /forgotten or superseded/);
});
