import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from '@rstest/core';
import { FeatureGenerationError } from '@t3tools/plugin-api/feature-generation';
import { MessageId, RunId, TextGenerationError, ThreadId, TurnItemId } from '@t3tools/contracts';
import * as DateTime from 'effect/DateTime';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import * as Queue from 'effect/Queue';
import { jsonDigest } from '../../src/core/digest.ts';
import { isQueued } from '../../src/lcm/projectSummaries.ts';
import { drainGeneration } from '../generationFixture.mjs';
import { citationKey, type Source } from '../../src/lcm/turnEvidence.ts';
import * as selection from '../../src/lcm/turnSelection.ts';
import { exchange } from '../summaryExchange.mjs';
import { identity } from '../../src/schema.ts';
import {
  conversationSummariesScreen, deleteProjectSummaries, prepareProjectSummary, writeProjectSummary,
} from '../../src/lcm/projectDefinition.ts';
import { longAnswer, longQuestion, messagesOf, model, projectSummaryHost, scripted, setSummaries, shown } from '../projectSummaryFixture.mjs';

const hostTest = test.skipIf(!process.env.T3_ROOT);
const options = { timeout: 60_000 };
type App = Awaited<ReturnType<typeof projectSummaryHost>>;
type ScriptAnswer = App['script']['answer'];

const failing = (code?: FeatureGenerationError['code']): ScriptAnswer => request => request.beforeDispatch.pipe(Effect.andThen(Effect.fail(new TextGenerationError({
  operation: 'generateFeature', detail: 'scripted failure', ...(code && { cause: new FeatureGenerationError({ code, retryable: false }) }),
}))));
const published = (app: App) => app.stored().flatMap(({ value }) =>
  'status' in value && value.status === 'published' ? [value.runId] : []).sort();
const record = (app: App, runId: string) => app.stored().map(({ value }) => value)
  .filter(value => 'runId' in value).find(value => value.runId === runId);
function recordField(row: NonNullable<ReturnType<typeof record>>, field: 'sentBy' | 'reason' | 'leftOut'): unknown {
  return Reflect.get(row, field);
}

const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function ready<Result extends { state: string }>(result: Result): Extract<Result, { state: 'ready' }> {
  assert.equal(result.state, 'ready');
  return result as Extract<Result, { state: 'ready' }>;
}

function present<Value>(value: Value | null | undefined): Value {
  assert.ok(value != null);
  return value;
}

function cut(message: ReturnType<typeof messagesOf>[number] | undefined) {
  assert.ok(message && 'opening' in message);
  return message;
}

type Offer = Extract<Effect.Success<ReturnType<App['handoff']>>[number], { coveredItemIds: readonly string[] }>;
function offeredSummary(offer: Effect.Success<ReturnType<App['handoff']>>[number] | undefined): Offer {
  assert.ok(offer && 'coveredItemIds' in offer);
  return offer;
}

const stopReason = (app: App) => Effect.map(app.settings, result => ready(result).settings?.stopped?.reason);

hostTest('an earlier turn can be summarized again without changing retired project records', options, async t => {
  const projectId = 'saved-records';
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-summaries-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const first = await projectSummaryHost(t, projectId, { root });
  await first.run(Effect.gen(function* () {
    yield* first.start('a');
    yield* first.say('a', 1);
    yield* first.settle;
  }));

  const db = new DatabaseSync(join(root, 'host.sqlite'));
  try {
    for (const [id, value] of [
      ['summaries', { runId: 'a-1', text: 'Retired thread summary' }],
      ['decision-review-receipts', { attempt: 'old-attempt', outcome: 'dispatched' }],
    ] as const) {
      db.prepare('INSERT INTO plugin_project_collections VALUES (?,?,?,?,?,?,?)')
        .run(identity.pluginId, id, projectId, 1, 1, 1, '[]');
      db.prepare('INSERT INTO plugin_project_records VALUES (?,?,?,?,?,?)')
        .run(identity.pluginId, id, projectId, 'a'.repeat(64), 1, JSON.stringify(value));
    }
    const retired = () => db.prepare(`SELECT * FROM plugin_project_collections JOIN plugin_project_records
      USING (plugin_id, collection_id, project_id)
      WHERE collection_id IN ('summaries', 'decision-review-receipts') ORDER BY collection_id`).all();
    const before = retired();
    assert.equal(before.length, 2);
    const app = await projectSummaryHost(t, projectId, { root });
    await app.run(Effect.gen(function* () {
      const empty = ready(yield* app.search('a'));
      assert.deepEqual(empty.summaries, []);
      assert.deepEqual(empty.generation, { state: 'off' });
      yield* app.on();
      yield* app.summarizeEarlier('a', ready(yield* app.earlier('a')));
      yield* app.settle;
      assert.deepEqual(published(app), ['a-1']);
      assert.equal(ready(yield* app.search('a')).summaries.length, 1);
    }));
    assert.deepEqual(retired(), before);
  } finally { db.close(); }
});

hostTest('nothing runs until the user turns summaries on: 100 changes read no thread and call no model', options, async t => {
  const app = await projectSummaryHost(t, 'project-off');
  await app.run(Effect.gen(function* () {
    yield* app.start('a', 'b');
    assert.equal(ready(yield* app.settings).settings, null, 'no choice is stored by an installation');
    let tasks = 0;
    for (let ordinal = 1; ordinal <= 25; ordinal++) for (const id of ['a', 'b']) {
      yield* app.say(id, ordinal);
      tasks += yield* app.settle;
    }
    // Each turn is two writes, so this is 100 changes. T3 wakes one task after each turn, as it did before.
    assert.equal(tasks, 50);
    assert.deepEqual(app.reads, []);
    assert.deepEqual(app.requests, []);
    assert.deepEqual(app.stored(), []);
    // The same holds after summaries were on and are off again.
    yield* app.on();
    yield* app.off;
    for (let ordinal = 26; ordinal <= 50; ordinal++) for (const id of ['a', 'b']) yield* app.say(id, ordinal);
    yield* app.settle;
    assert.deepEqual([app.reads, app.requests], [[], []]);
    assert.deepEqual(yield* app.earlier('a'), { state: 'off' });
  }));
});

hostTest('turning summaries on needs a model and starts with new turns only', options, async t => {
  const app = await projectSummaryHost(t, 'project-on');
  await app.run(Effect.gen(function* () {
    yield* app.start('a', 'b');
    for (const ordinal of [1, 2, 3]) yield* app.say('a', ordinal);
    const refused = yield* Effect.exit(app.command(app.project, 'set-project-summaries', { expectedSavedBy: null, enabled: true, hourlyLimit: 20 }));
    assert.equal(refused._tag, 'Failure');
    assert.equal(ready(yield* app.settings).settings, null);

    yield* app.on();
    // T3 had not told the plugin about the three finished turns yet. They are still not new.
    yield* app.settle;
    assert.deepEqual([app.requests, published(app)], [[], []]);
    yield* app.say('a', 4);
    yield* app.settle;
    assert.deepEqual(published(app), ['a-4']);
    assert.equal(app.requests.length, 1);
    assert.deepEqual(present(app.requests[0]).modelSelection, model);
    assert.deepEqual(messagesOf(present(app.requests[0])), [{ number: 1, role: 'user', text: longQuestion }, { number: 2, role: 'assistant', text: longAnswer }]);

    // The amount is known before anything starts, and only the named turns run.
    const earlier = ready(yield* app.earlier('a'));
    assert.deepEqual([earlier.total, earlier.turns.map(({ ordinal }) => ordinal)], [3, [3, 2, 1]]);
    assert.equal(app.requests.length, 1);
    yield* app.summarizeEarlier('a', { ...earlier, turns: earlier.turns.slice(0, 2) });
    yield* app.settle;
    assert.deepEqual(published(app), ['a-2', 'a-3', 'a-4']);
    assert.equal(app.requests.length, 3);
    assert.equal(ready(yield* app.earlier('a')).total, 1);
    const stale = yield* Effect.exit(app.summarizeEarlier('a', { optIn: earlier.optIn + 1, turns: earlier.turns }));
    assert.equal(stale._tag, 'Failure', 'a request made for an earlier choice is refused');

    const { settings: _settings, models, ...status } = ready(yield* app.settings);
    assert.deepEqual(present(models).map(({ instanceId, model }) => ({ instanceId, model })), [model]);
    assert.equal(typeof status.medianMs, 'number');
    assert.deepEqual({ ...status, medianMs: 0 }, { state: 'ready', sentLastHour: 3, calls: 3, medianMs: 0, skipped: 0, saved: 3, orphans: [] });
    // Only references are stored. The messages stay with T3.
    assert.doesNotMatch(JSON.stringify(app.stored()), /Which store should/);
  }));
});

hostTest('an unavailable model read preserves summary settings without listing eligible models', options, async t => {
  const app = await projectSummaryHost(t, 'project-no-model-read', { modelLists: false });
  await app.run(Effect.gen(function* () {
    yield* app.start('a');
    const report = ready(yield* app.settings);
    assert.equal(report.models, null);
    assert.equal(report.settings, null);
    assert.deepEqual(app.requests, []);
  }));
});

hostTest('turning summaries off stops every request, including turns that wait', options, async t => {
  const held = Deferred.makeUnsafe<void>();
  const release = Deferred.makeUnsafe<void>();
  const app = await projectSummaryHost(t, 'project-stop', { answer: request => request.beforeDispatch.pipe(
    Effect.andThen(Deferred.succeed(held, undefined)), Effect.andThen(Deferred.await(release)), Effect.andThen(scripted()({ ...request, beforeDispatch: Effect.void }))) });
  await app.run(Effect.gen(function* () {
    yield* app.start('a', 'b');
    yield* app.on();
    yield* app.say('a', 1);
    yield* app.say('b', 1);
    const worker = yield* Effect.forkChild(app.settle);
    yield* Deferred.await(held);
    yield* app.off;
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(worker);
    yield* app.say('a', 2);
    yield* app.settle;
    assert.equal(app.requests.length, 1, 'the request that was already sent is the last one');
    assert.equal(present(ready(yield* app.settings).settings).enabled, false);
    // Turning it on again does not bring back what waited.
    yield* app.on();
    yield* app.settle;
    assert.equal(app.requests.length, 1);
  }));
});

hostTest('earlier turns run only under the choice they were asked for', options, async t => {
  const app = await projectSummaryHost(t, 'project-earlier-choice');
  await app.run(Effect.gen(function* () {
    yield* app.start('a');
    yield* app.say('a', 1);
    yield* app.on();
    yield* app.settle;
    yield* app.summarizeEarlier('a', ready(yield* app.earlier('a')));
    yield* app.off;
    yield* app.on();
    app.reads.length = 0;
    assert.equal(yield* app.settle, 1);
    assert.deepEqual([app.reads, app.requests, published(app)], [[], [], []]);
    // Asked for again under the new choice, the turn runs.
    yield* app.summarizeEarlier('a', ready(yield* app.earlier('a')));
    yield* app.settle;
    assert.deepEqual(published(app), ['a-1']);
  }));
});

hostTest('earlier turns that cannot be summarized make room for older ones', options, async t => {
  const app = await projectSummaryHost(t, 'project-ineligible');
  const tooLong = 'PRIVATE ' + 'The ledger was checked again. '.repeat(900);
  const ask = Effect.gen(function* () {
    const earlier = ready(yield* app.earlier('a'));
    app.reads.length = 0;
    if (earlier.turns.length) yield* app.summarizeEarlier('a', earlier);
    yield* app.settle;
    return [earlier.total, earlier.turns.map(({ ordinal }) => ordinal)];
  });
  await app.run(Effect.gen(function* () {
    yield* app.start('a', 'b');
    yield* app.say('a', 1);
    for (let ordinal = 2; ordinal <= 9; ordinal++) yield* app.say('a', ordinal, { answer: tooLong });
    yield* app.say('b', 1);
    yield* app.on();
    yield* app.settle;
    assert.deepEqual(yield* ask, [9, [9, 8, 7, 6, 5, 4, 3, 2]]);
    assert.deepEqual([app.requests, published(app)], [[], []]);
    assert.deepEqual(yield* ask, [1, [1]]);
    assert.deepEqual([app.requests.length, published(app)], [1, ['a-1']]);
    assert.deepEqual(yield* ask, [0, []]);
    assert.deepEqual(app.reads, []);
    assert.equal(ready(yield* app.earlier('b')).total, 1);
    assert.doesNotMatch(JSON.stringify([app.stored(), app.requests.map(({ prompt }) => prompt)]), /PRIVATE|checked again/);

    // An earlier answer cannot stand in for a final answer that may not be sent.
    yield* app.say('a', 10, { replies: [{ text: longAnswer }, { text: tooLong }] });
    yield* app.settle;
    assert.deepEqual([ready(yield* app.earlier('a')).total, app.requests.length], [0, 1]);

    yield* app.off;
    assert.deepEqual(yield* app.earlier('a'), { state: 'off' });
    // Another choice looks at the turns again, and still sends nothing for them.
    yield* app.on();
    assert.equal((yield* ask)[0], 9);
    assert.deepEqual(yield* ask, [1, [2]]);
    assert.deepEqual([yield* ask, app.requests.length], [[0, []], 1]);
  }));
});

hostTest('earlier turns that failed or could not be read come after the untried ones, and stay in reach', options, async t => {
  const app = await projectSummaryHost(t, 'project-retryable', { answer: request =>
    request.beforeDispatch.pipe(Effect.as({ statements: [{ text: 'It cites nothing.', sources: [] }] })) });
  const streaming = (turn: ReturnType<typeof exchange>, streaming: boolean) => turn.terminal.filter(({ payload }) => payload.text === longAnswer)
    .map(event => ({ ...event, id: `${event.id}-${streaming}`, payload: { ...event.payload, streaming } }));
  const offered = Effect.map(app.earlier('a'), result => {
    const { total, turns } = ready(result);
    return [total, turns.map(({ ordinal }) => ordinal)];
  });
  const ask = (...ordinals: number[]) => Effect.gen(function* () {
    const earlier = ready(yield* app.earlier('a'));
    yield* app.summarizeEarlier('a', { ...earlier, turns: earlier.turns.filter(({ ordinal }) => ordinals.includes(ordinal)) });
    yield* app.settle;
  });
  await app.run(Effect.gen(function* () {
    yield* app.start('a');
    yield* app.say('a', 1);
    yield* app.say('a', 2);
    const turn = yield* app.say('a', 3, { replies: [{ text: 'Preliminary result.' }, { text: longAnswer }] });
    // T3 has not finished writing the answer.
    yield* app.write(streaming(turn, true));
    yield* app.on();
    yield* app.settle;
    yield* ask(3);
    assert.deepEqual([app.requests, yield* offered], [[], [3, [2, 1, 3]]]);
    yield* ask(2);
    assert.deepEqual([present(record(app, 'a-2')).status, yield* offered], ['skipped', [3, [1, 3, 2]]]);
    yield* app.write(streaming(turn, false));
    app.script.answer = scripted();
    yield* ask(1, 2, 3);
    assert.deepEqual([published(app), yield* offered], [['a-1', 'a-2', 'a-3'], [0, []]]);
  }));
});

hostTest('terminal and manual preparations wait for a write to commit without claiming an attempt', options, async t => {
  const app = await projectSummaryHost(t, 'project-queue');
  const held = Deferred.makeUnsafe<void>();
  const release = Deferred.makeUnsafe<void>();
  const write = await drainGeneration(Layer.empty, 1, () =>
    Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))));
  await app.run(Effect.gen(function* () {
    yield* app.start('a', 'b');
    yield* app.say('a', 1);
    yield* app.settle;
    yield* app.on();
    const earlier = ready(yield* app.earlier('a'));
    yield* app.say('a', 2);
    assert.equal(yield* app.drain, 1);
    app.starts.length = 0;
    const worker = yield* Effect.forkChild(write);
    yield* Deferred.await(held);
    assert.equal(app.requests.length, 1);
    yield* app.say('a', 3);
    yield* app.summarizeEarlier('a', earlier);
    assert.equal(yield* app.drain, 0);
    yield* app.say('b', 1);
    assert.equal(yield* app.drain, 1);
    assert.deepEqual(app.starts.map(({ thread, task }) => [thread, task]),
      [['a', writeProjectSummary.localId], ['b', prepareProjectSummary.localId]]);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(worker);
    yield* app.settle;
    const turns = app.starts.filter(({ thread }) => thread === 'a');
    const first = turns[0]!.revision;
    assert.deepEqual(turns.map(({ task, attempt, revision }) => [task, attempt, revision - first]), [
      [writeProjectSummary.localId, 1, 0],
      [prepareProjectSummary.localId, 1, 1],
      [prepareProjectSummary.localId, 1, 2],
      [writeProjectSummary.localId, 1, 3],
      [writeProjectSummary.localId, 1, 4],
    ]);
    assert.deepEqual(published(app), ['a-1', 'a-2', 'a-3', 'b-1']);
    assert.equal(app.requests.length, 4);
  }));
});

hostTest('a waiting turn can be started unless a task is on its way to it', options, async t => {
  const app = await projectSummaryHost(t, 'project-waiting');
  const offered = (thread: string) => Effect.map(app.earlier(thread), result => ready(result).turns.map(({ ordinal }) => ordinal));
  await app.run(Effect.gen(function* () {
    yield* app.start('a', 'b');
    yield* app.on({ hourlyLimit: 1 });
    for (const ordinal of [1, 2]) { yield* app.say('a', ordinal); yield* app.settle; }
    assert.deepEqual([published(app), present(record(app, 'a-2')).status], [['a-1'], 'prepared']);
    assert.deepEqual(yield* offered('a'), [2], 'the hour is full and the thread is quiet');
    yield* app.on({ hourlyLimit: 50 });
    yield* app.summarizeEarlier('a', ready(yield* app.earlier('a')));
    yield* app.settle;
    assert.deepEqual(published(app), ['a-1', 'a-2']);

    // Its request is about to be sent, so it is not offered. Another choice drops that request.
    yield* app.say('a', 3);
    assert.equal(yield* app.drain, 1);
    assert.equal(present(record(app, 'a-3')).status, 'prepared');
    assert.deepEqual(yield* offered('a'), []);
    yield* app.off;
    yield* app.on({ hourlyLimit: 50 });
    assert.deepEqual(yield* offered('a'), [3]);
    yield* app.settle;
    assert.deepEqual([yield* offered('a'), published(app)], [[3], ['a-1', 'a-2']]);

    // A failure in one thread stops the project while another thread's request is still queued.
    yield* app.say('b', 1);
    yield* app.say('a', 4);
    assert.equal(yield* app.drain, 1);
    assert.equal(yield* app.drain, 1);
    app.script.answer = failing();
    yield* app.settle;
    assert.deepEqual([yield* stopReason(app), present(record(app, 'a-4')).status], ['request-refused', 'prepared']);
    app.script.answer = scripted();
    yield* app.on({ hourlyLimit: 50 });
    assert.deepEqual(yield* offered('a'), [4, 3]);
    yield* app.summarizeEarlier('a', ready(yield* app.earlier('a')));
    yield* app.settle;
    assert.deepEqual(published(app), ['a-1', 'a-2', 'a-3', 'a-4']);
    assert.deepEqual(yield* offered('a'), []);
  }));
  // A task that failed for good cannot remove its own mark.
  assert.deepEqual([isQueued({ id: 'x' }, 0), isQueued({ id: 'x', queuedAt: 0 }, 1_000), isQueued({ id: 'x', queuedAt: 0 }, 3_600_000)], [false, true, false]);
});

hostTest('the hourly limit holds the rest back until the thread goes on', options, async t => {
  const app = await projectSummaryHost(t, 'project-limit');
  await app.run(Effect.gen(function* () {
    yield* app.start('a');
    yield* app.on({ hourlyLimit: 2 });
    for (const ordinal of [1, 2, 3, 4]) { yield* app.say('a', ordinal); yield* app.settle; }
    assert.equal(app.requests.length, 2);
    assert.deepEqual([ready(yield* app.settings).sentLastHour, yield* stopReason(app)], [2, undefined], 'a full hour is not a failure');
    // The same model with a higher limit goes on with the turns that wait, after the next turn.
    yield* app.on({ hourlyLimit: 10 });
    assert.equal(yield* app.settle, 0);
    yield* app.say('a', 5);
    yield* app.settle;
    assert.deepEqual(published(app), ['a-1', 'a-2', 'a-3', 'a-4', 'a-5']);
    assert.equal(app.requests.length, 5);
  }));
});

hostTest('a restart continues a prepared turn once and never repeats a request that was sent', options, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-summaries-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const sent = Deferred.makeUnsafe<void>();
  // Each host.run is one server process: its stores are opened again from the same database.
  const first = await projectSummaryHost(t, 'project-restart', { root, answer: request => request.beforeDispatch.pipe(
    Effect.andThen(Deferred.succeed(sent, undefined)), Effect.andThen(Effect.never)) });
  await first.run(Effect.gen(function* () {
    yield* first.start('a', 'b');
    yield* first.on();
    yield* first.say('a', 1);
    yield* Effect.forkChild(first.settle);
    yield* Deferred.await(sent);
    yield* first.say('b', 1);
  }));
  assert.equal(present(record(first, 'a-1')).status, 'prepared');
  assert.ok(recordField(present(record(first, 'a-1')), 'sentBy'), 'the request is on record before it is sent');

  const second = await projectSummaryHost(t, 'project-restart', { root });
  await second.run(Effect.gen(function* () {
    yield* second.recover;
    yield* second.settle;
    assert.deepEqual(published(second), ['b-1'], 'the turn that finished before the restart is summarized');
    assert.equal(second.requests.length, 1);
    assert.deepEqual([present(record(second, 'a-1')).status, recordField(present(record(second, 'a-1')), 'reason')], ['skipped', 'no-answer']);
    assert.equal(ready(yield* second.settings).skipped, 1);
    yield* second.settle;
    assert.equal(second.requests.length, 1);
  }));
});

hostTest('a request T3 refuses just before sending because the thread changed is tried once more, then waits', options, async t => {
  const app = await projectSummaryHost(t, 'project-thread-moved');
  await app.run(Effect.gen(function* () {
    yield* app.start('a');
    yield* app.on();
    let renames = 0;
    let renaming = 1;
    // A new thread gets its title while its first summary is on its way out. The test's own fiber writes it.
    const asks = yield* Queue.unbounded<Deferred.Deferred<void>>();
    yield* Effect.forkChild(Effect.forever(Effect.gen(function* () {
      const renamed = yield* Queue.take(asks);
      const row = yield* (yield* app.host.Projection.ProjectionStoreV2).getThread('a');
      const at = yield* DateTime.now;
      renames++;
      yield* app.write([{ id: `rename-a-${renames}`, type: 'thread.metadata-updated', threadId: 'a', occurredAt: at,
        payload: { ...row, title: `Title ${renames}`, updatedAt: at } }]);
      yield* Deferred.succeed(renamed, undefined);
    })));
    app.script.afterPluginAdmission = Effect.suspend(() => {
      if (renaming-- <= 0) return Effect.void;
      const renamed = Deferred.makeUnsafe<void>();
      return Queue.offer(asks, renamed).pipe(Effect.andThen(Deferred.await(renamed)));
    });
    yield* app.say('a', 1);
    yield* app.settle;
    assert.equal(renames, 1);
    assert.deepEqual(published(app), ['a-1'], 'the first turn keeps its summary');
    assert.equal(app.requests.length, 2, 'T3 refused one request before sending it and answered the next');
    assert.equal(ready(yield* app.settings).sentLastHour, 1, 'the refused request does not count against the hourly limit');

    // A thread that keeps changing gets one more request, then the turn waits without being skipped.
    renaming = Infinity;
    yield* app.say('a', 2);
    yield* app.settle;
    assert.equal(renames, 3);
    assert.equal(app.requests.length, 4);
    assert.deepEqual([published(app), present(record(app, 'a-2')).status], [['a-1'], 'prepared']);
    assert.equal(ready(yield* app.settings).sentLastHour, 1);
    renaming = 0;
    yield* app.say('a', 3);
    yield* app.settle;
    assert.deepEqual(published(app), ['a-1', 'a-2', 'a-3']);
  }));
});

for (const resave of [false, true]) {
  hostTest(`a lost request after restart counts only against its original save (resave=${resave})`, options, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-lost-summary-')));
    t.onTestFinished(() => rm(root, { recursive: true, force: true }));
    const sent = Deferred.makeUnsafe<void>();
    const first = await projectSummaryHost(t, 'lost-summary', { root, answer: request => request.beforeDispatch.pipe(
      Effect.andThen(Deferred.succeed(sent, undefined)), Effect.andThen(Effect.never)) });
    await first.run(Effect.gen(function* () {
      yield* first.start('a');
      yield* first.on();
      yield* first.say('a', 1);
      yield* Effect.forkChild(first.settle);
      yield* Deferred.await(sent);
    }));

    let decisionTime: string | undefined;
    const second = await projectSummaryHost(t, 'lost-summary', { root, settingsLogicalTime: () => decisionTime });
    await second.run(Effect.gen(function* () {
      if (resave) {
        const before = present(ready(yield* second.settings).settings);
        decisionTime = before.changedAt;
        yield* setSummaries(second.host, second.project.projectId, { enabled: true, modelSelection: yield* second.choice });
        const after = present(ready(yield* second.settings).settings);
        assert.equal(after.changedAt, before.changedAt);
        assert.equal(after.optIn, before.optIn);
        assert.notEqual(after.savedBy, before.savedBy);
      }
      yield* second.recover;
      yield* second.settle;
      assert.equal(second.requests.length, 0);
      const turn = present(record(second, 'a-1'));
      assert.deepEqual([turn.status, recordField(turn, 'reason')], ['skipped', 'no-answer']);
      const usage = second.stored().map(({ value }) => value).find(value => 'failedInRow' in value);
      assert.equal(usage?.failedInRow, resave ? 0 : 1);
    }));
  });
}

hostTest('two workers never send two requests at once, and each turn is sent once', options, async t => {
  let active = 0;
  let most = 0;
  const app = await projectSummaryHost(t, 'project-workers', { answer: request => request.beforeDispatch.pipe(
    Effect.andThen(Effect.sync(() => { most = Math.max(most, ++active); })), Effect.andThen(Effect.sleep('150 millis')),
    Effect.andThen(scripted()({ ...request, beforeDispatch: Effect.void })), Effect.ensuring(Effect.sync(() => { active--; }))) });
  await app.run(Effect.gen(function* () {
    const threads = ['a', 'b', 'c', 'd'];
    yield* app.start(...threads);
    yield* app.on();
    for (const id of threads) yield* app.say(id, 1);
    yield* Effect.all([app.settle, app.settle], { concurrency: 2 });
    yield* app.settle;
    assert.deepEqual(published(app), ['a-1', 'b-1', 'c-1', 'd-1']);
    assert.equal(app.requests.length, 4);
    assert.equal(most, 1);
  }));
});

hostTest('a deleted or archived thread gets no summary, and its saved text is withheld', options, async t => {
  const app = await projectSummaryHost(t, 'project-ended');
  await app.run(Effect.gen(function* () {
    yield* app.start('a', 'b', 'c');
    yield* app.on();
    for (const id of ['a', 'b', 'c']) yield* app.say(id, 1);
    yield* app.settle;
    const ids = Object.fromEntries(ready(yield* app.search('c')).summaries.map(({ threadId, id }) => [threadId, id]));
    assert.deepEqual(Object.keys(ids).sort(), ['a', 'b', 'c']);
    yield* app.say('a', 2);
    yield* app.say('b', 2);
    yield* app.end('a', 'archived');
    yield* app.end('b', 'deleted');
    yield* app.settle;
    assert.equal(app.requests.length, 3);
    const { summaries, hidden } = ready(yield* app.search('c'));
    assert.deepEqual([summaries.map(({ threadId }) => threadId), hidden], [['c'], 2]);
    for (const id of ['a', 'b']) assert.deepEqual(yield* app.read('c', { id: present(ids[id]) }), { state: 'source-changed' });
    // Only the deleted thread's summary is offered for removal. An archived thread can come back.
    const { orphans } = ready(yield* app.settings);
    assert.deepEqual(orphans, [ids.b]);
    yield* app.command(app.project, deleteProjectSummaries.localId, {
      screenId: conversationSummariesScreen.localId, parameters: { projectId: app.project.projectId, ids: orphans.join(',') },
    }, { version: deleteProjectSummaries.version, confirmed: true });
    assert.equal(record(app, 'b-1'), undefined);
    assert.equal(present(record(app, 'a-1')).status, 'published');
    assert.deepEqual(ready(yield* app.settings).orphans, []);
  }));
});

hostTest('a provider failure or a refusal by T3 stops everything until the user goes on', options, async t => {
  const app = await projectSummaryHost(t, 'project-stops');
  await app.run(Effect.gen(function* () {
    yield* app.start('a');
    yield* app.on();
    app.script.answer = failing();
    yield* app.say('a', 1);
    yield* app.settle;
    assert.equal(yield* stopReason(app), 'request-refused');
    yield* app.say('a', 2);
    yield* app.settle;
    assert.equal(app.requests.length, 1, 'nothing is sent after a stop');
    assert.deepEqual(yield* app.earlier('a'), { state: 'off' });

    app.script.answer = scripted();
    yield* app.on();
    yield* app.modelUse({ enabled: false });
    yield* app.say('a', 3);
    yield* app.settle;
    assert.equal(yield* stopReason(app), 'model-use-off');
    const stopped = ready(yield* app.search('a'));
    assert.deepEqual(stopped.generation, { state: 'stopped', ...ready(yield* app.settings).settings?.stopped, instanceId: model.instanceId });
    assert.equal(app.requests.length, 1, 'reading status never starts a model');
    yield* app.modelUse({ enabled: true, dailyCallLimit: 1 });
    yield* app.on();
    yield* app.say('a', 4);
    yield* app.settle;
    assert.equal(yield* stopReason(app), 'daily-limit');
    assert.deepEqual(published(app), []);
    // A refused request was not sent, so its turns wait and go on with the next one.
    yield* app.modelUse({ enabled: true, dailyCallLimit: 50 });
    yield* app.on();
    yield* app.say('a', 5);
    yield* app.settle;
    assert.deepEqual(published(app), ['a-3', 'a-4', 'a-5']);
    assert.equal(ready(yield* app.earlier('a')).total, 2, 'the failed turn and the one that ended during the stop can be asked for');

    // A model that T3 no longer offers is never replaced by another one.
    const current = yield* app.choice;
    yield* app.on({ modelSelection: { ...current, model: 'gone' } });
    const before = app.requests.length;
    yield* app.say('a', 6);
    yield* app.settle;
    assert.equal(yield* stopReason(app), 'model-not-listed');
    const saved = ready(yield* app.search('a'));
    assert.equal(saved.generation.state, 'stopped');
    assert.equal(saved.summaries.length, 3, 'previous summaries stay readable during a stop');
    assert.equal(app.requests.length, before);
  }));
});

hostTest('a dispatched timeout never repeats a prompt that is already short', options, async t => {
  const app = await projectSummaryHost(t, 'project-short-timeout', { answer: failing('deadline') });
  await app.run(Effect.gen(function* () {
    yield* app.start('a');
    yield* app.on();
    yield* app.say('a', 1, { question: 'Where is the note?', answer: 'In the ledger.' });
    yield* app.settle;
    assert.equal(app.requests.length, 1);
    assert.equal(ready(yield* app.settings).calls, 1);
    assert.equal(recordField(present(record(app, 'a-1')), 'reason'), 'too-slow');
  }));
});

hostTest('a slow request is tried once more with half the text, then skipped, and three in a row stop everything', options, async t => {
  const app = await projectSummaryHost(t, 'project-slow', { answer: failing('deadline') });
  await app.run(Effect.gen(function* () {
    yield* app.start('a');
    yield* app.on();
    yield* app.say('a', 1);
    yield* app.settle;
    const [whole, half] = app.requests.map(request => bytesOf(messagesOf(request)));
    assert.equal(app.requests.length, 2);
    assert.ok(present(whole) > 1_400 && present(half) <= 1_000 && present(half) > 900, `${half} of ${whole} bytes`);
    assert.deepEqual([present(record(app, 'a-1')).status, recordField(present(record(app, 'a-1')), 'reason')], ['skipped', 'too-slow']);
    assert.deepEqual([ready(yield* app.settings).skipped, yield* stopReason(app)], [1, undefined]);

    // A success in between starts the count again.
    app.script.answer = scripted();
    yield* app.say('a', 2);
    yield* app.settle;
    app.script.answer = failing('deadline');
    for (const ordinal of [3, 4]) { yield* app.say('a', ordinal); yield* app.settle; }
    assert.equal(yield* stopReason(app), undefined);
    yield* app.say('a', 5);
    yield* app.settle;
    assert.equal(yield* stopReason(app), 'too-slow');
    const sent = app.requests.length;
    yield* app.say('a', 6);
    yield* app.settle;
    assert.equal(app.requests.length, sent);
    assert.equal(ready(yield* app.settings).calls, sent, 'every request is measured');
  }));
});

hostTest('a long answer keeps the open question at its end, in the first request and in the shorter one', options, async t => {
  const question = 'Review the invented Marmalade migration. ' + 'The harness replayed a batch of the schema 🌱. '.repeat(60);
  const start = 'Decision: Marmalade keeps integer cents. ';
  const end = ' Open question: whether refunds need a separate table.';
  const answer = start + 'The harness replayed a batch of the dry run 🌱. '.repeat(200) + end;
  const answers = [failing('deadline'), scripted('Refunds may need a separate table.')];
  const app = await projectSummaryHost(t, 'project-long-answer', { answer: request => present(answers.shift())(request) });
  await app.run(Effect.gen(function* () {
    yield* app.start('a');
    yield* app.on();
    yield* app.say('a', 1, { question, answer });
    yield* app.settle;
    assert.equal(app.requests.length, 2);
    let limit = 8_000;
    for (const request of app.requests) {
      assert.ok(request.prompt.includes(end), 'the open question is sent');
      const messages = messagesOf(request);
      const { opening, omittedCharacters, closing } = cut(messages[1]);
      assert.ok(opening.startsWith(start) && closing.endsWith(end));
      assert.equal(opening + answer.slice(opening.length, opening.length + omittedCharacters) + closing, answer);
      assert.ok(omittedCharacters > 0 && bytesOf(messages) <= limit, `${bytesOf(messages)} bytes`);
      limit = bytesOf(messages) / 2 + 2;
    }
    // The saved ranges are those of the request that was answered, and a changed message still hides the text.
    const id = present(ready(yield* app.search('a')).summaries[0]).id;
    const sent = cut(messagesOf(present(app.requests[1]))[1]);
    const read = ready(yield* app.read('a', { id, source: 1, maxChars: 16_000 }));
    assert.deepEqual(present(read.sources[1]).omitted, { start: sent.opening.length, end: answer.length - sent.closing.length });
    assert.deepEqual(read.originals.filter(({ source }) => source === 2).map(({ offset, text }) => [offset, text]),
      [[0, sent.opening], [present(present(read.sources[1]).omitted).end, sent.closing]]);
    // A message the model saw in part cannot be replaced by the summary.
    assert.ok(!(yield* app.handoff('a', ['a-1-assistant-item'])).some(offer => offeredSummary(offer).coveredItemIds.includes('a-1-assistant-item')));
    const turn = yield* app.say('a', 2);
    yield* app.write([{ ...turn.edited, id: 'edit-long', runId: 'a-1', payload: { ...turn.edited.payload, id: 'a-1-assistant', runId: 'a-1', role: 'assistant', text: answer.replace('batch', 'BATCH') } }]);
    assert.deepEqual(yield* app.read('a', { id }), { state: 'source-changed' });
  }));
});

test('a cut stays inside the byte limit and never splits a character', () => {
  const { halveSummarySources, promptMessage, selectSummarySources, visibleParts } = selection;
  const source = (role: Source['citation']['role'], ordinal: number, text: string): Source => {
    const fields = { messageId: MessageId.make('m' + ordinal), itemId: TurnItemId.make('i' + ordinal), runId: RunId.make('r'), nodeId: null, ordinal, role, digest: jsonDigest(text), end: text.length };
    return { citation: { key: citationKey(fields), ...fields }, text };
  };
  const long = '🌱"é漢\n'.repeat(900);
  const all = [source('user', 1, long), source('user', 2, 'Use cents.'), source('agent', 3, long), source('assistant', 4, 'a' + long)];
  for (let budget = 2_000; budget < 2_040; budget++) {
    const selected = present(selectSummarySources(all, budget));
    for (const sources of [selected, halveSummarySources(selected)]) {
      const limit = sources === selected ? budget : budget / 2;
      assert.ok(bytesOf(sources.map((item, index) => promptMessage(item, index + 1))) <= limit + 1);
      for (const { citation: { key, ...fields }, text } of sources) {
        const parts = visibleParts({ citation: { key, ...fields }, text });
        assert.equal(key, citationKey(fields));
        assert.ok(parts.every(part => part.text.isWellFormed() && text.startsWith(part.text, part.offset)));
        assert.equal(present(parts.at(-1)).offset + present(parts.at(-1)).text.length, text.length);
      }
    }
  }
  // There is nothing to gain from cutting short messages.
  const short = [source('user', 1, 'Cents?'), source('assistant', 2, 'Yes. Open: refunds.')];
  assert.deepEqual(halveSummarySources(short), short);
});

hostTest('the model is told how many messages were left out', options, async t => {
  const app = await projectSummaryHost(t, 'project-left-out', { answer: failing('deadline') });
  await app.run(Effect.gen(function* () {
    yield* app.start('a');
    yield* app.on();
    yield* app.say('a', 1, { replies: [{ text: 'The replay of one batch went well. '.repeat(300).trim() }, { text: 'Use cents. '.repeat(100).trim() }, { text: longAnswer }] });
    yield* app.settle;
    assert.deepEqual(app.requests.map(request => messagesOf(request).length), [3, 2]);
    assert.match(present(app.requests[0]).prompt, /1 more message was left out between/);
    assert.match(present(app.requests[1]).prompt, /2 more messages were left out between/);
    assert.equal(recordField(present(record(app, 'a-1')), 'leftOut'), undefined);
  }));
});

hostTest('a tool-heavy turn publishes the same messages without reading tool bodies', options, async t => {
  const app = await projectSummaryHost(t, 'project-tool-heavy');
  await app.run(Effect.gen(function* () {
    yield* app.start('a');
    yield* app.on();
    yield* app.say('a', 1);
    yield* app.settle;
    app.itemReads.length = 0;
    yield* app.say('a', 2, { extraItems: Array.from({ length: 511 }, (_, index) => index % 2
      ? { type: 'command_execution', input: 'private', output: 'private', exitCode: 0 }
      : { type: 'reasoning', text: 'private', streaming: false }) });
    yield* app.settle;
    assert.deepEqual(published(app), ['a-1', 'a-2']);
    assert.deepEqual(messagesOf(present(app.requests[1])), messagesOf(present(app.requests[0])));
    assert.deepEqual([...new Set(app.itemReads)].sort(), ['a-2-assistant-item', 'a-2-user-item']);

    app.itemReads.length = 0;
    yield* app.say('a', 3, { extraItems: Array.from({ length: 511 }, (_, index) => ({
      type: 'assistant_message', messageId: 'progress-' + index, phase: 'commentary', text: 'progress', streaming: false,
    })) });
    yield* app.settle;
    assert.equal(present(record(app, 'a-3')).status, 'ineligible');
    assert.deepEqual(app.itemReads, []);

    const changed = yield* app.say('a', 4);
    assert.equal(yield* app.drain, 1);
    assert.equal(present(record(app, 'a-4')).status, 'prepared');
    yield* app.write([changed.edited]);
    yield* app.settle;
    assert.deepEqual(published(app), ['a-1', 'a-2']);
    assert.equal(app.requests.length, 2);
  }));
});

hostTest('messages that may not be sent count as left out, and tool output and progress do not', options, async t => {
  const app = await projectSummaryHost(t, 'project-left-out-excluded');
  await app.run(Effect.gen(function* () {
    yield* app.start('a');
    yield* app.on();
    yield* app.say('a', 1, { replies: [{ text: 'PRIVATE ' + 'The replay went well. '.repeat(1_200) }, { text: 'PRIVATE data:text/plain,secret' },
      { text: 'PRIVATE progress', phase: 'commentary' }, { text: ' ' }, { text: longAnswer }],
    extraItems: [{ type: 'command_execution', ordinal: 3, input: 'PRIVATE command', output: 'PRIVATE output', exitCode: 0 }] });
    yield* app.settle;
    const { prompt } = present(app.requests[0]);
    assert.match(prompt, /2 more messages were left out between/);
    assert.doesNotMatch(prompt, /PRIVATE/);
    assert.equal(messagesOf({ prompt }).length, 2);
  }));
});

hostTest('a request that timed out before it was sent is tried again with all of the text', options, async t => {
  const early = () => Effect.fail(new TextGenerationError({ operation: 'generateFeature', detail: 'slow start', cause: new FeatureGenerationError({ code: 'deadline', retryable: false }) }));
  const answers: ScriptAnswer[] = [];
  const app = await projectSummaryHost(t, 'project-slow-start', { answer: request => present(answers.shift())(request) });
  const lengths = () => app.requests.splice(0).map(request => shown(present(messagesOf(request)[0])).length);
  const whole = longQuestion.length;
  await app.run(Effect.gen(function* () {
    yield* app.start('a');
    yield* app.on();
    const turn = (ordinal: number, ...script: ScriptAnswer[]) => Effect.gen(function* () {
      answers.push(...script);
      yield* app.say('a', ordinal);
      yield* app.settle;
      assert.equal(answers.length, 0);
      return [lengths(), present(record(app, 'a-' + ordinal)).status, ready(yield* app.settings).sentLastHour] as const;
    });
    assert.deepEqual(yield* turn(1, early, scripted()), [[whole, whole], 'published', 1]);
    // At most two requests are paid for, however often the start is slow.
    const [[first, second, half, again], ...outcome] = yield* turn(2, early, failing('deadline'), early, failing('deadline'));
    assert.deepEqual([first, second, again, ...outcome], [whole, whole, half, 'skipped', 3]);
    assert.ok(present(half) < whole);
    // A start that is always too slow ends as well, without a paid request.
    assert.deepEqual(yield* turn(3, early, early), [[whole, whole], 'skipped', 3]);
    assert.equal(recordField(present(record(app, 'a-3')), 'reason'), 'too-slow');
    assert.equal(ready(yield* app.settings).calls, 3, 'only sent requests are measured');
  }));
});

hostTest('unusable answers are skipped, and an answer may only cite messages it was given', options, async t => {
  const answers = [{ statements: [] }, { statements: [{ text: 'Partly invented.', sources: [1, 9] }] }, { nonsense: true }];
  const app = await projectSummaryHost(t, 'project-answers', { answer: request => request.beforeDispatch.pipe(Effect.as(answers.shift())) });
  await app.run(Effect.gen(function* () {
    yield* app.start('a');
    yield* app.on();
    for (const ordinal of [1, 2, 3]) { yield* app.say('a', ordinal); yield* app.settle; }
    assert.deepEqual([published(app), yield* stopReason(app), app.requests.length], [[], 'bad-answers', 3]);
  }));
});

hostTest('agents in any thread search, list, read and expand to the original text', options, async t => {
  const app = await projectSummaryHost(t, 'project-read');
  await app.run(Effect.gen(function* () {
    yield* app.start('a', 'b');
    yield* app.on();
    const long = '🌱 The migration plan has many steps.\r\n'.repeat(400);
    app.script.answer = scripted('The billing ledger moves to Postgres.');
    yield* app.say('a', 1, { answer: long });
    yield* app.settle;
    app.script.answer = scripted('The village harbour gets a lighthouse.');
    yield* app.say('b', 1);
    yield* app.settle;
    const sent = app.requests.length;

    const all = ready(yield* app.search('b'));
    assert.deepEqual(all.summaries.map(({ threadId, turn }) => [threadId, turn]), [['b', 1], ['a', 1]], 'newest first');
    assert.deepEqual(all.generation, { state: 'enabled' });
    assert.deepEqual([all.enabled, all.coverage, all.hidden, all.next], [true, 'complete', 0, null]);
    const found = ready(yield* app.search('b', { query: 'LEDGER postgres' }));
    assert.deepEqual(found.summaries.map(({ excerpt }) => excerpt), ['The billing ledger moves to Postgres.']);
    assert.deepEqual(ready(yield* app.search('b', { query: 'ledger lighthouse' })).summaries, [], 'every word must match');
    assert.deepEqual(ready(yield* app.search('b', { threadId: 'b' })).summaries.length, 1);
    const first = ready(yield* app.search('b', { limit: 1 }));
    const cursor = present(first.next);
    assert.equal(cursor.offset, 1);
    assert.deepEqual(present(ready(yield* app.search('b', { limit: 1, cursor })).summaries[0]).threadId, 'a');

    const { id } = present(found.summaries[0]);
    const described = ready(yield* app.read('b', { id }));
    assert.deepEqual(described.statements, [{ text: 'The billing ledger moves to Postgres.', sources: [1, 2] }]);
    assert.deepEqual([described.originals, described.next, described.model], [[], null, 'local-flash / small-model']);
    assert.deepEqual(described.sources.map(({ role, whole }) => [role, whole]), [['user', true], ['assistant', false]]);
    // Follow the pages to the end. Together they are the exact text the model was given.
    const texts = ['', ''];
    let next: typeof described.next = { source: 1, offset: 0 };
    for (let pages = 0; next; pages++) {
      assert.ok(pages < 40);
      const page: typeof described = ready(yield* app.read('b', { id, ...next, maxChars: 701 }));
      for (const { source, offset, text } of page.originals) {
        const { omitted } = present(described.sources[source - 1]);
        const read = present(texts[source - 1]).length;
        assert.equal(offset, omitted && read >= omitted.start ? read + omitted.end - omitted.start : read);
        texts[source - 1] = present(texts[source - 1]) + text;
      }
      next = page.next;
    }
    assert.equal(texts[0], longQuestion);
    const { omitted: gap, characters } = present(described.sources[1]);
    const omitted = present(gap);
    assert.equal(texts[1], long.slice(0, omitted.start) + long.slice(omitted.end));
    assert.equal(characters, texts[1].length);
    // An offset inside the gap goes on where the model did.
    assert.equal(present(ready(yield* app.read('b', { id, source: 2, offset: omitted.start + 5, maxChars: 50 })).originals[0]).offset, omitted.end);
    assert.ok(texts[1].length > 5_000 && texts[1].isWellFormed());
    assert.equal(app.requests.length, sent, 'reading never starts a model');

    yield* app.off;
    app.reads.length = 0;
    assert.equal(ready(yield* app.settings).saved, 2);
    const disabled = ready(yield* app.search('b'));
    assert.deepEqual(disabled.generation, { state: 'paused' });
    assert.deepEqual([disabled.enabled, disabled.summaries], [false, []]);
    assert.deepEqual(yield* app.read('b', { id, source: 1 }), { state: 'off' });
    assert.deepEqual(yield* app.read('b', { threadId: ThreadId.make('a'), runId: RunId.make('a-1') }), { state: 'off' });
    assert.deepEqual(yield* app.earlier('a'), { state: 'off' });
    assert.deepEqual(yield* app.handoff('a', ['a-1-user-item', 'a-1-assistant-item']), []);
    assert.deepEqual([app.reads, app.requests.length], [[], sent]);

    // Turning summaries back on restores access, subject to the same source checks.
    yield* app.on();
    assert.deepEqual(ready(yield* app.read('b', { id })).statements, described.statements);
    const turn = yield* app.say('b', 2);
    yield* app.write([{ ...turn.edited, id: 'edit-b', runId: 'b-1', payload: { ...turn.edited.payload, id: 'b-1-user', runId: 'b-1' } }]);
    const after = ready(yield* app.search('a'));
    assert.deepEqual([after.summaries.map(({ threadId }) => threadId), after.hidden], [['a'], 1]);
    assert.deepEqual(yield* app.read('a', { id: 'f'.repeat(64) }), { state: 'not-found' });
  }));
});

hostTest('every message with text counts, and nothing but text is sent', options, async t => {
  const app = await projectSummaryHost(t, 'project-sources');
  await app.run(Effect.gen(function* () {
    yield* app.start('a');
    yield* app.on();
    const image = { type: 'image', id: 'PRIVATE-image', name: 'PRIVATE.png', mimeType: 'image/png', sizeBytes: 1 };
    const withFiles = (turn: ReturnType<typeof exchange>) => [...turn.terminal, ...['message', 'turn-item'].map(type => {
      const event = present(turn.terminal.find(event => event.type === type + '.updated'));
      return { ...event, id: event.id + '-files', payload: { ...event.payload, attachments: [image] } };
    })];
    yield* app.say('a', 1, { extraItems: [
      { type: 'command_execution', input: 'PRIVATE command', output: 'PRIVATE output', exitCode: 0 },
      { type: 'reasoning', text: 'PRIVATE reasoning', streaming: false },
    ], replies: [{ text: 'PRIVATE progress', phase: 'commentary' }, { text: longAnswer }] });
    // Agents, the command line and schedules start turns too. The model is told that no person typed this.
    yield* app.say('a', 2, { input: { createdBy: 'agent', creationSource: 'mcp', senderThreadId: 'elsewhere', text: longQuestion } });
    const turn = exchange('a', 3, yield* DateTime.now, { runId: 'a-3', input: { text: longQuestion }, replies: [{ text: longAnswer }] });
    yield* app.write([turn.started]);
    yield* app.write(withFiles(turn));
    yield* app.settle;
    assert.deepEqual(published(app), ['a-1', 'a-2', 'a-3']);
    const roles = Object.fromEntries(app.requests.map((request, index) => [index, messagesOf(request).map(({ role }) => role).join()]));
    assert.deepEqual(Object.values(roles).sort(), ['agent,assistant', 'user,assistant', 'user,assistant']);
    assert.doesNotMatch(app.requests.map(({ prompt }) => prompt).join(), /PRIVATE/);
    // The summary cannot stand for the image, so a handoff keeps that message.
    const [offer] = yield* app.handoff('a', ['a-3-user-item', 'a-3-assistant-item']);
    assert.deepEqual(offeredSummary(offer).coveredItemIds, ['a-3-assistant-item']);
  }));
});

hostTest('T3 receives handoff summaries only while they are on, and quickly', options, async t => {
  const app = await projectSummaryHost(t, 'project-handoff');
  const items = (...turns: string[]) => turns.flatMap(turn => [turn + '-user-item', turn + '-assistant-item']);
  await app.run(Effect.gen(function* () {
    yield* app.start('a', 'parent');
    assert.deepEqual(yield* app.handoff('a', items('a-1')), [], 'off offers nothing and reports no missing plugin');
    yield* app.on();
    for (const ordinal of [1, 2, 3]) { yield* app.say('a', ordinal); yield* app.settle; }
    yield* app.say('parent', 1);
    yield* app.settle;
    const sent = app.requests.length;
    const wanted = items('a-1', 'a-3', 'parent-1');
    const began = performance.now();
    const offers = yield* app.handoff('a', wanted, ['a', 'parent']);
    const took = performance.now() - began;
    assert.ok(took < 1_000, `the handoff waited ${Math.round(took)} ms`);
    assert.deepEqual(offers.map(offer => [...offeredSummary(offer).coveredItemIds].sort()).sort(), [items('a-1'), items('a-3'), items('parent-1')].map(ids => ids.sort()).sort());
    assert.match(offeredSummary(offers[0]).text, /summarized by small-model/);
    assert.equal(yield* offeredSummary(offers[0]).isCurrent, true);
    // T3 asked for one message of this turn, so the summary may only stand for that one.
    assert.deepEqual((yield* app.handoff('a', ['a-2-user-item'])).map(offer => offeredSummary(offer).coveredItemIds), [['a-2-user-item']]);
    yield* app.off;
    assert.deepEqual(yield* app.handoff('a', wanted, ['a', 'parent']), []);
    assert.equal(app.requests.length, sent);
  }));
});

hostTest('a context restart asks twice and gets the same summaries', options, async t => {
  const app = await projectSummaryHost(t, 'project-restart-handoff');
  const items = (...turns: string[]) => turns.flatMap(turn => [turn + '-user-item', turn + '-assistant-item']);
  const answer = (offers: Effect.Success<ReturnType<App['handoff']>>) => offers.map(offer => {
    const { text, coveredItemIds } = offeredSummary(offer);
    return { text, coveredItemIds };
  });
  await app.run(Effect.gen(function* () {
    yield* app.start('a', 'parent');
    yield* app.on();
    for (const [thread, ordinal] of [['a', 1], ['a', 2], ['parent', 1]] as const) { yield* app.say(thread, ordinal); yield* app.settle; }
    yield* app.say('a', 3);
    const wanted = items('a-1', 'a-2', 'a-3', 'parent-1');
    const ask = Effect.suspend(() => Effect.map(app.handoff('a', wanted, ['a', 'parent']), answer));
    const sent = app.requests.length;
    const first = yield* ask;
    assert.equal(first.length, 3);
    assert.equal(app.requests.length, sent, 'an answer calls no model');

    // Between the two questions another summary is saved, and the machine gets slower than the first answer may take.
    yield* app.settle;
    assert.deepEqual(published(app), ['a-1', 'a-2', 'a-3', 'parent-1']);
    app.script.handoffReadMs = 1_100;
    const after = app.requests.length;
    assert.deepEqual(yield* ask, first);
    assert.equal(app.requests.length, after);
    app.script.handoffReadMs = 0;
    assert.deepEqual(yield* ask, first);
    // Other messages are another question.
    assert.equal((yield* app.handoff('a', items('a-3'))).length, 1);

    // An archived or deleted thread takes only its own summary away.
    for (const how of ['archived', 'deleted']) {
      yield* app.end('parent', how);
      const covered = (yield* ask).flatMap(({ coveredItemIds }) => coveredItemIds);
      assert.ok(items('a-1', 'a-2').every(id => covered.includes(id)), how);
      assert.ok(!covered.some(id => id.startsWith('parent')), how);
    }
  }));
});
