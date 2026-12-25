// T3 runs the workers of all projects in its main thread, so their first scans have to take turns.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FeatureEvidenceError, FeatureProjectEvidence } from '@t3tools/plugin-api/feature-evidence';
import { FeatureProjectStorage, FeatureProjectStorageError, FeatureProjectStorageWriter } from '@t3tools/plugin-api/feature-project-storage';
import { FeatureProjectWorker } from '@t3tools/plugin-api/feature-project-workers';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as TestClock from 'effect/testing/TestClock';
import { collection } from '../src/release.ts';
import { synchronize } from '../src/server.ts';

const unavailable = Effect.fail(new FeatureEvidenceError({ reason: 'unavailable' }));

test('one project scans at a time, and none waits for one that fails or hangs', { skip: !process.env.T3_ROOT, timeout: 60_000 }, async () => {
  const scanning = new Set(), finished = [], reads = [];
  let most = 0;
  /** A project of three threads whose reads do what `behave` says for each attempt. */
  const project = (projectId, behave) => {
    let revision = 0, attempts = 0;
    const environmentId = 'environment';
    const worktrees = () => Effect.sync(() => {
      scanning.add(projectId);
      most = Math.max(most, scanning.size);
      return { items: ['a', 'b', 'c'].map(name => ({ threadId: `${projectId}-${name}`, archived: false })), complete: true, nextThreadId: null };
    });
    const evidence = {
      readChanges: () => Effect.succeed({ items: [], cursor: 'now', watermark: 1, completeness: 'resync-required' }),
      awaitChange: () => Effect.never,
      // A thread that left the project ends its read at once. Only the order matters here.
      thread: id => Effect.suspend(() => {
        reads.push(id);
        return Effect.andThen(Effect.sleep('10 millis'), behave(attempts++) ?? Effect.fail(new FeatureEvidenceError({ reason: 'invalid-scope' })));
      }).pipe(Effect.onExit(() => Effect.sync(() => { if (behave.leaves?.(attempts)) scanning.delete(projectId); }))),
    };
    const storage = {
      read: (local, key) => local === collection.localId ? Effect.succeed({ record: null, revision }) :
        Effect.fail(new FeatureProjectStorageError({ reason: 'invalid-record' })),
      list: () => Effect.fail(new FeatureProjectStorageError({ reason: 'invalid-record' })),
    };
    const writer = { commit: (local, { changes }) => Effect.sync(() => {
      if (changes.some(({ value }) => value?.type === 'checkpoint' && value.cursor === 'now')) {
        finished.push(projectId);
        scanning.delete(projectId);
      }
      return { revision: ++revision };
    }) };
    return synchronize.pipe(
      Effect.provideService(FeatureProjectWorker, { project: { environmentId, projectId }, cache: { revision: 'cache' }, generation: 'g', worktrees }),
      Effect.provideService(FeatureProjectEvidence, evidence),
      Effect.provideService(FeatureProjectStorage, storage),
      Effect.provideService(FeatureProjectStorageWriter, writer));
  };
  const hangs = Object.assign(attempt => attempt < 3 ? Effect.never : undefined, { leaves: attempts => attempts === 3 });
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const running = [];
    for (const [id, behave] of [['hangs', hangs], ['fails', attempt => attempt === 0 ? unavailable : undefined], ['one', () => {}], ['two', () => {}]])
      running.push(yield* Effect.forkChild(project(id, behave)));
    for (let step = 0; step < 400 && finished.length < 4; step++) yield* TestClock.adjust('1 second');
    yield* Fiber.interruptAll(running);
  })).pipe(Effect.provide(TestClock.layer())));
  assert.equal(most, 1, 'two projects scanned at once');
  assert.deepEqual([...finished].sort(), ['fails', 'hangs', 'one', 'two']);
  // The project that hangs gives up its turn and gets another one behind the others.
  assert.equal(finished.at(-1), 'hangs');
  assert.ok(reads.filter(id => id.startsWith('hangs')).length > 3);
});
