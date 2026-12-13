import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { AuthOrchestrationReadScope } from '@t3tools/contracts';
import * as Effect from 'effect/Effect';
import { hostCode, symbol } from './hostCodeFixture.mjs';

const names = result => result.nodes.map(node => node.name);
const groupNames = (result, key) => result.symbolGroups[0][key].map(id =>
  result.nodes.find(node => node.id === id).name);
const unavailable = result => result.coverage.state === 'unavailable';
const hostTest = { skip: !process.env.T3_ROOT && 'Set T3_ROOT to run the T3 host fixture.', timeout: 120000 };

test('thread code queries use the selected TraceDecay worker',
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

test('a saved edit changes the source digest and the next read indexes a new generation',
  hostTest, async t => {
    const { host, head, edit, query } = await hostCode(t);
    const read = query({ operation: 'callers', symbol });
    const result = await host.run(Effect.gen(function* () {
      const before = yield* read;
      const fresh = yield* query({ operation: 'freshness' });
      yield* Effect.promise(() => edit('goodbye'));
      const stale = yield* query({ operation: 'freshness' });
      const after = yield* read;
      return { before, fresh, stale, after };
    }));
    const digest = value => value.sourceDigests.find(row => row.path === symbol.filePath).digest;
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

test('a thread bound to a linked worktree reads that checkout, never the main generation',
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
      const outline = scope => query({ operation: 'symbols', filePath: symbol.filePath }, { scope });
      const main = yield* outline(scope);
      const worktree = yield* outline(other);
      const mainAgain = yield* outline(scope);
      return { main, worktree, mainAgain };
    }));
    const digest = value => value.sourceDigests.find(row => row.path === symbol.filePath).digest;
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

test('status publishes once and reuses the same generation on the selected worker',
  hostTest, async t => {
    const { host, query, workerRunning } = await hostCode(t);
    await host.run(Effect.gen(function* () {
      assert.equal((yield* query({ operation: 'freshness' })).index.state, 'unindexed');
      const worker = yield* workerRunning;
      const first = yield* query({ operation: 'status' });
      const again = yield* query({ operation: 'status' });
      assert.equal(first.index.generation, 1);
      assert.deepEqual(again.index, first.index);
      assert.deepEqual((yield* query({ operation: 'freshness' })).index, first.index);
      assert.deepEqual(yield* workerRunning, worker);
    }));
  });

test('disabling the release refuses requests for its previous generation until reactivation',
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
        const error = yield* query(request, { generation: previous }).pipe(Effect.flip);
        assert.equal(error.code, 'unavailable');
        assert.equal(error.pluginError, undefined);
      }
      assert.deepEqual((yield* host.Workers.FeatureProjectWorkers).statuses(), []);
    }), host.disabled);
    await host.run(Effect.gen(function* () {
      const old = yield* query(input, { generation: previous }).pipe(Effect.flip);
      assert.equal(old.code, 'incompatible');
      const restored = yield* query(input);
      assert.deepEqual(names(restored), ['greet', 'caller']);
      assert.equal(restored.index.generation, 1);
    }));
  });

test('scope and filesystem denials reveal no checkout data or declarations',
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
      for (const [request, options, expected] of [
        [input, { principal }, 'unavailable'],
        [input, { scope: { ...scope, threadId: 'missing' } }, 'invalid-scope'],
        [input, { scope: { ...scope, environmentId: 'different' } }, 'invalid-scope'],
        [{ ...input, worktreePath: foreign }, {}, 'invalid-input'],
        [{ operation: 'symbols', filePath: 'private.ts' }, { scope: unrelated }, 'unavailable'],
      ]) {
        const error = yield* query(request, options).pipe(Effect.flip);
        assert.equal(error.code, expected);
        assert.equal(error.pluginError, undefined);
        for (const privateValue of [workspaceRoot, foreign, 'greet', 'hidden'])
          assert.equal(JSON.stringify(error).includes(privateValue), false);
      }
    }));
  });

test('a project registered through a symlink retains its public checkout path for each operation',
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

const percentile = (values, fraction) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))];
};
const round = value => Math.round(value * 10) / 10;

test('benchmark repeated warm project reads against a real checkout',
  { skip: hostTest.skip || ((!process.env.TRACEDECAY_BENCH_REPO || !process.env.TRACEDECAY_BENCH_PATH) &&
      'Opt in with TRACEDECAY_BENCH_REPO and TRACEDECAY_BENCH_PATH.'),
    timeout: 600000 }, async t => {
    const benchRoot = await realpath(process.env.TRACEDECAY_BENCH_REPO);
    const { host, query } = await hostCode(t, benchRoot);
    const probePath = process.env.TRACEDECAY_BENCH_PATH;
    const repetitions = Number(process.env.TRACEDECAY_BENCH_READS ?? 40);
    const sample = () => ({ rss: process.memoryUsage().rss, cpu: process.cpuUsage() });
    assert.ok(Number.isSafeInteger(repetitions) && repetitions > 0);
    // Filter to this test process's Node worker. Counting ps itself would inflate RSS.
    const childrenRss = () => execFileSync('ps', ['-axo', 'ppid=,rss=,comm='], { encoding: 'utf8' })
      .split('\n').map(row => row.trim().split(/\s+/))
      .filter(([ppid, , command]) => ppid === String(process.pid) && /(^|\/)node$/.test(command))
      .reduce((sum, [, rss]) => sum + Number(rss), 0) * 1024 || null;
    const measured = await host.run(Effect.gen(function* () {
      const input = { operation: 'status' };
      const coldStart = performance.now();
      const cold = yield* query(input);
      const coldMs = performance.now() - coldStart;
      const warm = [];
      for (let index = 0; index < repetitions; index++) {
        const start = performance.now();
        const result = yield* query(input);
        warm.push(performance.now() - start);
        assert.equal(unavailable(result), false);
        assert.equal(result.index.generation, cold.index.generation);
      }
      // Sample a separate read so running ps does not perturb the warm latencies.
      let workerRssDuringRead = childrenRss();
      const sampler = setInterval(() => {
        const rss = childrenRss();
        if (rss) workerRssDuringRead = Math.max(workerRssDuringRead ?? 0, rss);
      }, 100);
      try {
        yield* query(input);
      } finally {
        clearInterval(sampler);
      }
      const probeStart = performance.now();
      const symbols = yield* query({ operation: 'symbols', filePath: probePath });
      const probeMs = performance.now() - probeStart;
      // Steady state: let post-query work finish, then observe consecutive windows in which no
      // query is in flight. Each window is reported; none is discarded.
      yield* Effect.sleep('1000 millis');
      const idle = [];
      for (let index = 0; index < 3; index++) {
        const childrenStart = childrenRss();
        const start = sample();
        yield* Effect.sleep('2000 millis');
        const end = sample();
        const childrenEnd = childrenRss();
        idle.push({ windowMs: 2000, hostRssDeltaBytes: end.rss - start.rss,
          workerRssDeltaBytes: childrenStart && childrenEnd ? childrenEnd - childrenStart : null,
          hostCpuMs: (end.cpu.user - start.cpu.user + end.cpu.system - start.cpu.system) / 1000 });
      }
      return { cold, coldMs, warm, symbols, probeMs, rss: process.memoryUsage().rss, childrenRss: childrenRss(),
        workerRssDuringRead, idle };
    }));
    const coverage = measured.cold.coverage;
    t.diagnostic(JSON.stringify({
      repository: benchRoot,
      reads: { cold: { ms: round(measured.coldMs), state: coverage.state },
        warm: { count: measured.warm.length, medianMs: round(percentile(measured.warm, 0.5)),
          p95Ms: round(percentile(measured.warm, 0.95)), maxMs: round(Math.max(...measured.warm)) } },
      coverage: { state: coverage.state, filesListed: coverage.filesListed,
        filesIndexed: coverage.filesIndexed, filesSkipped: coverage.filesSkipped,
        filesUnsupported: coverage.filesUnsupported, filesFailed: coverage.filesFailed,
        pendingReferences: coverage.pendingReferences, indexedLanguages: coverage.indexedLanguages,
        resultLimitReached: coverage.resultLimitReached },
      index: measured.cold.index,
      stats: measured.cold.stats,
      process: { hostRssBytes: measured.rss, workerRssBytes: measured.childrenRss,
        workerRssDuringReadBytes: measured.workerRssDuringRead,
        idle: measured.idle.map(window => ({ windowMs: window.windowMs,
          hostRssDeltaBytes: window.hostRssDeltaBytes, workerRssDeltaBytes: window.workerRssDeltaBytes,
          hostCpuMs: round(window.hostCpuMs) })) },
      symbolProbe: { path: probePath, ms: round(measured.probeMs), nodes: measured.symbols.nodes.length,
        filesIndexed: measured.symbols.coverage.filesIndexed, generation: measured.symbols.index.generation,
        coverage: measured.symbols.coverage.state,
        limitations: measured.symbols.coverage.limitations },
    }, null, 1));
    assert.equal(unavailable(measured.cold), false, 'the real checkout must be answered by the worker');
    assert.equal(measured.warm.length, repetitions);
    // An explicit file query must focus and analyze the requested source.
    assert.equal(unavailable(measured.symbols), false, probePath + ' must be answered by the worker');
    const cited = measured.symbols.sourceDigests.find(row => row.path === probePath);
    assert.equal(cited?.verified, true);
    assert.equal(cited.digest, createHash('sha256').update(await readFile(join(benchRoot, probePath))).digest('hex'));
  });
