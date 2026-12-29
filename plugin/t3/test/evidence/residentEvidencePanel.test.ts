import assert from 'node:assert/strict';
import { scope, resident, file, lineage, history } from '../residentEvidenceFixture.mjs';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { join, resolve } from 'node:path';
import { test } from '@rstest/core';
import type { FeatureClient } from '@t3tools/plugin-api/feature-client';
import type { ComponentProps, ReactNode } from 'react';
import { fileURLToPath, pathToFileURL } from 'node:url';

// A test double supplies only the members the code under test uses.
const double = <Service>(members: Partial<Service>) => members as Service;
type ReactDomClient = { createRoot(container: Element): { render(node: ReactNode): void; unmount(): void } };
type Operation = { localId: string; access?: string };
type ReadScope = { threadId?: string };
type InvokeOptions = { scope: ReadScope; deadlineMs?: number };

// Renders the real component in jsdom with the T3 web app's React. TSX is transpiled in memory.
const root = process.env.T3_ROOT;
const skip = !root;

async function load() {
  const web = createRequire(join(root ?? '', 'apps/web/package.json'));
  const dashboard = createRequire(resolve(import.meta.dirname, '../../../../dashboard/package.json'));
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
  const [{ act, createElement }, { createRoot }, { FeatureClientProvider }, { ResidentEvidence }] = await Promise.all([
    import('react'), // The plugin has no react-dom types. The assertion keeps the specifier literal for the bundler.
    import('react-dom/client' as string) as Promise<ReactDomClient>, import('@t3tools/plugin-api/feature-client'),
    import('../../src/ResidentEvidence.tsx'),
  ]);
  return { act, createElement, createRoot, FeatureClientProvider, ResidentEvidence, dom };
}

test.skipIf(skip)('resident evidence reads nothing until asked, credits exact items, and hides on stale or reselection',
  { timeout: 30000 }, async () => {
    const { act, createElement, createRoot, FeatureClientProvider, ResidentEvidence, dom } = await load();
    const calls: { op: string; access: string | undefined; input: unknown; scope: ReadScope; deadlineMs: number | undefined }[] = [];
    const replies: { ok: boolean; value: unknown }[] = [];
    const client = {
      availability: (_identity: unknown, operation: Operation, readScope: ReadScope) => ({
        available: readScope.threadId === 'parent' &&
          ['code-lineage', 'project-summary', 'expand-delegation'].includes(operation.localId),
      }),
      commandAvailability: () => ({ available: false }),
      async command() { throw new Error('resident evidence must never issue a command'); },
      async invoke(_identity: unknown, operation: Operation, input: unknown, options: InvokeOptions) {
        calls.push({ op: operation.localId, access: operation.access, input, scope: options.scope, deadlineMs: options.deadlineMs });
        const reply = replies.shift();
        if (!reply) throw new Error(`unscripted ${operation.localId}`);
        return reply;
      },
    };
    const container = document.getElementById('root');
    assert.ok(container);
    const view = createRoot(container);
    const provided = double<FeatureClient>(client as Partial<FeatureClient>);
    const render = (props: ComponentProps<typeof ResidentEvidence>) => act(() => view.render(createElement(
      FeatureClientProvider, { client: provided, children: createElement(ResidentEvidence, props) })));
    // Web Crypto can finish on a later turn, especially alongside the browser suites.
    const settle = async () => {
      const deadline = Date.now() + 5000;
      do {
        await act(() => new Promise(done => setTimeout(done, 5)));
        if (!container.querySelector('[aria-busy="true"]')) return;
      } while (Date.now() < deadline);
      assert.fail('A resident evidence read did not settle');
    };
    const text = () => container.textContent;
    const button = (name: string) => {
      const found = [...container.querySelectorAll('button')].find(item => item.textContent === name);
      assert.ok(found, name);
      return found;
    };
    const click = async (name: string) => { await act(() => button(name).click()); await settle(); };
    const open = async () => {
      const details = container.querySelector('details');
      assert.ok(details);
      await act(async () => { details.open = true; details.dispatchEvent(new dom.window.Event('toggle')); });
      await settle();
    };

    // The JavaScript fixture widens `link`, so each actor restates it.
    const root = { ...resident(JSON.stringify(['thread', 'parent']), [
      file('parent', 'mine', 'src/lib.rs'), file('parent', 'cp', 'src/lib.rs', 'checkpoint'), file('parent', 'other', 'src/main.rs'),
    ]), link: 'root' as const };
    await render({ scope, actor: root, stale: false });
    assert.equal(text(), 'Edit evidence');
    await open();
    assert.match(text(), /does not establish authorship/);
    assert.match(text(), /src\/lib\.rs · 1 observed edit/);
    assert.match(text(), /src\/main\.rs · 1 observed edit/);
    assert.match(text(), /1 checkpoint entry is not counted as edits/);
    assert.equal(calls.length, 0, 'opening lists observed files without any read');

    replies.push({ ok: true, value: lineage('parent', [['mine', ['sym-load']], ['someone-else', ['sym-run']]]) });
    const trace = [...container.querySelectorAll('li')].find(li => li.getAttribute('aria-label') === 'Edited file src/lib.rs')
      ?.querySelector('button');
    assert.ok(trace);
    await act(() => trace.click());
    await settle();
    assert.deepEqual(calls, [{ op: 'code-lineage', access: 'read', input: { filePath: 'src/lib.rs' }, scope, deadlineMs: 20000 }]);
    assert.match(text(), /lib::load · line 1/);
    assert.doesNotMatch(text(), /lib::run/, 'another item’s symbols earn no credit');
    assert.match(text(), /1 other recorded edit belongs to other work/);
    assert.match(text(), /Run run-1 · completed/);
    const expand = button('Expand run summary');
    assert.equal(expand.getAttribute('aria-expanded'), 'false');

    replies.push({ ok: true, value: history('parent') });
    await click('Expand run summary');
    assert.deepEqual(calls.at(-1), { op: 'project-summary', access: 'read', input: { threadId: 'parent', runId: 'run-1', source: 1, maxChars: 2000 },
      scope, deadlineMs: 20000 });
    assert.match(text(), /The user asked to keep load pure\./);
    assert.match(text(), /Please keep load pure\./);
    assert.match(text(), /shortened or omitted/);
    assert.match(text(), /describes the whole run, not this edit alone/);
    assert.equal(button('Hide run summary').getAttribute('aria-expanded'), 'true');

    // Stale squad evidence hides earlier results and blocks new reads.
    const before = calls.length;
    await render({ scope, actor: root, stale: true });
    await settle();
    assert.match(text(), /Squad evidence is stale/);
    assert.doesNotMatch(text(), /lib::load|keep load pure/);
    assert.ok([...container.querySelectorAll('button')].every(item => item.disabled));
    assert.equal(calls.length, before);

    // A different resident starts closed with nothing shown from the previous selection.
    const child = {
      ...resident(JSON.stringify(['thread', 'child']), [file('child', 'child-edit', 'src/lib.rs')]),
      parentId: JSON.stringify(['thread', 'parent']), link: 'linked' as const,
    };
    await render({ scope, actor: child, stale: false });
    assert.equal(text(), 'Edit evidence');
    await open();
    replies.push(
      { ok: true, value: lineage('parent', [['mine', ['sym-load']]]) },
      { ok: true, value: lineage('child', [['child-edit', ['sym-run']]]) },
    );
    await click('Trace symbols');
    assert.deepEqual(calls.slice(before).map(({ op, input, scope }) => [op, input, scope]), [
      ['code-lineage', { filePath: 'src/lib.rs' }, scope],
      ['expand-delegation', { threadId: 'child', read: 'lineage', input: { filePath: 'src/lib.rs' } }, scope],
    ]);
    assert.match(text(), /lib::run · line 5/);
    assert.doesNotMatch(text(), /lib::load/);
    assert.match(text(), /delegated thread/);

    // A reply for another thread is rejected whole and named, never credited.
    replies.push(
      { ok: true, value: lineage('parent', []) },
      { ok: true, value: lineage('intruder', [['child-edit', ['sym-load']]]) },
    );
    await click('Trace again');
    assert.match(text(), /did not match the requested file or thread/);
    assert.doesNotMatch(text(), /lib::load|lib::run/);
    assert.match(text(), /1 observed edit was not returned/);

    await act(() => view.unmount());
  });

test.skipIf(skip)('resident trace retires an outstanding read when its source roster changes',
  { timeout: 30000 }, async t => {
    const { act, createElement, createRoot, FeatureClientProvider, ResidentEvidence, dom } = await load();
    const container = document.getElementById('root');
    assert.ok(container);
    const view = createRoot(container);
    t.onTestFinished(() => act(() => view.unmount()));
    const calls: string[] = [];
    const parent = Promise.withResolvers<{ ok: false; code: 'unavailable' }>();
    let parentSignal: AbortSignal | undefined;
    const client = double<FeatureClient>({
      availability: () => ({ available: true }),
      async invoke(_identity: unknown, operation: Operation, _input: unknown, { signal }: { signal?: AbortSignal }) {
        calls.push(operation.localId);
        if (operation.localId === 'code-lineage') {
          parentSignal = signal;
          return parent.promise;
        }
        return { ok: true, value: lineage('child', []) };
      },
    } as Partial<FeatureClient>);
    const parentId = JSON.stringify(['thread', 'parent']);
    const child = { ...resident(JSON.stringify(['thread', 'child']), [file('child', 'child-edit', 'src/lib.rs')]),
      parentId, link: 'linked' as const };
    const render = (nextParent: string | null) => act(() => view.render(createElement(FeatureClientProvider, {
      client, children: createElement(ResidentEvidence, { scope, stale: false, actor: { ...child, parentId: nextParent } }),
    })));
    const clickTrace = () => act(() => {
      const trace = [...container.querySelectorAll('button')].find(button => button.textContent === 'Trace symbols');
      assert.ok(trace);
      assert.equal(trace.disabled, false);
      trace.click();
    });
    await render(parentId);
    const details = container.querySelector('details');
    assert.ok(details);
    await act(() => { details.open = true; details.dispatchEvent(new dom.window.Event('toggle')); });
    await clickTrace();
    assert.deepEqual(calls, ['code-lineage']);
    assert.ok(parentSignal);

    await render(null);
    assert.equal(parentSignal.aborted, true, 'the removed source loses the read even if transport is pending');
    await clickTrace();
    await act(async () => parent.resolve({ ok: false, code: 'unavailable' }));
    assert.deepEqual(calls, ['code-lineage', 'expand-delegation']);
    assert.doesNotMatch(container.textContent, /Read from this thread|Reading recorded edits/);
  });
