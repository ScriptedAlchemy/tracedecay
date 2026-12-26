import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import { test as rstest } from '@rstest/core';
import * as Cause from 'effect/Cause';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Runtime from 'effect/Runtime';
import { runCli, UsageError } from '../../src/core/exitStatus.ts';

// A run that never settles fails its test instead of stalling the suite.
const test = (name: string, body: () => Promise<void>) => rstest(name, { timeout: 5_000 }, body);

// A stream that records what it accepted. `hold` delays each write callback
// until released, so a test can observe whether runCli waited for it.
type SinkOptions = { fail?: string; hold?: boolean };
function sink({ fail, hold }: SinkOptions = {}) {
  const chunks: string[] = [];
  const pending: (() => void)[] = [];
  const stream = new Writable({
    write(chunk, _encoding, done) {
      if (fail) return done(Object.assign(new Error(fail), { code: fail }));
      chunks.push(String(chunk));
      if (hold) pending.push(done); else done();
    },
  });
  return { stream, text: () => chunks.join(''), release: () => pending.splice(0).forEach(done => done()) };
}

function cli(program: Effect.Effect<unknown, unknown>, options?: { stdout?: SinkOptions }) {
  const stdout = sink(options?.stdout);
  const stderr = sink();
  const signals = new EventEmitter();
  const exit = runCli(program, { stdout: stdout.stream, stderr: stderr.stream, signals });
  return { exit, stdout, stderr, signals };
}

const lines = (text: string) => text.split('\n').filter(Boolean).map((line): unknown => JSON.parse(line));

test('a success prints its value as one JSON line and exits 0', async () => {
  const run = cli(Effect.succeed({ ok: true, items: [1, 2] }));
  assert.equal(await run.exit, 0);
  assert.equal(run.stdout.text(), '{"ok":true,"items":[1,2]}\n');
  assert.equal(run.stderr.text(), '');
});

test('a typed storage failure exits 1 with its reason as the state', async () => {
  const run = cli(Effect.fail({ _tag: 'FeatureProjectStorageError', reason: 'conflict' }));
  assert.equal(await run.exit, 1);
  assert.equal(run.stdout.text(), '{"state":"conflict"}\n');
  assert.equal(run.stderr.text(), '');
});

test('Effect error exit codes stay out of the JSON response', async () => {
  const error = Object.assign(new Error('retry later'), { reason: 'busy', [Runtime.errorExitCode]: 75 });
  const run = cli(Effect.fail(error));
  assert.equal(await run.exit, 75);
  assert.equal(run.stdout.text(), '{"state":"busy"}\n');
});

test('JSON evidence cannot turn a failure into a successful exit', async () => {
  const run = cli(Effect.fail({ reason: 'stale', changed: ['a.ts'], [Runtime.errorExitCode]: 0 }));
  assert.equal(await run.exit, 1);
  assert.equal(run.stdout.text(), '{"state":"stale","changed":["a.ts"]}\n');
});

test('a deadline failure exits 1 with its stage and timing, even if it also has a reason', async () => {
  const error = { _tag: 'DeadlineExceeded', stage: 'index', budgetMs: 50, elapsedMs: 72, reason: 'other' };
  const run = cli(Effect.fail(error));
  assert.equal(await run.exit, 1);
  assert.deepEqual(lines(run.stdout.text()), [{ state: 'deadline-exceeded', stage: 'index', budgetMs: 50, elapsedMs: 72 }]);
});

test('a usage error exits 2 with its message on stderr and nothing on stdout', async () => {
  const run = cli(Effect.fail(new UsageError({ message: 'Usage: tracedecay <checkout>' })));
  assert.equal(await run.exit, 2);
  assert.equal(run.stdout.text(), '');
  assert.equal(run.stderr.text(), 'Usage: tracedecay <checkout>\n');
});

test('a defect exits 70 and keeps its stack off stdout', async () => {
  const run = cli(Effect.sync(() => { throw new Error('secret detail'); }));
  assert.equal(await run.exit, 70);
  assert.equal(run.stdout.text(), '{"state":"internal-error"}\n');
  assert.match(run.stderr.text(), /secret detail/);
  assert.match(run.stderr.text(), /\n\s+at /);
});

test('an unrecognized typed failure is an internal error, not a result', async () => {
  const run = cli(Effect.fail(new Error('no reason field')));
  assert.equal(await run.exit, 70);
  assert.equal(run.stdout.text(), '{"state":"internal-error"}\n');
  assert.match(run.stderr.text(), /no reason field/);
});

test('a defect wins over a typed failure in the same cause', async () => {
  const cause = Cause.combine(Cause.fail({ reason: 'stale' }), Cause.die(new Error('release broke')));
  const run = cli(Effect.failCause(cause));
  assert.equal(await run.exit, 70);
  assert.equal(run.stdout.text(), '{"state":"internal-error"}\n');
  assert.match(run.stderr.text(), /release broke/);
});

test('an interruption with no signal is an internal error', async () => {
  const run = cli(Effect.interrupt);
  assert.equal(await run.exit, 70);
  assert.equal(run.stdout.text(), '{"state":"internal-error"}\n');
});

async function acquired(release: () => Effect.Effect<unknown>) {
  const started = Deferred.makeUnsafe<void>();
  const program = Effect.scoped(Effect.acquireRelease(Deferred.succeed(started, undefined), release)
    .pipe(Effect.andThen(Effect.never)));
  const result = cli(program);
  await Effect.runPromise(Deferred.await(started));
  return result;
}

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
  test(`${signal} interrupts the program, runs its finalizers, then exits ${code}`, async () => {
    const order: string[] = [];
    const run = await acquired(() => Effect.sleep('20 millis').pipe(Effect.andThen(Effect.sync(() => order.push('released')))));
    run.signals.emit(signal);
    const exit = await run.exit;
    order.push('exited');
    assert.equal(exit, code);
    assert.deepEqual(order, ['released', 'exited']);
    assert.equal(run.stdout.text(), '{"state":"cancelled"}\n');
    assert.equal(run.stderr.text(), '');
  });
}

test('a second SIGINT during finalization exits 130 without waiting for the finalizer', async () => {
  const releasing = Deferred.makeUnsafe<void>();
  const finish = Deferred.makeUnsafe<void>();
  let released = false;
  const run = await acquired(() => Deferred.succeed(releasing, undefined).pipe(
    Effect.andThen(Deferred.await(finish)), Effect.andThen(Effect.sync(() => { released = true; }))));
  run.signals.emit('SIGINT');
  await Effect.runPromise(Deferred.await(releasing));
  run.signals.emit('SIGINT');
  assert.equal(await run.exit, 130);
  assert.equal(released, false);
  assert.equal(run.stdout.text(), '{"state":"cancelled"}\n');
  Effect.runSync(Deferred.succeed(finish, undefined));
});

test('SIGTERM followed by SIGINT reports the first signal', async () => {
  const run = await acquired(() => Effect.never);
  run.signals.emit('SIGTERM');
  await new Promise(resolve => setImmediate(resolve));
  run.signals.emit('SIGINT');
  assert.equal(await run.exit, 143);
  assert.equal(run.stdout.text(), '{"state":"cancelled"}\n');
});

test('a value completed after a signal is still reported as cancelled', async () => {
  const run = cli(Effect.uninterruptible(Effect.sleep('20 millis').pipe(Effect.as({ ok: true }))));
  run.signals.emit('SIGINT');
  assert.equal(await run.exit, 130);
  assert.equal(run.stdout.text(), '{"state":"cancelled"}\n');
});

test('the exit code is returned only after the stdout write completes', async () => {
  const run = cli(Effect.succeed({ ok: true }), { stdout: { hold: true } });
  let settled = false;
  run.exit.then(() => { settled = true; });
  while (run.stdout.text() === '') await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(settled, false);
  run.stdout.release();
  assert.equal(await run.exit, 0);
});

test('a closed stdout pipe exits quietly with the mapped code', async () => {
  const run = cli(Effect.fail({ reason: 'stale' }), { stdout: { fail: 'EPIPE' } });
  assert.equal(await run.exit, 1);
  assert.equal(run.stderr.text(), '');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(run.stdout.stream.listenerCount('error'), 0);
});

test('any other stdout failure is reported on stderr with the mapped code', async () => {
  const run = cli(Effect.succeed({ ok: true }), { stdout: { fail: 'EIO' } });
  assert.equal(await run.exit, 0);
  assert.match(run.stderr.text(), /stdout: Error: EIO/);
});

test('signal handlers are removed after every outcome', async () => {
  for (const program of [Effect.succeed(1), Effect.fail({ reason: 'stale' }), Effect.die('x')]) {
    const run = cli(program);
    assert.equal(run.signals.listenerCount('SIGINT'), 1);
    assert.equal(run.signals.listenerCount('SIGTERM'), 1);
    await run.exit;
    assert.equal(run.signals.listenerCount('SIGINT'), 0);
    assert.equal(run.signals.listenerCount('SIGTERM'), 0);
  }
  const run = await acquired(() => Effect.never);
  run.signals.emit('SIGINT');
  run.signals.emit('SIGINT');
  await run.exit;
  assert.equal(run.signals.listenerCount('SIGINT'), 0);
  assert.equal(run.signals.listenerCount('SIGTERM'), 0);
});
