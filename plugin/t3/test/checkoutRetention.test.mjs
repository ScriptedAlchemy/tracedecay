import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { createReader } from '../engine.mjs';

const addon = resolve(process.env.TRACEDECAY_ENGINE_ADDON ??
  join(import.meta.dirname, '../../../bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node'));
const { CodeEngine } = createRequire(import.meta.url)(addon);
const callers = { operation: 'callers', symbol: { name: 'greet', filePath: 'defs.ts' } };
const freshness = { operation: 'freshness' };
const use = name => 'import { greet } from "./defs";\nexport function ' + name + '() { return greet(); }\n';

async function fixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-retention-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir,
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  const root = join(dir, 'main');
  git('init', '-q', '--template=', root);
  async function checkout(name) {
    const path = join(dir, name);
    if (path !== root) git('-C', root, 'worktree', 'add', '-q', '--orphan', path);
    await writeFile(join(path, 'defs.ts'), 'export function greet() { return 1; }\n');
    await writeFile(join(path, 'use.ts'), use(name));
    return path;
  }
  await checkout('main');
  const linked = await checkout('linked');
  const reader = createReader({ projectId: 'retention', workspaceRoot: root }, addon);
  t.after(() => reader.close());
  const run = (path, projectCode = callers) => reader.query(path, { projectCode });
  return { dir, root, linked, checkout, reader, run };
}

test('returning through an alias reuses the physical checkout and its native selector', async t => {
  const { dir, root, linked, run } = await fixture(t);
  const alias = join(dir, 'alias');
  await symlink(root, alias, 'dir');
  const index = t.mock.method(CodeEngine.prototype, 'index');
  const update = t.mock.method(CodeEngine.prototype, 'indexRetained');
  const select = t.mock.method(CodeEngine.prototype, 'selectProjectCodeV1');
  const facts = t.mock.method(CodeEngine.prototype, 'facts');
  const main = await run(null);
  const other = await run(linked);
  assert.deepEqual(main.nodes.map(row => row.name), ['greet', 'main']);
  assert.deepEqual(other.nodes.map(row => row.name), ['greet', 'linked']);
  assert.notEqual(main.index.generation, other.index.generation);
  assert.deepEqual(await run(alias), { ...main, checkoutPath: alias });
  assert.deepEqual((await run(linked, { operation: 'status' })).index, other.index);
  assert.equal(index.mock.callCount(), 2);
  assert.equal(update.mock.callCount(), 0);
  assert.equal(facts.mock.callCount(), 0);
  const [a, b] = index.mock.calls.map(call => call.this);
  assert.notEqual(a, b);
  assert.equal(select.mock.callCount(), 3);
  assert.equal(select.mock.calls[2].this, a);
});

test('an edit while away is stale until only that checkout is incrementally refreshed', async t => {
  const { root, linked, run } = await fixture(t);
  const path = join(root, 'use.ts');
  await utimes(path, 1700000000, 1700000000);
  const index = t.mock.method(CodeEngine.prototype, 'index');
  const update = t.mock.method(CodeEngine.prototype, 'indexRetained');
  const main = await run(null);
  const other = await run(linked);
  await writeFile(path, use('main').replace('greet();', '    42 ;'));
  await utimes(path, 1700000000, 1700000000);
  const stale = await run(null, freshness);
  assert.equal(stale.index.state, 'stale');
  assert.equal(stale.index.generation, main.index.generation);
  assert.deepEqual(stale.index.changedPaths, ['use.ts']);
  assert.equal(update.mock.callCount(), 0);
  const next = await run(null);
  assert.equal(next.index.generation, other.index.generation + 1);
  assert.deepEqual(next.edges, []);
  assert.deepEqual(await run(linked), other);
  assert.equal(index.mock.callCount(), 2);
  assert.equal(update.mock.callCount(), 1);
  assert.equal(update.mock.calls[0].this, index.mock.calls[0].this);
  const [changed, retained] = update.mock.calls[0].arguments;
  assert.deepEqual(changed.map(row => row.path), ['use.ts']);
  assert.deepEqual(retained.map(row => row.path), ['defs.ts']);
});

test('a third checkout closes the least recently used engine before it starts indexing', async t => {
  const { linked, checkout, run, reader } = await fixture(t);
  const third = await checkout('third');
  const events = [];
  for (const method of ['index', 'close']) {
    const original = CodeEngine.prototype[method];
    t.mock.method(CodeEngine.prototype, method, function (...args) {
      events.push([method, this]);
      return original.apply(this, args);
    });
  }
  const main = await run(null);
  const other = await run(linked);
  assert.deepEqual(await run(null), main);
  assert.equal((await run(third, freshness)).index.state, 'unindexed');
  assert.deepEqual(await reader.query(third, { path: 'absent.ts' }), { state: 'missing' });
  assert.deepEqual(events.map(([method]) => method), ['index', 'index']);
  const added = await run(third);
  assert.deepEqual(events.map(([method]) => method), ['index', 'index', 'close', 'index']);
  assert.equal(events[2][1], events[1][1]);
  assert.deepEqual((await run(null, freshness)).index, main.index);
  assert.equal((await run(linked, freshness)).index.state, 'unindexed');
  const rebuilt = await run(linked);
  assert.equal(rebuilt.index.generation, added.index.generation + 1);
  assert.deepEqual(rebuilt.nodes, other.nodes);
  reader.close();
  reader.close();
  const indexed = events.filter(([method]) => method === 'index').map(([, engine]) => engine);
  const closed = events.filter(([method]) => method === 'close').map(([, engine]) => engine);
  assert.equal(indexed.length, 4);
  assert.equal(new Set(indexed).size, 4);
  assert.equal(closed.length, 4);
  for (const engine of indexed) assert.ok(closed.includes(engine));
});

test('a temporary lineage proof on a third checkout leaves both navigation generations intact', async t => {
  const { linked, checkout, reader, run } = await fixture(t);
  const third = await checkout('third');
  const main = await run(null);
  const other = await run(linked);
  const index = t.mock.method(CodeEngine.prototype, 'index');
  const close = t.mock.method(CodeEngine.prototype, 'close');
  const proof = await reader.query(third, { codeLineage: { filePath: 'use.ts', postimages: [] } });
  assert.equal(proof.state, 'verified');
  assert.deepEqual(proof.symbols.map(row => row.name), ['third']);
  assert.equal((await run(third, freshness)).index.state, 'unindexed');
  assert.deepEqual(await run(null), main);
  assert.deepEqual(await run(linked), other);
  assert.equal(index.mock.callCount(), 1);
  assert.equal(close.mock.callCount(), 1);
  assert.equal(close.mock.calls[0].this, index.mock.calls[0].this);
});

test('a replacement at the same canonical path cannot inherit a linked checkout generation', async t => {
  const { dir, linked, checkout, run } = await fixture(t);
  const replacement = await checkout('replacement');
  const main = await run(null);
  const old = await run(linked);
  await rename(linked, join(dir, 'parked'));
  await rename(replacement, linked);
  assert.equal((await run(linked, freshness)).index.state, 'unindexed');
  const next = await run(linked);
  assert.deepEqual(next.nodes.map(row => row.name), ['greet', 'replacement']);
  assert.ok(next.index.generation > old.index.generation);
  assert.deepEqual(await run(null), main);
});

test('closing during a native read cancels and releases both engines exactly once', async t => {
  const { linked, reader, run } = await fixture(t);
  const index = t.mock.method(CodeEngine.prototype, 'index');
  const cancel = t.mock.method(CodeEngine.prototype, 'cancel');
  const close = t.mock.method(CodeEngine.prototype, 'close');
  await run(null);
  await run(linked);
  const select = CodeEngine.prototype.selectProjectCodeV1;
  t.mock.method(CodeEngine.prototype, 'selectProjectCodeV1', function (...args) {
    const pending = select.apply(this, args);
    reader.close();
    return pending;
  });
  await assert.rejects(run(null), { name: 'AbortError' });
  reader.close();
  await assert.rejects(run(linked), { name: 'AbortError' });
  assert.equal(index.mock.callCount(), 2);
  for (const method of [cancel, close]) {
    assert.equal(method.mock.callCount(), 2);
    for (const call of index.mock.calls) assert.ok(method.mock.calls.some(row => row.this === call.this));
  }
});
