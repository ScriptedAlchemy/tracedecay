import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test, rs } from '@rstest/core';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Schema from 'effect/Schema';
import * as TestClock from 'effect/testing/TestClock';
import { createReader } from '../../engine.ts';
import { DeadlineExceeded, InvocationDeadline, layerInvocationDeadline } from '../../src/core/deadline.ts';
import { ProjectCodeQueryResult } from '../../src/core/projectCode.ts';
import { loadNativeEngine, type NativeEngine } from '../nativeFixture.ts';
import { nativeAddon } from '../engineResources.mjs';

afterEach(() => { rs.restoreAllMocks(); });

const missingAddon = !process.env.TRACEDECAY_ENGINE_ADDON && !existsSync(nativeAddon);

test.skipIf(missingAddon)('a 1 ms deadline cancels and closes the native reader during indexing', { timeout: 15_000 }, async t => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'td-invocation-deadline-'));
  t.onTestFinished(() => rm(workspaceRoot, { recursive: true, force: true }));
  const root = await realpath(workspaceRoot);
  execFileSync('git', ['init', '-q', '--template=', root], {
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  await writeFile(join(root, 'target.ts'), 'export function deadlineTarget() { return 1; }\n');
  await Promise.all(Array.from({ length: 16 }, (_, file) => {
    const source = Array.from({ length: 96 }, (_, row) =>
      'export function f_' + file + '_' + row + '() { return ' + row + '; }\n').join('');
    return writeFile(join(root, 'sample-' + file + '.ts'), source);
  }));

  const CodeEngine = loadNativeEngine(nativeAddon);
  const originalIndex = CodeEngine.prototype.index;
  const originalCancel = CodeEngine.prototype.cancel;
  const query = { projectCode: { operation: 'symbols', filePath: 'target.ts', name: 'deadlineTarget' } };
  const { promise: indexing, resolve: started } = Promise.withResolvers<void>();
  let engine: NativeEngine | undefined;
  let nativeIndex: ReturnType<NativeEngine['index']> | undefined;
  let cancelAccepted: boolean | undefined;
  let reader: ReturnType<typeof createReader> | undefined;
  let pendingQuery: Promise<unknown> | undefined;

  const index = rs.spyOn(CodeEngine.prototype, 'index').mockImplementation(function (this: NativeEngine, ...args) {
    const job = originalIndex.apply(this, args);
    nativeIndex = job;
    job.catch(() => {});
    engine = this;
    // Advance logical time only after the actual native job starts.
    started();
    return job;
  });
  const cancel = rs.spyOn(CodeEngine.prototype, 'cancel').mockImplementation(function (this: NativeEngine) {
    const accepted = originalCancel.call(this);
    if (this === engine) cancelAccepted = accepted;
    return accepted;
  });

  const open = Effect.acquireRelease(
    Effect.sync(() => createReader({ workspaceRoot: root, projectId: 'deadline-test' }, nativeAddon)),
    current => Effect.promise(() => current.close()),
  );
  const read = Effect.scoped(Effect.gen(function* () {
    const current = yield* open;
    yield* Effect.promise(() => current.ready);
    return yield* Effect.tryPromise(() => {
      reader = current;
      pendingQuery = current.query(null, query);
      return pendingQuery;
    });
  }));
  const invoke = Effect.flatMap(InvocationDeadline, deadline => deadline.within('index', read));
  const expire = Effect.gen(function* () {
    const attempt = yield* Effect.forkChild(Effect.flip(invoke));
    yield* Effect.raceFirst(Effect.promise(() => indexing), Effect.flatMap(Fiber.await(attempt), exit =>
      Effect.die(new Error('Reader exited before native indexing started', { cause: exit }))));
    yield* TestClock.adjust(1);
    return yield* Fiber.join(attempt);
  });
  const expired = await Effect.runPromise(expire.pipe(
    Effect.provide(layerInvocationDeadline(1)),
    Effect.provide(TestClock.layer()),
  ), { signal: t.signal });
  assert.ok(expired instanceof DeadlineExceeded);
  assert.equal(expired.stage, 'index');
  assert.equal(expired.budgetMs, 1);
  assert.equal(cancelAccepted, true, 'the native index job accepted cancellation');
  assert.ok(engine);
  assert.ok(nativeIndex);
  assert.ok(pendingQuery);
  assert.ok(reader);
  const cancelledEngine = engine;
  assert.throws(() => cancelledEngine.facts(), { code: 'Closing' });
  await assert.rejects(nativeIndex, { code: 'Cancelled' });
  await assert.rejects(pendingQuery);
  await assert.rejects(reader.query(null, query), { name: 'AbortError' });
  index.mockRestore();
  cancel.mockRestore();

  const result = await Effect.runPromise(invoke.pipe(Effect.provide(layerInvocationDeadline(10_000))), {
    signal: t.signal,
  });
  const answer = Schema.decodeUnknownSync(ProjectCodeQueryResult)(result);
  assert.equal(answer.index.state, 'partial');
  assert.ok(answer.nodes.some(node => node.name === 'deadlineTarget'));
});
