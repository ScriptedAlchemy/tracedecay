import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, rs, type TestContext } from '@rstest/core';
import { setImmediate as immediate } from 'node:timers/promises';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Schema from 'effect/Schema';
import { createWorker } from '../../engine.ts';
import { ProjectCodeQueryResult } from '../../src/core/projectCode.ts';
import { isQueryFailure } from '../../src/core/queryFailure.ts';
import { nativeAddon } from '../engineResources.mjs';
import type { NativeEngine } from '../nativeFixture.ts';

const addon = createRequire(import.meta.url)(nativeAddon);
type IndexFile = Parameters<NativeEngine['index']>[0][number];
type Engine = NativeEngine & {
  indexRetained(changed: IndexFile[], unchanged: { path: string; pathRank?: number }[], head?: string): ReturnType<NativeEngine['index']>;
};
const { CodeEngine }: { CodeEngine: { prototype: Engine } } = addon;
const input = { projectCode: { operation: 'symbols', filePath: 'lib.rs' } };
const decodeCode = Schema.decodeUnknownSync(ProjectCodeQueryResult);
const names = (result: Pick<typeof ProjectCodeQueryResult.Type, 'nodes'>) => result.nodes.map(row => row.name);

async function fixture(t: TestContext) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'td-worker-ownership-')));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, 'main');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: directory,
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
  git('init', '-q', '--template=', root);
  await writeFile(join(root, 'lib.rs'), 'pub fn target() {}\n');
  await Promise.all(Array.from({ length: 32 }, (_, file) => writeFile(join(root, 'peer' + file + '.rs'),
    'pub fn peer_' + file + '() { crate::target(); }\n')));
  git('-C', root, 'add', '.');
  git('-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  const alias = join(directory, 'alias');
  await symlink(root, alias, 'dir');
  const worker = createWorker({ projectId: 'ownership', workspaceRoot: root }, addon);
  t.onTestFinished(() => worker.close());
  return { directory, root, alias, git, worker };
}

// Record when each native indexing job starts and settles. `hold` keeps a
// finished job unsettled, which is how a slow cancellation looks to its owner.
function indexing() {
  const events: string[] = [];
  const jobs: {
    events: string[]; started: number; active: number; peak: number; hold: Promise<void> | undefined; onStart: () => void;
  } = { events, started: 0, active: 0, peak: 0, hold: undefined, onStart: () => {} };
  const observe = <Result>(job: Promise<Result>) => {
    const { hold } = jobs;
    jobs.hold = undefined;
    jobs.started++;
    jobs.peak = Math.max(jobs.peak, ++jobs.active);
    events.push('start');
    jobs.onStart();
    return job.finally(async () => {
      await hold;
      jobs.active--;
      events.push('settled');
    });
  };
  const { index, indexRetained } = CodeEngine.prototype;
  rs.spyOn(CodeEngine.prototype, 'index').mockImplementation(function (this: Engine, ...args) {
    return observe(index.apply(this, args));
  });
  rs.spyOn(CodeEngine.prototype, 'indexRetained').mockImplementation(function (this: Engine, ...args) {
    return observe(indexRetained.apply(this, args));
  });
  const { close } = CodeEngine.prototype;
  rs.spyOn(CodeEngine.prototype, 'close').mockImplementation(function (this: Engine) {
    events.push('close');
    return close.call(this);
  });
  return jobs;
}

test('a burst through every route to one checkout runs one indexer per generation', async t => {
  const { root, alias, worker } = await fixture(t);
  const jobs = indexing();
  const routes = [{}, { worktreePath: root }, { worktreePath: alias }, { repositoryRoot: root }, { repositoryRoot: alias }];
  const generations = new Set();
  for (let round = 0; round < 4; round++) {
    const name = 'round_' + round;
    await Promise.all([
      writeFile(join(root, 'lib.rs'), 'pub fn ' + name + '() {}\n'),
      writeFile(join(root, 'untracked.rs'), 'pub fn extra_' + round + '() {}\n'),
    ]);
    const burst = await Promise.all([...routes, ...routes].map(route => worker.query({ ...route, input })));
    const answered = burst.filter(result => !isQueryFailure(result));
    assert.equal(answered.length, 1, 'only the admitted read may answer');
    const answer = decodeCode(answered[0]);
    assert.deepEqual(names(answer), [name]);
    assert.equal(jobs.started, round + 1, 'refused reads must not index');
    // Each refused route succeeds on retry from the generation already built.
    for (const route of routes) {
      const retry = decodeCode(await worker.query({ ...route, input }));
      assert.deepEqual(retry.index, answer.index);
      assert.deepEqual(names(retry), [name]);
    }
    assert.equal(jobs.started, round + 1);
    generations.add(answer.index.generation);
  }
  assert.equal(generations.size, 4);
  assert.equal(jobs.peak, 1);
});

test('a fresh query cannot start a second indexer until the cancelled one settles', async t => {
  const { root, worker } = await fixture(t);
  const jobs = indexing();
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  jobs.hold = release.promise;
  jobs.onStart = started.resolve;
  const reading = Effect.runFork(worker.read({ input }) as Effect.Effect<unknown, unknown>);
  await started.promise;
  const interrupted = Effect.runPromise(Fiber.interrupt(reading));
  try {
    for (const route of [{}, { repositoryRoot: root }]) {
      assert.deepEqual(await worker.query({ ...route, input }), { state: 'unavailable', cause: 'timeout', retryable: true });
    }
    assert.deepEqual(jobs.events, ['start'], 'the cancelled job still owns the checkout');
  } finally {
    release.resolve();
    await interrupted;
  }
  assert.deepEqual(names(decodeCode(await worker.query({ input }))), ['target']);
  assert.deepEqual(jobs.events, ['start', 'settled', 'close', 'start', 'settled']);
  assert.equal(jobs.peak, 1);
});

test('freshness sees a promotion even if the first caller leaves before settlement', async t => {
  const { worker } = await fixture(t);
  const promoted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { index } = CodeEngine.prototype;
  const calls = rs.spyOn(CodeEngine.prototype, 'index').mockImplementation(async function (this: Engine, ...args) {
    const result = await index.apply(this, args);
    promoted.resolve();
    await release.promise;
    return result;
  });
  const reading = Effect.runFork(worker.read({ input }) as Effect.Effect<unknown, unknown>);
  try {
    await Promise.race([promoted.promise, Effect.runPromise(Fiber.join(reading)).then(() => assert.fail('no promotion'))]);
  } finally {
    // Interrupt while the native result exists but the worker has not yet received it.
    const interrupted = Effect.runPromise(Fiber.interrupt(reading));
    release.resolve();
    await interrupted;
  }
  assert.ok(Exit.hasInterrupts(await Effect.runPromise(Fiber.await(reading))));
  const fresh = decodeCode(await worker.query({ input: { projectCode: { operation: 'freshness' } } }));
  assert.equal(fresh.index.state, 'partial');
  assert.equal(fresh.index.changedFiles, 0);
  const retry = decodeCode(await worker.query({ input }));
  assert.deepEqual(names(retry), ['target']);
  assert.equal(retry.index.generation, fresh.index.generation);
  assert.equal(calls.mock.calls.length, 1);
});

test('an interrupted refresh leaves the last generation readable and the edit still pending', async t => {
  const { root, worker } = await fixture(t);
  const jobs = indexing();
  const first = decodeCode(await worker.query({ input }));
  assert.deepEqual(names(first), ['target']);
  // Enough to parse that the cancellation always reaches a running job.
  await writeFile(join(root, 'lib.rs'), 'pub fn edited() {\n' + 'let _ = 1;\n'.repeat(8000) + '}\n');
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  jobs.hold = release.promise;
  jobs.onStart = started.resolve;
  const reading = Effect.runFork(worker.read({ input }) as Effect.Effect<unknown, unknown>);
  await started.promise;
  const interrupted = Effect.runPromise(Fiber.interrupt(reading));
  release.resolve();
  await interrupted;
  const freshness = { projectCode: { operation: 'freshness' } };
  const stale = decodeCode(await worker.query({ input: freshness }));
  assert.equal(stale.index.state, 'stale');
  assert.equal(stale.index.generation, first.index.generation);
  assert.deepEqual(stale.index.changedPaths, ['lib.rs']);
  const refreshed = decodeCode(await worker.query({ input }));
  assert.deepEqual(names(refreshed), ['edited']);
  assert.equal(refreshed.index.generation, first.index.generation + 1);
  assert.deepEqual(jobs.events, ['start', 'settled', 'start', 'settled', 'start', 'settled'], 'no engine was closed');
  assert.equal(jobs.peak, 1);
});

// Descriptors and child processes are read from /proc.
if (process.platform === 'linux') test('closing a reader releases every checkout descriptor and Git process', async t => {
  const { directory, root, git, worker } = await fixture(t);
  const linked = join(directory, 'linked');
  git('-C', root, 'worktree', 'add', '-q', '--detach', linked);
  const live = (path: string, read: (path: string) => string) => readdirSync(path).flatMap(id => {
    try {
      return [read(path + '/' + id)];
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      return [];
    }
  });
  const held = () => live('/proc/self/fd', readlinkSync).filter(target => target.startsWith(directory));
  const children = () => live('/proc/self/task', path => readFileSync(path + '/children', 'utf8').trim()).filter(Boolean);
  for (let round = 0; round < 3; round++) {
    await writeFile(join(root, 'lib.rs'), 'pub fn target_' + round + '() {}\n');
    for (const worktreePath of [null, linked]) await worker.query({ worktreePath, input });
    assert.deepEqual(held(), [], 'a settled read keeps no source open');
  }
  const pending = worker.query({ input: { projectCode: { operation: 'search', text: 'peer' } } });
  const deadline = Date.now() + 5000;
  let running = children();
  while (!running.length && Date.now() < deadline) {
    await immediate();
    running = children();
  }
  assert.equal(running.length, 1, 'close must interrupt a running Git process');
  await Promise.all([worker.close(), assert.rejects(pending, { name: 'AbortError' })]);
  assert.deepEqual(held(), []);
  assert.deepEqual(children(), []);
});
