import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { fixtureHost, serverImports } from './fixtureHost.mjs';

const definition = 'export function greet() {\n  return "hello";\n}\nexport function separate() {}\n';
const caller = 'import { greet } from "./defs";\nexport function caller() { return greet(); }\n';
const reaching = 'import { caller } from "./use";\nexport function reaches() { caller(); }\n';
const symbol = { name: 'greet', filePath: 'src/defs.ts' };
const names = result => result.nodes.map(node => node.name);
const groupNames = (result, key) => result.symbolGroups[0][key].map(id =>
  result.nodes.find(node => node.id === id).name);
const gitEnv = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

/**
 * The real host service over the real emitted remote and its query-v1 worker. Nothing in the
 * project-code path is mocked: the worker binding comes from the runtime's own context, as in
 * server.ts, and WorkspacePaths is the production layer.
 */
async function hostCode(t, existingRoot, alias = false) {
  const projectId = 'host-code';
  const host = await fixtureHost(t, projectId);
  const { load } = serverImports();
  const Intelligence = await load('project/knowledge/CodeIntelligence');
  const { layer: workspacePaths } = await load('workspace/WorkspacePaths');
  const { WorkspaceEntries } = await load('workspace/WorkspaceEntries');
  const { VcsDriver } = await load('vcs/VcsDriver');
  const { ProjectStoreV2 } = await load('orchestration-v2/ProjectStore');
  const { ProjectionStoreV2 } = await load('orchestration-v2/ProjectionStore');
  const { indexRootFor, listGenerations } = await load('project/knowledge/codeIndexLayout');
  const config = await load('config');
  const settings = await load('serverSettings');
  const { FeatureProjectWorkers } = await load('plugins/FeatureProjectWorkers');
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-host-code-')));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv }).trim();
  // An existing checkout is only ever read. Disposable fixtures are written for every other test.
  const workspaceRoot = existingRoot ?? join(scratch, alias ? 'alias' : 'repo');
  if (alias) {
    const actual = join(scratch, 'repo');
    await mkdir(actual);
    await symlink(actual, workspaceRoot, 'dir');
  }
  let head;
  let edit;
  if (existingRoot === undefined) {
    await mkdir(join(workspaceRoot, 'src'), { recursive: true });
    edit = version => writeFile(join(workspaceRoot, symbol.filePath),
      definition.replace('"hello"', JSON.stringify(version)));
    await edit('hello');
    await writeFile(join(workspaceRoot, 'src/use.ts'), caller);
    await writeFile(join(workspaceRoot, 'src/reach.test.ts'), reaching);
    git(workspaceRoot, 'init', '-q', '-b', 'main');
    git(workspaceRoot, 'add', '.');
    git(workspaceRoot, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
      'commit', '-qm', 'start');
    head = git(workspaceRoot, 'rev-parse', 'HEAD');
  }
  // The worker supervisor reconciles real project rows, so the project exists in the store.
  await host.run(host.createProjectAt(projectId, workspaceRoot), host.infrastructure);
  /** Waits, inside a run that provides the runtime, for this project's real worker to be running. */
  const workerRunning = Effect.gen(function* () {
    const workers = yield* FeatureProjectWorkers;
    const end = performance.now() + 15000;
    while (workers.statuses().every(row => row.projectId !== projectId || row.status !== 'running')) {
      if (performance.now() > end)
        return yield* Effect.die(new Error('The TraceDecay project worker did not start: ' +
          JSON.stringify(workers.statuses())));
      yield* Effect.sleep('25 millis');
    }
    return workers.statuses().find(row => row.projectId === projectId);
  });
  /**
   * The service over the runtime. The store mocks belong to the service alone: provided any
   * higher they would also reach the runtime, whose supervisor lists real project rows.
   */
  const service = (overrides = {}) => Intelligence.layer.pipe(
    Layer.provide(Layer.mergeAll(
      Layer.mock(ProjectStoreV2)({
        get: () => Effect.succeedSome({ projectId, workspaceRoot, deletedAt: null, ...overrides.project }),
      }),
      Layer.mock(ProjectionStoreV2)({ getThread: overrides.getThread }),
      Layer.mock(WorkspaceEntries)({ refresh: () => Effect.void }),
      Layer.mock(VcsDriver)({ checkpoints: {}, isInsideWorkTree: () => Effect.succeed(true) }),
      settings.layerTest({ autoCodeIndexEnabled: true }),
    )),
    Layer.provide(workspacePaths),
  ).pipe(
    Layer.provideMerge(host.selected),
    Layer.provideMerge(config.layerTest(workspaceRoot, { prefix: 'td-host-code-' })),
    Layer.provideMerge(host.infrastructure),
  );
  return { projectId, host, workspaceRoot, head, edit, git, scratch, Intelligence, config,
    indexRootFor, listGenerations, workerRunning, service };
}

const unavailable = result => result.coverage.state === 'unavailable';

test('the host service answers project queries from the selected TraceDecay worker',
  { skip: !process.env.T3_ROOT, timeout: 120000 }, async t => {
    const { projectId, host, workspaceRoot, head, Intelligence, config, indexRootFor, listGenerations,
      workerRunning, service } = await hostCode(t);
    const result = await host.run(Effect.gen(function* () {
      const worker = yield* workerRunning;
      const code = yield* Intelligence.CodeIntelligence;
      const query = input => code.query({ projectId, query: input });
      const status = yield* query({ operation: 'status' });
      const symbols = yield* query({ operation: 'symbols', filePath: symbol.filePath });
      const callers = yield* query({ operation: 'callers', symbol });
      const affected = yield* query({ operation: 'affected', filePath: symbol.filePath,
        lineRanges: [{ start: 1, end: 3 }] });
      const freshness = yield* query({ operation: 'freshness' });
      const serverConfig = yield* config.ServerConfig;
      return { worker, builtIn: yield* code.usesBuiltInIndex, status, symbols, callers, affected, freshness,
        generations: listGenerations(indexRootFor(serverConfig.codeIndexDir, workspaceRoot)) };
    }), service());
    assert.equal(result.worker.workerId, 'project');
    assert.equal(result.builtIn, false);
    assert.equal(result.generations.length, 0, 'the built-in index must stay unpopulated');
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
  { skip: !process.env.T3_ROOT, timeout: 120000 }, async t => {
    const { projectId, host, workspaceRoot, head, edit, Intelligence, workerRunning, service } =
      await hostCode(t);
    const read = code => code.query({ projectId, query: { operation: 'callers', symbol } });
    const result = await host.run(Effect.gen(function* () {
      yield* workerRunning;
      const code = yield* Intelligence.CodeIntelligence;
      const before = yield* read(code);
      const fresh = yield* code.query({ projectId, query: { operation: 'freshness' } });
      yield* Effect.promise(() => edit('goodbye'));
      const stale = yield* code.query({ projectId, query: { operation: 'freshness' } });
      const after = yield* read(code);
      return { before, fresh, stale, after };
    }), service());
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
  { skip: !process.env.T3_ROOT, timeout: 120000 }, async t => {
    const { projectId, host, workspaceRoot, scratch, git, Intelligence, workerRunning, service } =
      await hostCode(t);
    const linked = join(scratch, 'linked');
    git(workspaceRoot, 'worktree', 'add', '--quiet', '-b', 'linked', linked);
    // The linked checkout carries the same path with different bytes, so a read that borrowed the
    // main generation would return the main checkout's declarations.
    await writeFile(join(linked, symbol.filePath),
      'export function greet() {\n  return "linked";\n}\nexport function linkedOnly() {}\n');
    const threadId = 'linked-thread';
    const result = await host.run(Effect.gen(function* () {
      yield* workerRunning;
      const code = yield* Intelligence.CodeIntelligence;
      const outline = threadId => code.query({ projectId, threadId,
        query: { operation: 'symbols', filePath: symbol.filePath } });
      const main = yield* outline(undefined);
      const worktree = yield* outline(threadId);
      const mainAgain = yield* outline(undefined);
      return { main, worktree, mainAgain };
    }), service({ getThread: () => Effect.succeed({ id: threadId, projectId, worktreePath: linked,
      deletedAt: null, archivedAt: null }) }));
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

test('selecting TraceDecay never starts the built-in indexer',
  { skip: !process.env.T3_ROOT, timeout: 120000 }, async t => {
    const { projectId, host, workspaceRoot, Intelligence, config, indexRootFor, listGenerations,
      workerRunning, service } = await hostCode(t);
    const result = await host.run(Effect.gen(function* () {
      yield* workerRunning;
      const code = yield* Intelligence.CodeIntelligence;
      const serverConfig = yield* config.ServerConfig;
      const indexRoot = indexRootFor(serverConfig.codeIndexDir, workspaceRoot);
      // Every proactive built-in entry point is a no-op while a worker owns project code.
      yield* code.ensureProjectIndexed(projectId);
      yield* code.refreshForActiveAgent({ projectId });
      yield* code.refreshIfIndexed(workspaceRoot);
      yield* code.removeLegacyIndexes([workspaceRoot]);
      yield* code.removeOrphanedIndexes(() => true);
      yield* code.stopBuilds;
      const first = yield* code.refresh({ projectId });
      const again = yield* code.refresh({ projectId });
      const hasIndex = yield* code.hasCheckoutIndex(workspaceRoot);
      return { builtIn: yield* code.usesBuiltInIndex, first, again, hasIndex,
        generations: listGenerations(indexRoot) };
    }), service());
    assert.equal(result.builtIn, false);
    assert.equal(result.hasIndex, false);
    assert.deepEqual(result.generations, []);
    // The worker owns refresh. It publishes the generation its own read retained, and reports
    // Unchanged once that generation already answers; no built-in generation is ever written.
    assert.equal(result.first._tag, 'Published');
    assert.equal(result.first.generation, 1);
    assert.equal(result.again._tag, 'Unchanged');
  });

test('a project registered through a symlink retains its public checkout path for each operation',
  { skip: !process.env.T3_ROOT, timeout: 120000 }, async t => {
    const { projectId, host, workspaceRoot, head, Intelligence, workerRunning, service } =
      await hostCode(t, undefined, true);
    await host.run(Effect.gen(function* () {
      yield* workerRunning;
      const code = yield* Intelligence.CodeIntelligence;
      for (const query of [{ operation: 'status' }, { operation: 'callers', symbol }, { operation: 'freshness' }]) {
        const result = yield* code.query({ projectId, query });
        assert.equal(result.checkoutPath, workspaceRoot);
        assert.equal(result.index.headCommit, head);
        assert.equal(result.coverage.state, 'partial');
        if (query.operation === 'callers') assert.deepEqual(names(result), ['greet', 'caller']);
      }
    }), service());
  });

const percentile = (values, fraction) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))];
};
const round = value => Math.round(value * 10) / 10;

/**
 * Opt-in and read-only: `TRACEDECAY_BENCH_REPO=<git checkout>` and
 * `TRACEDECAY_BENCH_PATH=<source path in it>` measure the real service against a real repository. The worker only lists and reads source files, so nothing in the checkout or in
 * the operator's data is written. It reports what it observed and asserts no performance gate.
 */
test('benchmark repeated warm project reads against a real checkout',
  { skip: !process.env.T3_ROOT || !process.env.TRACEDECAY_BENCH_REPO || !process.env.TRACEDECAY_BENCH_PATH,
    timeout: 600000 }, async t => {
    const benchRoot = await realpath(process.env.TRACEDECAY_BENCH_REPO);
    const { projectId, host, Intelligence, workerRunning, service } = await hostCode(t, benchRoot);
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
      yield* workerRunning;
      const code = yield* Intelligence.CodeIntelligence;
      const query = { operation: 'status' };
      const coldStart = performance.now();
      const cold = yield* code.query({ projectId, query });
      const coldMs = performance.now() - coldStart;
      const warm = [];
      for (let index = 0; index < repetitions; index++) {
        const start = performance.now();
        const result = yield* code.query({ projectId, query });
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
        yield* code.query({ projectId, query });
      } finally {
        clearInterval(sampler);
      }
      const symbols = yield* code.query({ projectId,
        query: { operation: 'symbols', filePath: probePath } });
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
      return { cold, coldMs, warm, symbols, rss: process.memoryUsage().rss, childrenRss: childrenRss(),
        workerRssDuringRead, idle };
    }), service());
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
      symbolProbe: { path: probePath, nodes: measured.symbols.nodes.length,
        coverage: measured.symbols.coverage.state,
        limitations: measured.symbols.coverage.limitations },
    }, null, 1));
    assert.equal(unavailable(measured.cold), false, 'the real checkout must be answered by the worker');
    assert.equal(measured.warm.length, repetitions);
    // An explicit file query must focus and analyze the requested source.
    assert.equal(unavailable(measured.symbols), false, probePath + ' must be answered by the worker');
  });
