import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test, rs, type TestContext } from '@rstest/core';
import * as Cause from 'effect/Cause';
import * as Deferred from 'effect/Deferred';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Schema from 'effect/Schema';
import * as TestClock from 'effect/testing/TestClock';
import { createReader, createWorker } from '../../engine.ts';
import { deadlineState } from '../../src/core/deadline.ts';
import { makeReads, ReaderBusy, standaloneReads, workerReads, type ReadLimits } from '../../src/core/readLimits.ts';
import { checkoutIdentity } from '../../src/core/standaloneIdentity.ts';
import { acquireQueryReader, acquireReader, openRetained, openStandaloneQuerySession, readerIdleTime } from '../../src/core/standaloneQuerySession.ts';
import { Survey } from '../../src/core/survey.ts';

afterEach(() => { rs.restoreAllMocks(); });

const require = createRequire(import.meta.url);
const input = { path: 'lib.rs', symbol: 'target' };
const timed = <A, E>(program: Effect.Effect<A, E, TestClock.TestClock>) => Effect.runPromise(program.pipe(Effect.provide(TestClock.layer())));
type QueryReader = ReturnType<Parameters<typeof acquireQueryReader>[0]>;
const isQueryReader = (value: unknown): value is QueryReader =>
  typeof value === 'object' && value !== null &&
  'ready' in value && value.ready instanceof Promise &&
  'close' in value && typeof value.close === 'function' &&
  'read' in value && typeof value.read === 'function';
const queryReader = (value: unknown): QueryReader => {
  assert.ok(isQueryReader(value), 'expected a reader with ready, read and close');
  return value;
};

// Real Git, sampling and verification over an engine whose indexing can be held.
async function fixture(t: TestContext) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-read-limits-')));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, 'repo');
  execFileSync('git', ['init', '-q', root], {
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  });
  await writeFile(join(root, input.path), 'pub fn target() {}\n');
  const adapter = join(directory, 'addon.cjs');
  await writeFile(adapter, `
    exports.log = [];
    exports.CodeEngine = class {
      declarationNames() { throw new Error('This fixture uses impact'); }
      selectProjectCodeV1() { throw new Error('This fixture uses impact'); }
      async index() {
        exports.log.push('index');
        if (exports.hold) await new Promise((resolve, reject) => {
          this.reject = reject;
          exports.release = resolve;
          exports.started();
        });
        return { coverage: {} };
      }
      indexRetained() { return this.index(); }
      async impact() { return { sourceDigest: 'fixture', symbols: [], callers: [], tests: [] }; }
      // The walk that follows uses reaches nothing in a fixture without symbols.
      async reached() { return []; }
      cancel() {
        exports.log.push('cancel');
        this.reject?.(Object.assign(new Error('Cancelled'), { name: 'AbortError' }));
      }
      close() { exports.log.push('close'); }
    };
  `);
  const api = require(adapter);
  const hold = () => {
    api.hold = true;
    return new Promise(resolve => { api.started = resolve; });
  };
  return { root, adapter, api, hold, project: { projectId: 'limits', workspaceRoot: root } };
}

test('both hosts keep a 120 second default and invalid limits are refused', () => {
  assert.deepEqual(workerReads, { deadlineMs: 120_000, maxWaiting: 0 });
  assert.deepEqual(standaloneReads, { deadlineMs: 120_000 });
  for (const limits of [{ deadlineMs: 0 }, { deadlineMs: 600_001 }, { deadlineMs: 1, maxWaiting: -1 }, {}]) {
    assert.throws(() => makeReads(limits as ReadLimits), JSON.stringify(limits));
  }
});

test('reads take turns, and one past the queue limit is refused without starting', () => timed(Effect.gen(function* () {
  const reads = makeReads({ deadlineMs: 1000, maxWaiting: 1 });
  const events: string[] = [];
  const gate = yield* Deferred.make();
  const read = (name: string) => reads.exclusive(Effect.gen(function* () {
    events.push(name);
    yield* Deferred.await(gate);
  }));
  const first = yield* Effect.forkChild(read('first'), { startImmediately: true });
  const second = yield* Effect.forkChild(read('second'), { startImmediately: true });
  const refused = yield* Effect.flip(read('third'));
  assert.ok(refused instanceof ReaderBusy);
  assert.deepEqual(events, ['first']);
  // A cancelled waiter gives up its place without disturbing the active read.
  yield* Fiber.interrupt(second);
  const next = yield* Effect.forkChild(read('next'), { startImmediately: true });
  yield* Deferred.succeed(gate, undefined);
  yield* Fiber.join(first);
  yield* Fiber.join(next);
  assert.deepEqual(events, ['first', 'next']);
})));

test('time spent waiting counts against the deadline, and cleanup keeps the reader busy', () => timed(Effect.gen(function* () {
  const reads = makeReads({ deadlineMs: 100 });
  const events: string[] = [];
  const active = Effect.never.pipe(Effect.onInterrupt(() =>
    Effect.andThen(Effect.sleep(50), Effect.sync(() => events.push('settled')))));
  const first = yield* Effect.forkChild(reads.exclusive(active), { startImmediately: true });
  const late = yield* Effect.forkChild(Effect.flip(reads.within('late', reads.exclusive(Effect.sync(() => events.push('late'))))),
    { startImmediately: true });
  yield* TestClock.adjust(100);
  assert.deepEqual(deadlineState(yield* Fiber.join(late)),
    { state: 'deadline-exceeded', stage: 'late', budgetMs: 100, elapsedMs: 100 });

  const stopping = yield* Effect.forkChild(Fiber.interrupt(first), { startImmediately: true });
  const next = yield* Effect.forkChild(reads.exclusive(Effect.sync(() => events.push('next'))), { startImmediately: true });
  yield* TestClock.adjust(49);
  assert.deepEqual(events, []);
  yield* TestClock.adjust(1);
  yield* Fiber.join(next);
  yield* Fiber.join(stopping);
  assert.deepEqual(events, ['settled', 'next']);
})));

for (const [name, limits] of [['default', undefined], ['configured', { deadlineMs: 300_000, maxWaiting: 0 }]] as const) {
  test(`the hosted worker cancels and closes its engine at the ${name} read deadline, then answers the next read`, async t => {
    const { api, hold, project } = await fixture(t);
    const worker = createWorker(project, api, undefined, limits);
    t.onTestFinished(() => worker.close());
    await worker.ready;
    const started = hold();
    const { deadlineMs } = limits ?? workerReads;
    await timed(Effect.gen(function* () {
      const read = yield* Effect.forkChild(Effect.exit(worker.readWithin({ worktreePath: null, input })));
      yield* Effect.promise(() => started);
      // An overlapping read is refused rather than queued.
      assert.deepEqual(yield* worker.readWithin({ worktreePath: null, input }), { state: 'unavailable', cause: 'timeout', retryable: true });
      yield* TestClock.adjust(deadlineMs - 1);
      assert.deepEqual(api.log, ['index']);
      yield* TestClock.adjust(1);
      const exit = yield* Fiber.join(read);
      assert.ok(Exit.isFailure(exit));
      const [reason] = exit.cause.reasons;
      assert.ok(reason && Cause.isFailReason(reason));
      const { error } = reason;
      assert.deepEqual(deadlineState(error), { state: 'deadline-exceeded', stage: 'read', budgetMs: deadlineMs, elapsedMs: deadlineMs });
    }));
    assert.deepEqual(api.log, ['index', 'cancel', 'close']);
    api.hold = false;
    const answer = await worker.query({ worktreePath: null, input });
    const { state } = Schema.decodeUnknownSync(Schema.Struct({ state: Schema.String }))(answer);
    assert.equal(state, 'ready');
  });
}

test('a room that runs out of time says so', async t => {
  const { api, hold, project } = await fixture(t);
  api.catalog = () => ({ revision: 'fixture', languages: [{ name: 'rust', extensions: ['rs'] }, { name: 'typescript', extensions: ['ts'] }] });
  const worker = createWorker(project, api);
  t.onTestFinished(() => worker.close());
  await worker.ready;
  const environmentId = 'slow';
  const { checkoutId, head } = Schema.decodeUnknownSync(Survey)(await worker.query({
    worktreePath: null, input: { survey: { environmentId, directory: '', offset: 0, branches: false } },
  }));
  const ask = { worktreePath: null, input: { worldPlaces: { environmentId, checkoutId, head, path: input.path } } };
  const late = { state: 'unavailable', cause: 'timeout', retryable: true };
  const started = hold();
  const first = worker.query(ask);
  await started;
  assert.deepEqual(await worker.query(ask), late, 'the reader is still busy with an earlier room');
  api.release();
  await first;
  const { CodeEngine } = api;
  rs.spyOn(CodeEngine.prototype, 'index').mockImplementation(async () => {
    throw new Error('code engine job exceeded its 30 second work budget');
  });
  assert.deepEqual(await worker.query(ask), late);
});

test('a standalone deadline above the worker default is not cut short, and later reads wait', async t => {
  const { root, adapter, api, hold, project } = await fixture(t);
  const { checkoutId } = await Effect.runPromise(checkoutIdentity(root));
  const reads = makeReads({ ...standaloneReads, deadlineMs: 300_000 });
  const started = hold();
  await timed(Effect.scoped(Effect.gen(function* () {
    const use = yield* openStandaloneQuerySession({ root, reads, open: () => Effect.map(
      acquireQueryReader(() => queryReader(createReader(project, adapter)), () => new Error('unavailable')),
      query => ({ checkoutId, query })) });
    const ask = () => reads.within('query', use(({ query }) => query(input)));
    const first = yield* Effect.forkChild(ask());
    yield* Effect.promise(() => started);
    const second = yield* Effect.forkChild(ask(), { startImmediately: true });
    yield* TestClock.adjust(299_999);
    assert.deepEqual(api.log, ['index']);
    api.hold = false;
    api.release();
    assert.equal(((yield* Fiber.join(first)) as { state: string }).state, 'ready');
    assert.deepEqual([((yield* Fiber.join(second)) as { reused: boolean }).reused, api.log], [true, ['index']]);
  })));
});

test('a reader that fails to open is closed before the next try, and one that opens is kept', async () => {
  const log: string[] = [];
  let opened = 0;
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const reader = yield* openRetained(Effect.gen(function* () {
      const id = ++opened;
      yield* acquireReader(Effect.sync(() => { log.push('open ' + id); return { ready: Promise.resolve(), close: async () => { log.push('close ' + id); } }; }));
      if (id === 1) return yield* Effect.fail('slow');
      if (id === 2) return yield* Effect.never;
      return id;
    }));
    assert.deepEqual(log, []);
    assert.equal(yield* Effect.flip(reader), 'slow');
    assert.deepEqual(log, ['open 1', 'close 1']);
    const stopped = yield* Effect.forkChild(reader, { startImmediately: true });
    yield* Fiber.interrupt(stopped);
    assert.deepEqual(log.slice(2), ['open 2', 'close 2']);
    assert.deepEqual([yield* reader, yield* reader], [3, 3]);
    assert.deepEqual(log.slice(4), ['open 3']);
  })));
  assert.deepEqual(log.slice(4), ['open 3', 'close 3']);
});

test('an idle session frees its index, and the next query opens a new reader', async t => {
  const { root, adapter, api, project } = await fixture(t);
  const { checkoutId } = await Effect.runPromise(checkoutIdentity(root));
  const reads = makeReads(standaloneReads);
  const idle = Duration.toMillis(readerIdleTime);
  const freed = ['index', 'cancel', 'close'];
  await timed(Effect.scoped(Effect.gen(function* () {
    const use = yield* openStandaloneQuerySession({ root, reads, open: () => Effect.map(
      acquireQueryReader(() => queryReader(createReader(project, adapter)), () => new Error('unavailable')),
      query => ({ checkoutId, query })) });
    const ask = use(({ query }) => query(input));
    assert.equal(((yield* ask) as { state: string }).state, 'ready');
    // A query restarts the idle time.
    yield* TestClock.adjust(idle - 1);
    assert.equal(((yield* ask) as { reused: boolean }).reused, true);
    yield* TestClock.adjust(idle - 1);
    assert.deepEqual(api.log, ['index']);
    yield* TestClock.adjust(1);
    assert.deepEqual(api.log, freed);
    assert.equal(((yield* ask) as { state: string }).state, 'ready');
    assert.deepEqual(api.log, [...freed, 'index']);
  })));
  assert.deepEqual(api.log, [...freed, ...freed]);
});
