import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import * as Schema from 'effect/Schema';
import { createReader } from '../engine.mjs';
import { readCode } from '../src/codeQueryDefinition.ts';
import { openPanel } from './openPanel.mjs';

const addon = resolve(import.meta.dirname, '../../../bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node');
const decodeQuery = Schema.decodeUnknownSync(readCode.input);
const decodeResult = Schema.decodeUnknownSync(readCode.output, { onExcessProperty: 'error' });
const scope = { environmentId: 'env', projectId: 'project', threadId: 'thread' };
const text = 'export function load() {}\nexport function run() { load(); }\n';
const data = { path: 'lib.ts', text, initialLine: null };
const symbol = { name: 'load', filePath: data.path, line: 1 };
const queries = [
  { operation: 'symbols', filePath: data.path },
  { operation: 'callers', symbol },
  { operation: 'tests', symbol },
];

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

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-relationships-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', '--template=', root], {
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  await writeFile(join(root, 'lib.ts'), text);
  await writeFile(join(root, 'lib.test.ts'), "import { run } from './lib';\nit('works', () => { run(); });\n");
  const reader = createReader({ projectId: scope.projectId, workspaceRoot: root }, addon);
  t.after(() => reader.close());
  const results = {};
  for (const query of queries) {
    results[query.operation] = decodeResult(await reader.query(null, { projectCode: query }));
  }
  assert.equal(results.tests.symbolGroups[0].tests.length, 1);
  return results;
}

test('the emitted file action distinguishes native direct callers from transitive tests and discards stale reads',
  { skip: !process.env.T3_ROOT, timeout: 60000 }, async t => {
    const results = await fixture(t);
    const page = await openPanel(t);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.evaluate(async ({ results, scope, data }) => {
      window.calls = [];
      const client = {
        async invoke(_identity, operation, query, { scope, signal }) {
          window.calls.push({ query, scope, operation: operation.localId });
          if (window.mode === 'denied') return { ok: false, code: 'forbidden' };
          const value = structuredClone(results[query.operation]);
          if (window.mode === 'changed' && query.operation === 'tests') value.index.generation++;
          if (window.mode === 'wait') {
            window.pending = signal;
            await new Promise(resolve => { window.finish = resolve; });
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
      queries.map(query => ({ query, scope, operation: 'code-query' })));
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
    await page.waitForFunction(() => window.pending.aborted);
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
  });
