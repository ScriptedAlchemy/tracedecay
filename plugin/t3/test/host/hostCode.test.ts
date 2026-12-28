import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from '@rstest/core';
import { AuthOrchestrationReadScope } from '@t3tools/contracts';
import * as Effect from 'effect/Effect';
import { hostCode, symbol } from '../hostCodeFixture.mjs';

type Node = { id: string; name: string };
type Source = { path: string; digest: string };
type Failure = { code: string; pluginError?: { reason?: string } };
const failure = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.map(Effect.flip(effect), error => error as Failure);
type Answer = { nodes: Node[]; symbolGroups: Record<'callers' | 'tests', string[]>[]; coverage: { state: string } };
const names = (result: Pick<Answer, 'nodes'>) => result.nodes.map((node: Node) => node.name);
const groupNames = (result: Answer, key: 'callers' | 'tests') => result.symbolGroups[0]?.[key].map((id: string) =>
  result.nodes.find((node: Node) => node.id === id)?.name);
const unavailable = (result: Answer) => result.coverage.state === 'unavailable';
const hostTest = { timeout: 120000 };

test.skipIf(!process.env.T3_ROOT)('thread code queries use the selected TraceDecay worker',
  hostTest, async t => {
    const { host, workspaceRoot, head, query, workerRunning } = await hostCode(t);
    const result = await host.run(Effect.gen(function* () {
      const status = yield* query({ operation: 'status' });
      const symbols = yield* query({ operation: 'symbols', filePath: symbol.filePath });
      const callers = yield* query({ operation: 'callers', symbol });
      const affected = yield* query({ operation: 'affected', filePath: symbol.filePath,
        lineRanges: [{ start: 1, end: 3 }] });
      const freshness = yield* query({ operation: 'freshness' });
      return { worker: yield* workerRunning, status, symbols, callers, affected, freshness };
    }));
    assert.equal(result.worker.workerId, 'project');
    for (const value of [result.status, result.symbols, result.callers, result.affected, result.freshness]) {
      assert.equal(unavailable(value), false, value.operation + ' must come from the worker');
      assert.equal(value.checkoutPath, workspaceRoot);
    }
    assert.equal(result.status.index.indexedCommit, head);
    assert.equal(result.status.index.headCommit, head);
    assert.equal(result.status.coverage.state, 'partial');
    assert.deepEqual(result.status.coverage.indexedLanguages, ['typescript']);
    assert.deepEqual(names(result.symbols), ['greet', 'separate']);
    assert.equal(result.callers.selection.state, 'matched');
    assert.deepEqual(names(result.callers), ['greet', 'caller']);
    assert.equal(result.callers.edges[0].kind, 'calls');
    assert.equal(result.callers.edges[0].evidenceGrade, 'static-candidate');
    assert.equal(result.affected.symbolGroups.length, 1);
    assert.deepEqual(groupNames(result.affected, 'callers'), ['caller']);
    assert.deepEqual(groupNames(result.affected, 'tests'), ['reaches']);
    assert.equal(result.freshness.index.state, 'partial');
    assert.deepEqual(result.freshness.index.changedPaths, []);
  });

test.skipIf(!process.env.T3_ROOT)('a saved edit changes the source digest and the next read indexes a new generation',
  hostTest, async t => {
    const { host, head, edit, query } = await hostCode(t);
    assert.ok(edit, 'Expected a writable fixture checkout');
    const read = query({ operation: 'callers', symbol });
    const result = await host.run(Effect.gen(function* () {
      const before = yield* read;
      const fresh = yield* query({ operation: 'freshness' });
      yield* Effect.promise(() => edit('goodbye'));
      const stale = yield* query({ operation: 'freshness' });
      const after = yield* read;
      return { before, fresh, stale, after };
    }));
    const digest = (value: { sourceDigests: Source[] }) => value.sourceDigests.find((row: Source) => row.path === symbol.filePath)!.digest;
    assert.equal(result.fresh.index.state, 'partial');
    assert.deepEqual(result.fresh.index.changedPaths, []);
    assert.equal(result.fresh.index.headCommit, head);
    // Freshness observes without indexing: the retained generation still answers, now stale.
    assert.equal(result.stale.index.state, 'stale');
    assert.deepEqual(result.stale.index.changedPaths, [symbol.filePath]);
    assert.equal(result.stale.index.headCommit, head, 'the edit is saved but not committed');
    assert.notEqual(digest(result.after), digest(result.before));
    assert.equal(result.after.index.generation, result.before.index.generation + 1);
    assert.deepEqual(names(result.after), ['greet', 'caller']);
    assert.equal(result.after.coverage.state, 'partial');
  });

test.skipIf(!process.env.T3_ROOT)('a thread bound to a linked worktree reads that checkout, never the main generation',
  hostTest, async t => {
    const { host, workspaceRoot, scratch, git, scope, query, createThread } = await hostCode(t);
    const linked = join(scratch, 'linked');
    git(workspaceRoot, 'worktree', 'add', '--quiet', '-b', 'linked', linked);
    // The linked checkout carries the same path with different bytes, so a read that borrowed the
    // main generation would return the main checkout's declarations.
    await writeFile(join(linked, symbol.filePath),
      'export function greet() {\n  return "linked";\n}\nexport function linkedOnly() {}\n');
    const other = { ...scope, threadId: 'linked-thread' };
    await host.run(createThread(other, { worktreePath: linked, branch: 'linked' }), host.infrastructure);
    const result = await host.run(Effect.gen(function* () {
      const outline = (scope: { environmentId: string; projectId: string; threadId: string }) => query({ operation: 'symbols', filePath: symbol.filePath }, { scope });
      const main = yield* outline(scope);
      const worktree = yield* outline(other);
      const mainAgain = yield* outline(scope);
      return { main, worktree, mainAgain };
    }));
    const digest = (value: { sourceDigests: Source[] }) => value.sourceDigests.find((row: Source) => row.path === symbol.filePath)!.digest;
    assert.equal(result.main.checkoutPath, workspaceRoot);
    assert.deepEqual(names(result.main), ['greet', 'separate']);
    assert.equal(result.worktree.checkoutPath, linked);
    assert.deepEqual(names(result.worktree), ['greet', 'linkedOnly']);
    assert.notEqual(digest(result.worktree), digest(result.main));
    // Switching back never borrows the linked checkout's declarations or digest.
    assert.equal(result.mainAgain.checkoutPath, workspaceRoot);
    assert.deepEqual(names(result.mainAgain), ['greet', 'separate']);
    assert.equal(digest(result.mainAgain), digest(result.main));
  });

test.skipIf(!process.env.T3_ROOT)('a refused checkout stays opaque when the worktree directory disappears',
  hostTest, async t => {
    const { host, workspaceRoot, scratch, git, scope, query, createThread } = await hostCode(t);
    const linked = join(scratch, 'linked');
    git(workspaceRoot, 'worktree', 'add', '--quiet', '-b', 'linked', linked);
    const other = { ...scope, threadId: 'linked-thread' };
    await host.run(createThread(other, { worktreePath: linked, branch: 'linked' }), host.infrastructure);
    await host.run(Effect.gen(function* () {
      const outline = { operation: 'symbols', filePath: symbol.filePath };
      assert.deepEqual(names(yield* query(outline, { scope: other })), ['greet', 'separate']);
      // The directory stays, but it is no longer a checkout.
      yield* Effect.promise(() => rm(join(linked, '.git')));
      const failed = yield* failure(query(outline, { scope: other }));
      assert.deepEqual([failed.code, failed.pluginError], ['unavailable', undefined]);
      yield* Effect.promise(() => rm(linked, { recursive: true }));
      const removed = yield* failure(query(outline, { scope: other }));
      assert.deepEqual([removed.code, removed.pluginError], ['unavailable', undefined]);
      assert.equal(JSON.stringify(removed).includes(scratch), false);
      // Without file access the caller learns nothing about the checkout.
      const denied = yield* failure(query(outline, { scope: other,
        principal: { ...host.principal, scopes: [AuthOrchestrationReadScope] } }));
      assert.deepEqual([denied.code, denied.pluginError], ['unavailable', undefined]);
      assert.deepEqual(names(yield* query(outline)), ['greet', 'separate']);
    }));
  });

test.skipIf(!process.env.T3_ROOT)('status reads nothing before the first question and then reports its generation on the selected worker',
  hostTest, async t => {
    const { host, query, workerRunning, workspaceRoot } = await hostCode(t);
    await Promise.all(Array.from({ length: 260 }, (_, i) =>
      writeFile(join(workspaceRoot, 'a' + i + '.ts'), '// function readReceipt() {}\n')));
    await writeFile(join(workspaceRoot, 'z.ts'), 'export class Reader { readReceipt() {} }\n');
    await host.run(Effect.gen(function* () {
      assert.equal((yield* query({ operation: 'freshness' })).index.state, 'unindexed');
      const worker = yield* workerRunning;
      const cold = yield* query({ operation: 'status' });
      assert.equal(cold.index.state, 'unindexed');
      assert.equal(cold.coverage.filesListed, 264);
      const focused = yield* query({ operation: 'symbols', name: 'readReceipt' });
      assert.deepEqual(names(focused), ['readReceipt']);
      assert.ok(focused.sourceDigests.some((row: { path: string; verified: boolean }) => row.path === 'z.ts' && row.verified));
      assert.equal(focused.index.generation, 1);
      for (const operation of ['status', 'status', 'freshness'])
        assert.deepEqual((yield* query({ operation })).index, focused.index);
      assert.deepEqual(yield* workerRunning, worker);
    }));
  });

test.skipIf(!process.env.T3_ROOT)('disabling the release refuses requests for its previous generation until reactivation',
  hostTest, async t => {
    const { host, query } = await hostCode(t);
    const input = { operation: 'callers', symbol };
    const previous = await host.run(Effect.gen(function* () {
      assert.deepEqual(names(yield* query(input)), ['greet', 'caller']);
      return (yield* host.Runtime.FeatureRuntime).catalog[0].generation;
    }));
    await host.run(Effect.gen(function* () {
      assert.equal((yield* host.Runtime.FeatureRuntime).catalog[0].available, false);
      for (const request of [input, { operation: 'status' }]) {
        const error = yield* failure(query(request, { generation: previous }));
        assert.equal(error.code, 'unavailable');
        assert.equal(error.pluginError, undefined);
      }
      assert.deepEqual((yield* host.Workers.FeatureProjectWorkers).statuses(), []);
    }), host.disabled);
    await host.run(Effect.gen(function* () {
      const old = yield* failure(query(input, { generation: previous }));
      assert.equal(old.code, 'incompatible');
      const restored = yield* query(input);
      assert.deepEqual(names(restored), ['greet', 'caller']);
      assert.equal(restored.index.generation, 1);
    }));
  });

test.skipIf(!process.env.T3_ROOT)('scope and filesystem denials reveal no checkout data or declarations',
  hostTest, async t => {
    const { host, query, scope, workspaceRoot, createThread, scratch, git } = await hostCode(t);
    const foreign = join(scratch, 'unrelated');
    git(scratch, 'init', '-q', foreign);
    await writeFile(join(foreign, 'private.ts'), 'export function hidden() {}');
    const unrelated = { ...scope, threadId: 'unrelated-thread' };
    await host.run(createThread(unrelated, { worktreePath: foreign }), host.infrastructure);
    const principal = { sessionId: 'reader', scopes: [AuthOrchestrationReadScope] };
    await host.run(Effect.gen(function* () {
      const input = { operation: 'symbols', filePath: symbol.filePath };
      assert.deepEqual(names(yield* query(input)), ['greet', 'separate']);
      // A foreign worktree must give the same answer for existing and absent files.
      const missing = { state: 'unavailable', cause: 'missing', retryable: false };
      for (const [request, options, expected, details] of [
        [input, { principal }, 'unavailable'],
        [input, { scope: { ...scope, threadId: 'missing' } }, 'invalid-scope'],
        [input, { scope: { ...scope, environmentId: 'different' } }, 'invalid-scope'],
        [{ ...input, worktreePath: foreign }, {}, 'invalid-input'],
        [{ ...input, filePath: 'private.ts' }, { scope: unrelated }, 'unavailable'],
        [{ ...input, filePath: 'absent.ts' }, { scope: unrelated }, 'unavailable'],
        // Only a worker in an admitted checkout can report a missing file.
        [{ ...input, filePath: 'absent.ts' }, {}, 'plugin-error', missing],
      ] as const) {
        const error = yield* failure(query(request, options));
        assert.equal(error.code, expected);
        assert.deepEqual(error.pluginError, details);
        for (const privateValue of [workspaceRoot, foreign, symbol.filePath, 'private.ts', 'absent.ts', 'greet', 'hidden'])
          assert.equal(JSON.stringify(error).includes(privateValue), false);
      }
    }));
  });

test.skipIf(!process.env.T3_ROOT)('a project registered through a symlink retains its public checkout path for each operation',
  hostTest, async t => {
    const { host, workspaceRoot, head, query } = await hostCode(t, undefined, true);
    await host.run(Effect.gen(function* () {
      for (const input of [{ operation: 'status' }, { operation: 'callers', symbol }, { operation: 'freshness' }]) {
        const result = yield* query(input);
        assert.equal(result.checkoutPath, workspaceRoot);
        assert.equal(result.index.headCommit, head);
        assert.equal(result.coverage.state, 'partial');
        if (input.operation === 'callers') assert.deepEqual(names(result), ['greet', 'caller']);
      }
    }));
  });
