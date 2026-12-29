import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test, type TestContext } from '@rstest/core';
import type { FeatureClient } from '@t3tools/plugin-api/feature-client';
import type { WorkspacePanelProps } from '@t3tools/plugin-api/ui';

const host = process.env.T3_ROOT;
const hostTest = test.skipIf(!host);
const scope = { environmentId: 'env', projectId: 'project', threadId: 'thread' } as WorkspacePanelProps['scope'];
let fixture: ReturnType<typeof loadFixture> | undefined;

async function loadFixture() {
  assert.ok(host);
  const web = createRequire(join(host, 'apps/web/package.json'));
  const dashboard = createRequire(resolve(import.meta.dirname, '../../../../dashboard/package.json'));
  const ts = dashboard('typescript-compiler');
  const { JSDOM } = dashboard('jsdom');
  const hooks = registerHooks({
    load(url, context, next) {
      if (url.endsWith('/ImpactPanel.css')) return { format: 'module', source: '', shortCircuit: true };
      if (!url.endsWith('/ProjectSummaries.tsx')) return next(url, context);
      const fileName = fileURLToPath(url);
      const { outputText } = ts.transpileModule(readFileSync(fileName, 'utf8'), {
        fileName,
        compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023,
          verbatimModuleSyntax: true, allowImportingTsExtensions: true, rewriteRelativeImportExtensions: false },
      });
      return { format: 'module', source: outputText, shortCircuit: true };
    },
  });
  try {
    const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://127.0.0.1/', pretendToBeVisual: true });
    for (const key of ['window', 'document', 'navigator', 'FormData']) {
      Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true });
    }
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const react = pathToFileURL(web.resolve('react')).href;
    const reactDom = pathToFileURL(web.resolve('react-dom/client')).href;
    const [{ act, createElement }, { createRoot }, { FeatureClientProvider }, { ProjectSummaries }] = await Promise.all([
      import(react) as Promise<typeof import('react')>,
      import(reactDom) as Promise<{ createRoot(container: HTMLElement): { render(node: unknown): void; unmount(): void } }>,
      import('@t3tools/plugin-api/feature-client'),
      import('../../src/ProjectSummaries.tsx'),
    ]);
    return { act, createElement, createRoot, FeatureClientProvider, ProjectSummaries, dom };
  } finally {
    hooks.deregister();
  }
}

async function openSummaries(t: TestContext) {
  const { act, createElement, createRoot, FeatureClientProvider, ProjectSummaries, dom } = await (fixture ??= loadFixture());
  const reads: Array<{ operation: string; input: unknown; reply(value: unknown): void }> = [];
  const commands: Array<{ operation: string; input: unknown }> = [];
  const client = {
    invoke(_identity: unknown, { localId }: { localId: string }, input: unknown) {
      return new Promise(reply => reads.push({ operation: localId, input, reply }));
    },
    async command(_identity: unknown, _domain: string, { localId }: { localId: string }, input: unknown) {
      commands.push({ operation: localId, input });
      return { ok: true, value: { queued: 2 } };
    },
  } as unknown as FeatureClient;
  const container = document.body.appendChild(document.createElement('div'));
  const view = createRoot(container);
  t.onTestFinished(async () => {
    await act(() => view.unmount());
    container.remove();
  });
  await act(() => view.render(createElement(FeatureClientProvider, { client }, createElement(ProjectSummaries, { scope }))));
  const details = container.querySelector('details');
  const input = () => {
    const element = container.querySelector<HTMLInputElement>('input[name=query]');
    assert.ok(element);
    return element;
  };
  assert.ok(details);
  await act(async () => {
    details.open = true;
    details.dispatchEvent(new dom.window.Event('toggle'));
  });

  const button = (label: string) => [...container.querySelectorAll('button')].find(entry => entry.textContent === label);
  const click = async (label: string) => {
    const target = button(label);
    assert.ok(target, 'Missing button: ' + label);
    await act(async () => target.click());
  };
  const search = async (text: string) => {
    input().value = text;
    await click('Search summaries');
  };
  const answer = async (index: number, value: unknown) => {
    const read = reads[index];
    assert.ok(read);
    await act(async () => read.reply(value));
  };
  return { act, answer, button, click, commands, container, input, reads, search };
}

const completedAt = '2026-12-01T00:00:00.000Z';
const cursor = { offset: 1, revision: 4 };
const found = (excerpt: string, next: typeof cursor | null) => ({ ok: true, value: {
  state: 'ready', enabled: true, coverage: 'complete', hidden: 0, next,
  summaries: [{ id: 'a'.repeat(64), excerpt, threadId: 'thread', threadTitle: 'Ledger', turn: 1, completedAt, truncated: false }],
} });

hostTest('a new summary search invalidates the previous page cursor and keeps its own error', async t => {
  const panel = await openSummaries(t);
  await panel.search('ledger');
  await panel.answer(0, found('Ledger first page', cursor));
  assert.ok(panel.button('Next summaries'));

  await panel.search('journal');
  await panel.act(async () => panel.button('Next summaries')?.click());
  await panel.answer(1, { ok: true, value: { state: 'unavailable' } });
  if (panel.reads[2]) await panel.answer(2, found('Ledger second page', null));

  assert.equal(panel.input().value, 'journal');
  assert.match(panel.container.textContent ?? '', /The summaries could not be read\./);
  assert.doesNotMatch(panel.container.textContent ?? '', /Ledger (first|second) page/);
  assert.deepEqual(panel.reads.map(({ operation, input }) => ({ operation, input })), [
    { operation: 'project-summaries', input: { query: 'ledger' } },
    { operation: 'project-summaries', input: { query: 'journal' } },
  ]);
});

hostTest('summarizing earlier turns uses the latest check when replies arrive out of order', async t => {
  const panel = await openSummaries(t);
  const check = 'Check this thread’s earlier turns';
  await panel.click(check);
  await panel.click(check);
  assert.deepEqual(panel.reads.map(({ operation }) => operation), ['earlier-turns', 'earlier-turns']);

  const first = { runId: 'run-first', completedAt, ordinal: 1 };
  const second = { runId: 'run-second', completedAt, ordinal: 2 };
  const ready = (optIn: number, turns: Array<typeof first>) =>
    ({ ok: true, value: { state: 'ready', optIn, total: turns.length, turns } });
  await panel.answer(1, ready(2, [first, second]));
  assert.match(panel.container.textContent ?? '', /2 earlier turns have no summary/);
  await panel.answer(0, ready(1, [first]));

  assert.match(panel.container.textContent ?? '', /2 earlier turns have no summary/);
  await panel.click('Summarize the next 2');
  assert.deepEqual(panel.commands, [{ operation: 'summarize-earlier-turns', input: {
    optIn: 2, turns: [{ runId: first.runId, completedAt }, { runId: second.runId, completedAt }],
  } }]);
});
