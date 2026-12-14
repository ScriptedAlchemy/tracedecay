import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { createReader } from '../engine.mjs';

const addon = resolve(process.env.TRACEDECAY_ENGINE_ADDON ??
  join(import.meta.dirname, '../../../bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node'));
const { CodeEngine } = createRequire(import.meta.url)(addon);
const definition = 'export function greet() { return 1; }\n';
const caller = 'import { greet } from "./defs";\nexport function caller() { return greet(); }\n';
const symbol = { name: 'greet', filePath: 'defs.ts' };
const names = value => value.nodes.map(node => node.name);
const digest = source => createHash('sha256').update(source).digest('hex');

async function fixture(t, sources) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-native-selector-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root], {
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  const write = (path, source) => writeFile(join(root, path), source);
  await Promise.all(Object.entries(sources).map(([path, source]) => write(path, source)));
  const reader = createReader({ projectId: 'selector-fixture', workspaceRoot: root }, addon);
  t.after(() => reader.close());
  return { root, write, run: projectCode => reader.query(null, { projectCode }) };
}

test('warm selectors return bounded native rows and rebuild after an equal-length caller edit', async t => {
  const files = { 'defs.ts': definition, 'use.ts': caller };
  for (let i = 2; i < 64; i++) {
    files['other' + i + '.ts'] = Array.from({ length: 8 }, (_, j) =>
      'export function unrelated' + i + '_' + j + '() { return ' + j + '; }\n').join('');
  }
  const calls = { operation: 'callers', symbol, limit: 2 };
  const outline = { operation: 'symbols', filePath: symbol.filePath };
  const { root, run, write } = await fixture(t, files);
  const sourcePath = join(root, 'use.ts');
  await utimes(sourcePath, 1_700_000_000, 1_700_000_000);
  const { mtime } = await stat(sourcePath);
  const { selectProjectCodeV1 } = CodeEngine.prototype;
  const transfers = [];
  const select = t.mock.method(CodeEngine.prototype, 'selectProjectCodeV1', async function (...args) {
    const value = await selectProjectCodeV1.apply(this, args);
    const { files, symbols, relations, unresolved } = value;
    transfers.push([files.length, symbols.length, relations.length, unresolved.length]);
    return value;
  });
  const index = t.mock.method(CodeEngine.prototype, 'index');
  const update = t.mock.method(CodeEngine.prototype, 'indexRetained');
  const census = t.mock.method(CodeEngine.prototype, 'facts');
  const cold = await run(calls);
  assert.equal(cold?.coverage?.state, 'partial', `Cold caller query result: ${JSON.stringify(cold)}`);
  assert.deepEqual(names(cold), ['greet', 'caller']);
  assert.equal(cold.coverage.filesIndexed, 64);
  assert.equal(cold.edges.length, 1);
  assert.equal(cold.edges[0].column, 'export function caller() { return '.length);
  assert.equal(cold.stats.nodes, 498);
  assert.deepEqual(cold.sourceDigests.map(row => row.digest), [digest(definition), digest(caller)]);
  assert.equal(cold.coverage.resultLimitReached, false);

  for (let repeat = 0; repeat < 5; repeat++) {
    assert.deepEqual(await run(calls), cold);
    const symbols = await run(outline);
    assert.deepEqual(names(symbols), ['greet']);
    assert.equal(symbols.index.generation, cold.index.generation);
    assert.deepEqual(symbols.stats, cold.stats);
  }
  assert.equal((await run({ operation: 'status' })).index.generation, cold.index.generation);
  assert.equal(index.mock.callCount(), 1);
  assert.equal(census.mock.callCount(), 0);
  assert.equal(select.mock.callCount(), 11);
  assert.deepEqual(transfers, [[2, 2, 1, 0],
    ...Array.from({ length: 5 }, () => [[2, 2, 1, 0], [1, 1, 0, 0]]).flat()]);

  const edit = caller.replace('greet();', '    42 ;');
  assert.equal(Buffer.byteLength(edit), Buffer.byteLength(caller));
  await write('use.ts', edit);
  await utimes(sourcePath, mtime, mtime);
  assert.equal((await stat(sourcePath)).mtimeMs, mtime.getTime());
  const stale = await run({ operation: 'freshness' });
  assert.equal(stale.index.state, 'stale');
  assert.deepEqual(stale.index.changedPaths, ['use.ts']);
  assert.equal(index.mock.callCount(), 1);
  const changed = await run(calls);
  assert.deepEqual(names(changed), ['greet']);
  assert.equal(changed.edges.length, 0);
  assert.equal(changed.index.generation, cold.index.generation + 1);
  assert.equal(index.mock.callCount(), 1);
  assert.equal(update.mock.callCount(), 1);
  const [changedFiles, retainedFiles] = update.mock.calls[0].arguments;
  assert.deepEqual(changedFiles.map(({ path, source }) => [path, source]), [['use.ts', edit]]);
  assert.equal(retainedFiles.length, 63);
  assert.ok(retainedFiles.every(row => !('source' in row)));
  assert.deepEqual(transfers.at(-1), [1, 1, 0, 0]);
  assert.equal(census.mock.callCount(), 0);
});

test('a saved edit to an unselected file invalidates a warm response before publication', async t => {
  const { root, run, write } = await fixture(t, {
    'defs.ts': definition, 'use.ts': caller, 'quiet.ts': 'export function idle() {}',
  });
  const quiet = join(root, 'quiet.ts');
  await utimes(quiet, 1_700_000_000, 1_700_000_000);
  const query = { operation: 'callers', symbol };
  const baseline = await run(query);
  const { selectProjectCodeV1 } = CodeEngine.prototype;
  t.mock.method(CodeEngine.prototype, 'selectProjectCodeV1', async function (...args) {
    const result = await selectProjectCodeV1.apply(this, args);
    await write('quiet.ts', 'export function live() {}');
    await utimes(quiet, 1_700_000_000, 1_700_000_000);
    return result;
  }, { times: 1 });
  assert.deepEqual(await run(query), { state: 'unavailable' });
  const next = await run(query);
  assert.deepEqual(next.edges, baseline.edges);
  assert.equal(next.index.generation, baseline.index.generation + 1);
});

test('cold and edited status reads transfer only the native census and still verify their sources', async t => {
  const { run, write } = await fixture(t, { 'defs.ts': definition, 'use.ts': caller });
  const { selectProjectCodeV1 } = CodeEngine.prototype;
  const transfers = [];
  let editDuringRead = false;
  t.mock.method(CodeEngine.prototype, 'selectProjectCodeV1', async function (...args) {
    const value = await selectProjectCodeV1.apply(this, args);
    transfers.push([args[0], value.files.length, value.symbols.length, value.relations.length, value.unresolved.length]);
    if (editDuringRead) {
      editDuringRead = false;
      await write('defs.ts', definition.replace('return 1', 'return 2'));
    }
    return value;
  });
  const facts = t.mock.method(CodeEngine.prototype, 'facts', () => {
    throw new Error('Status cannot transfer the full graph');
  });
  const query = { operation: 'status' };
  const initial = await run(query);
  assert.equal(initial.stats.nodes, 2);
  assert.equal(initial.stats.edges, 1);
  assert.equal(initial.stats.files, 2);
  assert.deepEqual(await run(query), initial);
  assert.deepEqual(transfers, [['status', 0, 0, 0, 0]]);
  await write('use.ts', caller.replace('greet();', '    42 ;'));
  const edited = await run(query);
  assert.equal(edited.index.generation, initial.index.generation + 1);
  assert.equal(edited.stats.edges, 0);
  assert.deepEqual(transfers.at(-1), ['status', 0, 0, 0, 0]);
  await write('use.ts', caller);
  editDuringRead = true;
  assert.deepEqual(await run(query), { state: 'unavailable' });
  const verified = await run(query);
  assert.equal(verified.stats.edges, 1);
  assert.equal(verified.index.generation, edited.index.generation + 2);
  assert.ok(transfers.every(([, ...sizes]) => sizes.every(size => size === 0)));
  assert.equal(facts.mock.callCount(), 0);
});

test('native callers preserve ambiguity, depth, repeated edges and result caps', async t => {
  const { run } = await fixture(t, {
    'defs.ts': definition,
    'Zoo.ts': '\nexport function greet() {}\n',
    'apple.ts': 'export function greet() {}\n',
    'use.ts': 'import { greet } from "./defs";\n' +
      'export function caller() { greet(); greet(); unknown(); }\n' +
      'export function upstream() { caller(); }\n',
  });
  const ambiguous = await run({ operation: 'callers', symbol: { name: 'greet' }, limit: 1 });
  assert.equal(ambiguous.selection.state, 'ambiguous');
  const expected = ['defs.ts', 'Zoo.ts', 'apple.ts'].sort((a, b) => a.localeCompare(b));
  assert.deepEqual(ambiguous.selection.candidates.map(node => node.path), expected.slice(0, 1));
  assert.deepEqual(ambiguous.nodes, []);
  assert.deepEqual(ambiguous.edges, []);
  assert.equal(ambiguous.coverage.resultLimitReached, true);
  const all = await run({ operation: 'symbols', name: 'greet' });
  assert.deepEqual(all.nodes.map(node => node.path), expected);
  assert.equal((await run({ operation: 'callers', symbol: { ...symbol, line: 2 } })).selection.state, 'not-found');

  const direct = await run({ operation: 'callers', symbol, depth: 1 });
  assert.deepEqual(names(direct), ['greet', 'caller']);
  assert.equal(direct.edges.length, 2);
  assert.deepEqual(direct.unresolvedReferences.map(row => row.name), ['unknown']);
  const transitive = await run({ operation: 'callers', symbol, depth: 2 });
  assert.deepEqual(names(transitive), ['greet', 'caller', 'upstream']);
  assert.equal(transitive.edges.length, 3);

  const limited = await run({ operation: 'callers', symbol, depth: 2, limit: 2 });
  assert.deepEqual(names(limited), ['greet', 'caller']);
  assert.deepEqual(limited.edges, direct.edges);
  assert.equal(limited.coverage.resultLimitReached, true);
});
