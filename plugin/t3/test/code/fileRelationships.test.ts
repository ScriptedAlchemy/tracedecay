import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import * as Schema from 'effect/Schema';
import { createWorker } from '../../engine.mjs';
import { readCode } from '../../src/codeQueryDefinition.ts';
import { openPanel } from '../openPanel.mjs';
import { nativeAddon } from '../engineResources.mjs';

const decodeQuery = Schema.decodeUnknownSync(readCode.input);
const decodeResult = Schema.decodeUnknownSync(readCode.output, { onExcessProperty: 'error' });
const scope = { environmentId: 'env', projectId: 'project', threadId: 'thread' };
const text = 'export function load() {}\nexport function run() { load(); }\n';
const data = { path: 'lib.ts', text, initialLine: null, workspaceRevision: null };
const symbol = { name: 'load', filePath: data.path, line: 1 };
type Query = typeof readCode.input.Type;
type Result = typeof readCode.output.Type;
type Client = {
  invoke: (identity: unknown, operation: { localId: string }, query: Query,
    options: { scope: typeof scope; signal: AbortSignal }) => Promise<unknown>;
};
declare const window: Window & {
  mount: (client: Client, props: { scope: Omit<typeof scope, 'threadId'> & { threadId: string | null }; data: typeof data },
    kind: 'view.contribution') => Promise<void>;
  calls: { query: Query; scope: typeof scope; operation: string }[];
  mode?: 'denied' | 'changed' | 'wait' | 'fresh';
  pending?: AbortSignal;
  finish: () => void;
  show: (threadId: string | null, change?: Partial<typeof data>) => Promise<void>;
  nativeQuery: (input: Query) => Promise<Result>;
};

const queries = [
  { operation: 'symbols', filePath: data.path },
  { operation: 'callers', symbol },
  { operation: 'tests', symbol },
] as const satisfies readonly Query[];

test('the shared browser operation rejects scope overrides and traversing paths', () => {
  for (const query of queries) assert.deepEqual(decodeQuery(query), query);
  for (const input of [
    { operation: 'symbols', filePath: '/absolute/lib.ts' },
    { operation: 'symbols', filePath: '../lib.ts' },
    { operation: 'symbols', filePath: 'lib.ts', projectId: 'other' },
    { operation: 'callers', symbol: { ...symbol, worktreePath: '/other' } },
    { operation: 'tests', symbol, depth: 9 },
  ]) assert.throws(() => decodeQuery(input), Schema.isSchemaError);
});

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-relationships-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', '--template=', root], {
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  await writeFile(join(root, 'lib.ts'), text);
  await writeFile(join(root, 'lib.test.ts'), "import { run } from './lib';\nit('works', () => { run(); });\n");
  const reader = createWorker({ projectId: scope.projectId, workspaceRoot: root }, createRequire(import.meta.url)(nativeAddon));
  t.onTestFinished(() => reader.close());
  return { root, query: async (input: Query) => decodeResult(await reader.query({ input: { projectCode: input } })) };
}

test.skipIf(!process.env.T3_ROOT)('the emitted file action distinguishes native direct callers from transitive tests and discards stale reads', async t => {
  const { query } = await fixture(t);
  const results: Partial<Record<Query['operation'], Result>> = {};
  for (const input of queries) {
    results[input.operation] = await query(input);
  }
  const freshness = { operation: 'freshness' } as const;
  results.freshness = await query(freshness);
  assert.equal(results.tests?.symbolGroups?.[0]?.tests.length, 1);
    const page = await openPanel(t);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.evaluate(async ({ results, scope, data }) => {
      window.calls = [];
      const client: Client = {
        async invoke(_identity, operation, query, { scope, signal }) {
          window.calls.push({ query, scope, operation: operation.localId });
          if (window.mode === 'denied') return { ok: false, code: 'forbidden' };
          const result = results[query.operation];
          if (!result) throw new Error('Unexpected query: ' + query.operation);
          const value = structuredClone(result);
          if (window.mode === 'changed' && query.operation === 'tests') {
            return { ok: true, value: { ...value, index: { ...value.index, generation: value.index.generation + 1 } } };
          }
          if (window.mode === 'wait') {
            window.pending = signal;
            await new Promise<void>(resolve => { window.finish = resolve; });
          }
          return { ok: true, value };
        },
      };
      window.show = (threadId, change = {}) => window.mount(client, {
        scope: { ...scope, threadId }, data: { ...data, ...change },
      }, 'view.contribution');
      await window.show(scope.threadId);
    }, { results, scope, data });
    const toggle = page.getByText('Callers and tests', { exact: true });
    const select = page.getByRole('combobox', { name: 'Symbol' });
    await toggle.waitFor();
    assert.deepEqual(await page.evaluate(() => window.calls), []);
    const selectLoad = () => select.selectOption({ label: 'load · lib.ts:1' });
    await toggle.click();
    await selectLoad();
    await page.getByText('Tests that may reach this symbol').waitFor();
    const groups = page.locator('section');
    assert.deepEqual(await groups.nth(0).locator('li').allTextContents(), ['run lib.ts:2']);
    assert.deepEqual(await groups.nth(1).locator('li').allTextContents(), ['works lib.test.ts:2']);
    assert.deepEqual(await page.evaluate(() => window.calls),
      [...queries, freshness].map(query => ({ query, scope, operation: 'code-query' })));
    await page.evaluate(() => { window.mode = 'changed'; return window.show('second'); });
    await page.waitForSelector('details:not([open])');
    await toggle.click();
    await selectLoad();
    await page.getByText(/Relationships are hidden/).waitFor();
    assert.equal(await groups.count(), 0);
    await toggle.click();
    await page.evaluate(() => { window.mode = 'denied'; });
    await toggle.click();
    await page.getByText(/T3 declined/).waitFor();
    assert.equal(await page.getByRole('status').count(), 1);
    await toggle.click();
    await page.evaluate(() => { window.mode = 'wait'; });
    await toggle.click();
    await page.waitForFunction(() => window.pending);
    await toggle.click();
    await page.waitForFunction(() => window.pending?.aborted);
    await page.evaluate(() => { window.finish(); window.mode = 'fresh'; return window.show('second', { text: 'edited' }); });
    await toggle.click();
    await page.getByText(/Relationships are hidden/).waitFor();
    assert.equal(await select.count(), 0);
    await page.evaluate(() => window.show('second'));
    await page.waitForSelector('details:not([open])');
    await page.evaluate(() => window.show('second', { path: '../outside' }));
    await toggle.waitFor({ state: 'detached' });
    await page.evaluate(() => window.show(null));
    assert.equal(await toggle.count(), 0);
    assert.deepEqual(errors, []);
  }, 60000);

test.skipIf(!process.env.T3_ROOT)('an edit outside the preview invalidates native callers and reaching tests with the same client and saved text', async t => {
    const { root, query } = await fixture(t);
    const edit = async (caller: string, testName: string) => {
      await writeFile(join(root, 'consumer.ts'),
        `import { load } from './lib';\nexport function ${caller}() { load(); }\n`);
      await writeFile(join(root, 'lib.test.ts'),
        `import { ${caller} } from './consumer';\nit('${testName}', () => { ${caller}(); });\n`);
    };
    await edit('beforeEdit', 'old reach');
    // The outline's nearby context fills before consumer.ts. A focused name
    // query brings that caller into the sample, even before an edit lands.
    await Promise.all(Array.from({ length: 64 }, (_, index) =>
      writeFile(join(root, 'a' + index + '.ts'), 'export const idle' + index + ' = 1;\n')));
    const outline = await query(queries[0]);
    const focused = await query(queries[1]);
    assert.ok(focused.index.generation > outline.index.generation);
    assert.equal(focused.index.headCommit, outline.index.headCommit);
    const declaration = outline.nodes.find(node => node.name === symbol.name && node.startLine === symbol.line);
    assert.ok(declaration);
    assert.equal(focused.selection.candidates[0]?.id, declaration.id);
    const page = await openPanel(t);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    let pending = Promise.resolve();
    await page.exposeFunction('nativeQuery', (input: Query) => {
      const result = pending.then(() => query(input));
      pending = result.then(() => {}, () => {});
      return result;
    });
    await page.evaluate(async ({ scope, data }) => {
      const client: Client = {
        async invoke(_identity, _operation, query) {
          return { ok: true, value: await window.nativeQuery(query) };
        },
      };
      await window.mount(client, { scope, data }, 'view.contribution');
    }, { scope, data });
    const details = page.locator('details');
    await page.getByText('Callers and tests', { exact: true }).click();
    const selectLoad = () => page.getByRole('combobox', { name: 'Symbol' }).selectOption({ label: 'load · lib.ts:1' });
    await selectLoad();
    const entry = (name: string) => page.locator('section li').filter({ hasText: name });
    await entry('beforeEdit consumer.ts:2').waitFor();
    await entry('old reach lib.test.ts:2').waitFor();
    await details.evaluate(element => { element.dataset.identity = 'kept'; });

    await edit('afterEdit', 'new reach');
    assert.equal((await query({ operation: 'freshness' })).index.state, 'stale');
    await page.getByText(/Relationships are hidden/).waitFor();
    assert.equal(await page.locator('section li').count(), 0);
    assert.equal(await details.evaluate(element => (element as HTMLDetailsElement).open && element.dataset.identity === 'kept'), true);

    await page.getByRole('button', { name: 'Refresh relationships' }).click();
    await selectLoad();
    await entry('afterEdit consumer.ts:2').waitFor();
    await entry('new reach lib.test.ts:2').waitFor();

    const previous = await query({ operation: 'freshness' });
    await edit('afterReindex', 'newer reach');
    const rebuilt = await query({ operation: 'status' });
    assert.equal(rebuilt.index.state, 'partial');
    assert.ok(rebuilt.index.generation > previous.index.generation);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.getByText(/Relationships are hidden/).waitFor();
    assert.equal(await page.locator('section li').count(), 0);
    assert.equal(await details.evaluate(element => (element as HTMLDetailsElement).open && element.dataset.identity === 'kept'), true);
    assert.deepEqual(errors, []);
  }, 60000);
