import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rs, test, type TestContext } from '@rstest/core';
import * as Schema from 'effect/Schema';
import { createReader } from '../../engine.ts';
import { ProjectCodeQueryResult } from '../../src/core/projectCode.ts';
import { WorkerResult } from '../../src/lineage/definition.ts';
import { nativeAddon } from '../engineResources.mjs';
import type { NativeEngine, ProjectCodeAnswer } from '../nativeFixture.ts';


type Row = { path: string };
type Engine = NativeEngine & { indexRetained(changed: Row[], retained: Row[], head?: string): Promise<unknown> };
const { CodeEngine }: { CodeEngine: { prototype: Engine } } = createRequire(import.meta.url)(nativeAddon);
const callers = { operation: 'callers', symbol: { name: 'greet', filePath: 'defs.ts' } };
const freshness = { operation: 'freshness' };
const use = (name: string) => 'import { greet } from "./defs";\nexport function ' + name + '() { return greet(); }\n';

async function fixture(t: TestContext, committed = false) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-retention-')));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir,
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  const root = join(dir, 'main');
  git('init', '-q', '--template=', root);
  async function checkout(name: string) {
    const path = join(dir, name);
    if (path !== root) git('-C', root, 'worktree', 'add', '-q', '--orphan', path);
    await writeFile(join(path, 'defs.ts'), 'export function greet() { return 1; }\n');
    await writeFile(join(path, 'use.ts'), use(name));
    return path;
  }
  await checkout('main');
  const linked = join(dir, 'linked');
  if (committed) {
    git('-C', root, 'add', 'defs.ts', 'use.ts');
    git('-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
    git('-C', root, 'worktree', 'add', '-q', '--detach', linked);
  } else await checkout('linked');
  const reader = createReader({ projectId: 'retention', workspaceRoot: root }, nativeAddon);
  t.onTestFinished(() => reader.close());
  const isCode = Schema.is(ProjectCodeQueryResult);
  const run = async (path: string | null, projectCode: object = callers): Promise<ProjectCodeAnswer> => {
    const reply = await reader.query(path, { projectCode });
    assert.ok(isCode(reply), JSON.stringify(reply));
    return reply;
  };
  return { dir, root, linked, checkout, reader, run };
}

test('returning through an alias reuses the physical checkout and its native selector', async t => {
  const { dir, root, linked, run } = await fixture(t);
  const alias = join(dir, 'alias');
  await symlink(root, alias, 'dir');
  const index = rs.spyOn(CodeEngine.prototype, 'index');
  const update = rs.spyOn(CodeEngine.prototype, 'indexRetained');
  const select = rs.spyOn(CodeEngine.prototype, 'selectProjectCodeV1');
  const facts = rs.spyOn(CodeEngine.prototype, 'facts');
  const main = await run(null);
  const other = await run(linked);
  assert.deepEqual(main.nodes.map(row => row.name), ['greet', 'main']);
  assert.deepEqual(other.nodes.map(row => row.name), ['greet', 'linked']);
  assert.notEqual(main.index.generation, other.index.generation);
  assert.deepEqual(await run(alias), { ...main, checkoutPath: alias });
  assert.deepEqual((await run(linked, { operation: 'status' })).index, other.index);
  assert.equal(index.mock.calls.length, 2);
  assert.equal(update.mock.calls.length, 0);
  assert.equal(facts.mock.calls.length, 0);
  const [a, b] = index.mock.contexts;
  assert.notEqual(a, b);
  assert.equal(select.mock.calls.length, 3);
  assert.equal(select.mock.contexts[2], a);
});

test('an edit while away is stale until only that checkout is incrementally refreshed', async t => {
  const { root, linked, run } = await fixture(t);
  const path = join(root, 'use.ts');
  await utimes(path, 1700000000, 1700000000);
  const index = rs.spyOn(CodeEngine.prototype, 'index');
  const update = rs.spyOn(CodeEngine.prototype, 'indexRetained');
  const main = await run(null);
  const other = await run(linked);
  await writeFile(path, use('main').replace('greet();', '    42 ;'));
  await utimes(path, 1700000000, 1700000000);
  const stale = await run(null, freshness);
  assert.equal(stale.index.state, 'stale');
  assert.equal(stale.index.generation, main.index.generation);
  assert.deepEqual(stale.index.changedPaths, ['use.ts']);
  assert.equal(update.mock.calls.length, 0);
  const next = await run(null);
  assert.equal(next.index.generation, other.index.generation + 1);
  assert.deepEqual(next.edges, []);
  assert.deepEqual(await run(linked), other);
  assert.equal(index.mock.calls.length, 2);
  assert.equal(update.mock.calls.length, 1);
  assert.equal(update.mock.contexts[0], index.mock.contexts[0]);
  const [changed, retained] = update.mock.calls[0]!;
  assert.deepEqual(changed.map(row => row.path), ['use.ts']);
  assert.deepEqual(retained.map(row => row.path), ['defs.ts']);
});

test('external tracked and untracked edits change graph, search and tests only in the edited checkout', async t => {
  const { root, linked, reader, run } = await fixture(t, true);
  const untracked = 'import { main } from "./use";\nexport function reaches() { return main(); }\n';
  const testPath = 'reach.test.ts';
  await Promise.all([root, linked].map(path => writeFile(join(path, testPath), untracked)));
  const tests = { operation: 'tests', symbol: callers.symbol };
  const affected = { operation: 'affected', filePath: 'defs.ts' };
  const search = { operation: 'search', text: 'reaches' };
  const names = (result: ProjectCodeAnswer) => result.nodes.map(row => row.name);
  const digest = (source: string) => createHash('sha256').update(source).digest('hex');
  const before = await run(null, tests);
  const other = await run(linked, tests);
  assert.deepEqual(names(before).sort(), ['greet', 'main', 'reaches']);
  assert.deepEqual(names(other), names(before));
  assert.match(before.index.headCommit ?? '', /^[a-f0-9]{40}$/);
  assert.equal(other.index.headCommit, before.index.headCommit);
  assert.equal(before.checkoutPath, root);
  assert.equal(other.checkoutPath, linked);
  assert.deepEqual(other.sourceDigests, before.sourceDigests);

  const editedTracked = use('main').replace('greet();', '    42 ;');
  const editedUntracked = untracked.replace('reaches', 'changed');
  const { selectProjectCodeV1: select } = CodeEngine.prototype;
  rs.spyOn(CodeEngine.prototype, 'selectProjectCodeV1').mockImplementationOnce(async function (this: Engine, ...args) {
    const answer = await select.apply(this, args);
    await Promise.all([
      writeFile(join(root, 'use.ts'), editedTracked),
      writeFile(join(root, testPath), editedUntracked),
    ]);
    return answer;
  });
  assert.deepEqual(await reader.query(null, { projectCode: tests }), { state: 'unavailable', cause: 'stale', retryable: true });
  const stale = await run(null, freshness);
  assert.equal(stale.index.state, 'stale');
  assert.equal(stale.index.headCommit, before.index.headCommit);
  assert.equal(stale.index.generation, before.index.generation);
  assert.deepEqual(stale.index.changedPaths, [testPath, 'use.ts']);
  const refreshed = await run(null, affected);
  assert.equal(refreshed.index.headCommit, before.index.headCommit);
  assert.equal(refreshed.index.generation, other.index.generation + 1);
  assert.deepEqual(refreshed.symbolGroups?.map(({ callers, tests }) => [callers, tests]), [[[], []]]);
  assert.deepEqual(refreshed.sourceDigests.find(row => row.path === 'use.ts'),
    { path: 'use.ts', verified: true, digest: digest(editedTracked) });
  assert.deepEqual(names(await run(null, search)), []);
  const changed = await run(null, { ...search, text: 'changed' });
  assert.deepEqual(names(changed), ['changed']);
  assert.deepEqual(changed.sourceDigests, [{ path: testPath, verified: true, digest: digest(editedUntracked) }]);
  assert.deepEqual(await run(linked, tests), other);
  assert.deepEqual(names(await run(linked, search)), ['reaches']);
});

test('a third checkout closes the least recently used engine before it starts indexing', async t => {
  const { linked, checkout, run, reader } = await fixture(t);
  const third = await checkout('third');
  const events: [method: string, engine: Engine][] = [];
  for (const method of ['index', 'close'] as const) {
    const original = CodeEngine.prototype[method];
    rs.spyOn(CodeEngine.prototype, method).mockImplementation(function (this: Engine, ...args: unknown[]) {
      events.push([method, this]);
      return Reflect.apply(original, this, args);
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
  assert.equal(events[2]?.[1], events[1]?.[1]);
  assert.deepEqual((await run(null, freshness)).index, main.index);
  assert.equal((await run(linked, freshness)).index.state, 'unindexed');
  const rebuilt = await run(linked);
  assert.equal(rebuilt.index.generation, added.index.generation + 1);
  assert.deepEqual(rebuilt.nodes, other.nodes);
  await reader.close();
  await reader.close();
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
  const index = rs.spyOn(CodeEngine.prototype, 'index');
  const close = rs.spyOn(CodeEngine.prototype, 'close');
  const proof = Schema.decodeUnknownSync(WorkerResult)(
    await reader.query(third, { codeLineage: { filePath: 'use.ts', postimages: [] } }));
  assert.equal(proof.state, 'verified');
  assert.deepEqual(proof.symbols.map(row => row.name), ['third']);
  assert.equal((await run(third, freshness)).index.state, 'unindexed');
  assert.deepEqual(await run(null), main);
  assert.deepEqual(await run(linked), other);
  assert.equal(index.mock.calls.length, 1);
  assert.equal(close.mock.calls.length, 1);
  assert.equal(close.mock.contexts[0], index.mock.contexts[0]);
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
  const index = rs.spyOn(CodeEngine.prototype, 'index');
  const cancel = rs.spyOn(CodeEngine.prototype, 'cancel');
  const close = rs.spyOn(CodeEngine.prototype, 'close');
  await run(null);
  await run(linked);
  const select = CodeEngine.prototype.selectProjectCodeV1;
  rs.spyOn(CodeEngine.prototype, 'selectProjectCodeV1').mockImplementation(function (this: Engine, ...args) {
    const pending = select.apply(this, args);
    reader.close();
    return pending;
  });
  await assert.rejects(run(null), { name: 'AbortError' });
  reader.close();
  await assert.rejects(run(linked), { name: 'AbortError' });
  assert.equal(index.mock.calls.length, 2);
  for (const method of [cancel, close]) {
    assert.equal(method.mock.calls.length, 2);
    for (const engine of index.mock.contexts) assert.ok(method.mock.contexts.includes(engine));
  }
});
