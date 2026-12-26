import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FeatureTaskContext } from '@t3tools/plugin-api/feature-domain';
import { FeatureEvidence } from '@t3tools/plugin-api/feature-evidence';
import { FeatureGenerationError } from '@t3tools/plugin-api/feature-generation';
import { FeatureProjectStorage } from '@t3tools/plugin-api/feature-project-storage';
import { TextGenerationError } from '@t3tools/contracts';
import * as DateTime from 'effect/DateTime';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import { isQueued, projectSummaries } from '../src/lcm/projectSummaries.ts';
import { inThreadTurn } from '../src/lcm/threadTurn.ts';
import { citationKey, digest, scopeKey } from '../src/lcm/turnEvidence.ts';
import * as selection from '../src/lcm/turnSelection.ts';
import { serverImports } from './fixtureHost.mjs';
import { exchange } from './summaryExchange.mjs';
import { longAnswer, longQuestion, messagesOf, model, projectSummaryHost, scripted, shown } from './projectSummaryFixture.mjs';

const options = { skip: !process.env.T3_ROOT, timeout: 60_000 };
const failing = code => request => request.beforeDispatch.pipe(Effect.andThen(Effect.fail(new TextGenerationError({
  operation: 'generateFeature', detail: 'scripted failure', ...(code && { cause: new FeatureGenerationError({ code, retryable: false }) }),
}))));
const published = app => app.stored().filter(({ value }) => value.status === 'published').map(({ value }) => value.runId).sort();
const record = (app, runId) => app.stored().find(({ value }) => value.runId === runId)?.value;
const bytesOf = value => Buffer.byteLength(JSON.stringify(value));
const stopReason = app => Effect.map(app.settings, ({ settings }) => settings.stopped?.reason);

test('nothing runs until the user turns summaries on: 100 changes read no thread and call no model', options, async t => {
  const app = await projectSummaryHost(t, 'project-off');
  await app.run(Effect.gen(function* () {
    yield* app.start('a', 'b');
    assert.equal((yield* app.settings).settings, null, 'no choice is stored by an installation');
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

test('turning summaries on needs a model and starts with new turns only', options, async t => {
  const app = await projectSummaryHost(t, 'project-on');
  await app.run(Effect.gen(function* () {
    yield* app.start('a', 'b');
    for (const ordinal of [1, 2, 3]) yield* app.say('a', ordinal);
    const refused = yield* Effect.exit(app.command(app.project, 'set-project-summaries', { enabled: true, hourlyLimit: 20 }));
    assert.equal(refused._tag, 'Failure');
    assert.equal((yield* app.settings).settings, null);

    yield* app.on();
    // T3 had not told the plugin about the three finished turns yet. They are still not new.
    yield* app.settle;
    assert.deepEqual([app.requests, published(app)], [[], []]);
    yield* app.say('a', 4);
    yield* app.settle;
    assert.deepEqual(published(app), ['a-4']);
    assert.equal(app.requests.length, 1);
    assert.deepEqual(app.requests[0].modelSelection, model);
    assert.deepEqual(messagesOf(app.requests[0]), [{ number: 1, role: 'user', text: longQuestion }, { number: 2, role: 'assistant', text: longAnswer }]);

    // The amount is known before anything starts, and only the named turns run.
    const earlier = yield* app.earlier('a');
    assert.deepEqual([earlier.total, earlier.turns.map(({ ordinal }) => ordinal)], [3, [3, 2, 1]]);
    assert.equal(app.requests.length, 1);
    yield* app.summarizeEarlier('a', { ...earlier, turns: earlier.turns.slice(0, 2) });
    yield* app.settle;
    assert.deepEqual(published(app), ['a-2', 'a-3', 'a-4']);
    assert.equal(app.requests.length, 3);
    assert.equal((yield* app.earlier('a')).total, 1);
    const stale = yield* Effect.exit(app.summarizeEarlier('a', { optIn: earlier.optIn + 1, turns: earlier.turns }));
    assert.equal(stale._tag, 'Failure', 'a request made for an earlier choice is refused');

    const { settings: _settings, models, ...status } = yield* app.settings;
    assert.deepEqual(models.map(({ instanceId, model }) => ({ instanceId, model })), [model]);
    assert.equal(typeof status.medianMs, 'number');
    assert.deepEqual({ ...status, medianMs: 0 }, { state: 'ready', sentLastHour: 3, calls: 3, medianMs: 0, skipped: 0, saved: 3, orphans: [] });
    // Only references are stored. The messages stay with T3.
    assert.doesNotMatch(JSON.stringify(app.stored()), /Which store should/);
  }));
});

test('on a T3 that cannot list models the settings say so', options, async t => {
  const app = await projectSummaryHost(t, 'project-old', { modelLists: false });
  await app.run(Effect.gen(function* () {
    yield* app.start('a');
    assert.deepEqual(yield* app.settings, { state: 'unsupported' });
  }));
});

test('turning summaries off stops every request, including turns that wait', options, async t => {
  const held = Deferred.makeUnsafe();
  const release = Deferred.makeUnsafe();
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
    assert.equal((yield* app.settings).settings.enabled, false);
    // Turning it on again does not bring back what waited.
    yield* app.on();
    yield* app.settle;
    assert.equal(app.requests.length, 1);
  }));
});

test('earlier turns run only under the choice they were asked for', options, async t => {
  const app = await projectSummaryHost(t, 'project-earlier-choice');
  await app.run(Effect.gen(function* () {
    yield* app.start('a');
    yield* app.say('a', 1);
    yield* app.on();
    yield* app.settle;
    yield* app.summarizeEarlier('a', yield* app.earlier('a'));
    yield* app.off;
    yield* app.on();
    app.reads.length = 0;
    assert.equal(yield* app.settle, 1);
    assert.deepEqual([app.reads, app.requests, published(app)], [[], [], []]);
    // Asked for again under the new choice, the turn runs.
    yield* app.summarizeEarlier('a', yield* app.earlier('a'));
    yield* app.settle;
    assert.deepEqual(published(app), ['a-1']);
  }));
});

test('earlier turns that cannot be summarized make room for older ones', options, async t => {
  const app = await projectSummaryHost(t, 'project-ineligible');
  const tooLong = 'PRIVATE ' + 'The ledger was checked again. '.repeat(900);
  const ask = Effect.gen(function* () {
    const earlier = yield* app.earlier('a');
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
    assert.deepEqual([app.reads, (yield* app.earlier('b')).total], [[], 1]);
    assert.doesNotMatch(JSON.stringify([app.stored(), app.requests.map(({ prompt }) => prompt)]), /PRIVATE|checked again/);

    // An earlier answer cannot stand in for a final answer that may not be sent.
    yield* app.say('a', 10, { replies: [{ text: longAnswer }, { text: tooLong }] });
    yield* app.settle;
    assert.deepEqual([(yield* app.earlier('a')).total, app.requests.length], [0, 1]);

    yield* app.off;
    assert.deepEqual(yield* app.earlier('a'), { state: 'off' });
    // Another choice looks at the turns again, and still sends nothing for them.
    yield* app.on();
    assert.equal((yield* ask)[0], 9);
    assert.deepEqual(yield* ask, [1, [2]]);
    assert.deepEqual([yield* ask, app.requests.length], [[0, []], 1]);
  }));
});

test('earlier turns that failed or could not be read come after the untried ones, and stay in reach', options, async t => {
  const app = await projectSummaryHost(t, 'project-retryable', { answer: request =>
    request.beforeDispatch.pipe(Effect.as({ statements: [{ text: 'It cites nothing.', sources: [] }] })) });
  const streaming = (turn, streaming) => turn.terminal.filter(({ payload }) => payload.text === longAnswer)
    .map(event => ({ ...event, id: `${event.id}-${streaming}`, payload: { ...event.payload, streaming } }));
  const offered = Effect.map(app.earlier('a'), ({ total, turns }) => [total, turns.map(({ ordinal }) => ordinal)]);
  const ask = (...ordinals) => Effect.gen(function* () {
    const earlier = yield* app.earlier('a');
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
    assert.deepEqual([record(app, 'a-2').status, yield* offered], ['skipped', [3, [1, 3, 2]]]);
    yield* app.write(streaming(turn, false));
    app.script.answer = scripted();
    yield* ask(1, 2, 3);
    assert.deepEqual([published(app), yield* offered], [['a-1', 'a-2', 'a-3'], [0, []]]);
  }));
});

test('a task that waited for its thread uses the settings of that moment', options, async () => {
  const scope = { environmentId: 'env', projectId: 'project', threadId: 'waiting-thread' };
  const on = { enabled: true, modelSelection: { ...model, revision: 'r1' }, hourlyLimit: 20, since: '2026-12-26T00:00:00.000Z', optIn: 1, changedAt: '2026-12-26T00:00:00.000Z' };
  for (const changed of [{ ...on, optIn: 2 }, { ...on, enabled: false }]) {
    let settings = on;
    let reads = 0;
    const read = Effect.suspend(() => { reads++; return Effect.die('no thread may be read'); });
    const other = Deferred.makeUnsafe();
    const [prepare] = projectSummaries.tasks;
    // On its last attempt, a task goes on after the wait instead of starting again.
    const task = prepare.run({ runId: 'run', completedAt: on.since, earlier: 1 }).pipe(
      Effect.provideService(FeatureTaskContext, { claim: { scope, generation: 'g', taskId: 'task', attempt: prepare.maxAttempts }, snapshot: { state: { waiting: [] }, revision: 5 } }),
      Effect.provideService(FeatureProjectStorage, { read: () => Effect.sync(() => ({ revision: 1, record: { value: settings } })) }),
      Effect.provideService(FeatureEvidence, { readWorkspace: read, query: () => read, readRecord: () => read }));
    const plan = await Effect.runPromise(Effect.gen(function* () {
      yield* Effect.forkChild(inThreadTurn({ thread: scopeKey(scope), runId: 'other', activation: 'g', revision: 4, retries: false }, Deferred.await(other)));
      yield* Effect.sleep('20 millis');
      const waiting = yield* Effect.forkChild(task);
      yield* Effect.sleep('20 millis');
      settings = changed;
      yield* Deferred.succeed(other, undefined);
      return yield* Fiber.join(waiting);
    }));
    assert.deepEqual([plan.jobs, plan.state, reads], [[], { waiting: [] }, 0]);
  }
});

test('a waiting turn can be started unless a task is on its way to it', options, async t => {
  const app = await projectSummaryHost(t, 'project-waiting');
  const offered = thread => Effect.map(app.earlier(thread), ({ turns }) => turns.map(({ ordinal }) => ordinal));
  await app.run(Effect.gen(function* () {
    yield* app.start('a', 'b');
    yield* app.on({ hourlyLimit: 1 });
    for (const ordinal of [1, 2]) { yield* app.say('a', ordinal); yield* app.settle; }
    assert.deepEqual([published(app), record(app, 'a-2').status], [['a-1'], 'prepared']);
    assert.deepEqual(yield* offered('a'), [2], 'the hour is full and the thread is quiet');
    yield* app.on({ hourlyLimit: 50 });
    yield* app.summarizeEarlier('a', yield* app.earlier('a'));
    yield* app.settle;
    assert.deepEqual(published(app), ['a-1', 'a-2']);

    // Its request is about to be sent, so it is not offered. Another choice drops that request.
    yield* app.say('a', 3);
    assert.equal(yield* app.drain, 1);
    assert.equal(record(app, 'a-3').status, 'prepared');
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
    assert.deepEqual([yield* stopReason(app), record(app, 'a-4').status], ['model-failed', 'prepared']);
    app.script.answer = scripted();
    yield* app.on({ hourlyLimit: 50 });
    assert.deepEqual(yield* offered('a'), [4, 3]);
    yield* app.summarizeEarlier('a', yield* app.earlier('a'));
    yield* app.settle;
    assert.deepEqual(published(app), ['a-1', 'a-2', 'a-3', 'a-4']);
    assert.deepEqual(yield* offered('a'), []);
  }));
  // A task that failed for good cannot remove its own mark.
  assert.deepEqual([isQueued({ id: 'x' }, 0), isQueued({ id: 'x', queuedAt: 0 }, 1_000), isQueued({ id: 'x', queuedAt: 0 }, 3_600_000)], [false, true, false]);
});

test('the hourly limit holds the rest back until the thread goes on', options, async t => {
  const app = await projectSummaryHost(t, 'project-limit');
  await app.run(Effect.gen(function* () {
    yield* app.start('a');
    yield* app.on({ hourlyLimit: 2 });
    for (const ordinal of [1, 2, 3, 4]) { yield* app.say('a', ordinal); yield* app.settle; }
    assert.equal(app.requests.length, 2);
    assert.deepEqual([(yield* app.settings).sentLastHour, yield* stopReason(app)], [2, undefined], 'a full hour is not a failure');
    // The same model with a higher limit goes on with the turns that wait, after the next turn.
    yield* app.on({ hourlyLimit: 10 });
    assert.equal(yield* app.settle, 0);
    yield* app.say('a', 5);
    yield* app.settle;
    assert.deepEqual(published(app), ['a-1', 'a-2', 'a-3', 'a-4', 'a-5']);
    assert.equal(app.requests.length, 5);
  }));
});

test('a restart continues a prepared turn once and never repeats a request that was sent', options, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-summaries-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sent = Deferred.makeUnsafe();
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
  assert.equal(record(first, 'a-1').status, 'prepared');
  assert.ok(record(first, 'a-1').sentBy, 'the request is on record before it is sent');

  const second = await projectSummaryHost(t, 'project-restart', { root });
  await second.run(Effect.gen(function* () {
    yield* second.recover;
    yield* second.settle;
    assert.deepEqual(published(second), ['b-1'], 'the turn that finished before the restart is summarized');
    assert.equal(second.requests.length, 1);
    assert.deepEqual([record(second, 'a-1').status, record(second, 'a-1').reason], ['skipped', 'no-answer']);
    assert.equal((yield* second.settings).skipped, 1);
    yield* second.settle;
    assert.equal(second.requests.length, 1);
  }));
});

test('two workers never send two requests at once, and each turn is sent once', options, async t => {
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

test('a deleted or archived thread gets no summary, and its saved text is withheld', options, async t => {
  const app = await projectSummaryHost(t, 'project-ended');
  await app.run(Effect.gen(function* () {
    yield* app.start('a', 'b', 'c');
    yield* app.on();
    for (const id of ['a', 'b', 'c']) yield* app.say(id, 1);
    yield* app.settle;
    const ids = Object.fromEntries((yield* app.search('c')).summaries.map(({ threadId, id }) => [threadId, id]));
    assert.deepEqual(Object.keys(ids).sort(), ['a', 'b', 'c']);
    yield* app.say('a', 2);
    yield* app.say('b', 2);
    yield* app.end('a', 'archived');
    yield* app.end('b', 'deleted');
    yield* app.settle;
    assert.equal(app.requests.length, 3);
    const { summaries, hidden } = yield* app.search('c');
    assert.deepEqual([summaries.map(({ threadId }) => threadId), hidden], [['c'], 2]);
    for (const id of ['a', 'b']) assert.deepEqual(yield* app.read('c', { id: ids[id] }), { state: 'source-changed' });
    // Only the deleted thread's summary is offered for removal. An archived thread can come back.
    const { orphans } = yield* app.settings;
    assert.deepEqual(orphans, [ids.b]);
    yield* app.command(app.project, 'delete-project-summaries', { ids: orphans });
    assert.equal(record(app, 'b-1'), undefined);
    assert.equal(record(app, 'a-1').status, 'published');
    assert.deepEqual((yield* app.settings).orphans, []);
  }));
});

test('a provider failure or a refusal by T3 stops everything until the user goes on', options, async t => {
  const app = await projectSummaryHost(t, 'project-stops');
  await app.run(Effect.gen(function* () {
    yield* app.start('a');
    yield* app.on();
    app.script.answer = failing();
    yield* app.say('a', 1);
    yield* app.settle;
    assert.equal(yield* stopReason(app), 'model-failed');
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
    assert.equal((yield* app.earlier('a')).total, 2, 'the failed turn and the one that ended during the stop can be asked for');

    // A model that T3 no longer offers is never replaced by another one.
    const current = yield* app.choice;
    yield* app.on({ modelSelection: { ...current, model: 'gone' } });
    const before = app.requests.length;
    yield* app.say('a', 6);
    yield* app.settle;
    assert.equal(yield* stopReason(app), 'model-missing');
    assert.equal(app.requests.length, before);
  }));
});

test('a slow request is tried once more with half the text, then skipped, and three in a row stop everything', options, async t => {
  const app = await projectSummaryHost(t, 'project-slow', { answer: failing('deadline') });
  await app.run(Effect.gen(function* () {
    yield* app.start('a');
    yield* app.on();
    yield* app.say('a', 1);
    yield* app.settle;
    const [whole, half] = app.requests.map(request => bytesOf(messagesOf(request)));
    assert.equal(app.requests.length, 2);
    assert.ok(whole > 1_400 && half <= 1_000 && half > 900, `${half} of ${whole} bytes`);
    assert.deepEqual([record(app, 'a-1').status, record(app, 'a-1').reason], ['skipped', 'too-slow']);
    assert.deepEqual([(yield* app.settings).skipped, yield* stopReason(app)], [1, undefined]);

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
    assert.equal((yield* app.settings).calls, sent, 'every request is measured');
  }));
});

test('a long answer keeps the open question at its end, in the first request and in the shorter one', options, async t => {
  const question = 'Review the invented Marmalade migration. ' + 'The harness replayed a batch of the schema 🌱. '.repeat(60);
  const start = 'Decision: Marmalade keeps integer cents. ';
  const end = ' Open question: whether refunds need a separate table.';
  const answer = start + 'The harness replayed a batch of the dry run 🌱. '.repeat(200) + end;
  const answers = [failing('deadline'), scripted('Refunds may need a separate table.')];
  const app = await projectSummaryHost(t, 'project-long-answer', { answer: request => answers.shift()(request) });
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
      const { opening, omittedCharacters, closing } = messages[1];
      assert.ok(opening.startsWith(start) && closing.endsWith(end));
      assert.equal(opening + answer.slice(opening.length, opening.length + omittedCharacters) + closing, answer);
      assert.ok(omittedCharacters > 0 && bytesOf(messages) <= limit, `${bytesOf(messages)} bytes`);
      limit = bytesOf(messages) / 2 + 2;
    }
    // The saved ranges are those of the request that was answered, and a changed message still hides the text.
    const id = (yield* app.search('a')).summaries[0].id;
    const sent = messagesOf(app.requests[1]);
    const read = yield* app.read('a', { id, source: 1, maxChars: 16_000 });
    assert.deepEqual(read.sources[1].omitted, { start: sent[1].opening.length, end: answer.length - sent[1].closing.length });
    assert.deepEqual(read.originals.filter(({ source }) => source === 2).map(({ offset, text }) => [offset, text]),
      [[0, sent[1].opening], [read.sources[1].omitted.end, sent[1].closing]]);
    // A message the model saw in part cannot be replaced by the summary.
    assert.ok(!(yield* app.handoff('a', ['a-1-assistant-item'])).some(({ coveredItemIds }) => coveredItemIds.includes('a-1-assistant-item')));
    const turn = yield* app.say('a', 2);
    yield* app.write([{ ...turn.edited, id: 'edit-long', runId: 'a-1', payload: { ...turn.edited.payload, id: 'a-1-assistant', runId: 'a-1', role: 'assistant', text: answer.replace('batch', 'BATCH') } }]);
    assert.deepEqual(yield* app.read('a', { id }), { state: 'source-changed' });
  }));
});

test('a cut stays inside the byte limit and never splits a character', () => {
  const { halveSummarySources, promptMessage, selectSummarySources, visibleParts } = selection;
  const source = (role, ordinal, text) => {
    const fields = { messageId: 'm' + ordinal, itemId: 'i' + ordinal, runId: 'r', nodeId: null, ordinal, role, digest: digest(text), end: text.length };
    return { citation: { key: citationKey(fields), ...fields }, text };
  };
  const long = '🌱"é漢\n'.repeat(900);
  const all = [source('user', 1, long), source('user', 2, 'Use cents.'), source('agent', 3, long), source('assistant', 4, 'a' + long)];
  for (let budget = 2_000; budget < 2_040; budget++) {
    const selected = selectSummarySources(all, budget);
    for (const sources of [selected, halveSummarySources(selected)]) {
      const limit = sources === selected ? budget : budget / 2;
      assert.ok(bytesOf(sources.map((item, index) => promptMessage(item, index + 1))) <= limit + 1);
      for (const { citation: { key, ...fields }, text } of sources) {
        const parts = visibleParts({ citation: fields, text });
        assert.equal(key, citationKey(fields));
        assert.ok(parts.every(part => part.text.isWellFormed() && text.startsWith(part.text, part.offset)));
        assert.equal(parts.at(-1).offset + parts.at(-1).text.length, text.length);
      }
    }
  }
  // There is nothing to gain from cutting short messages.
  const short = [source('user', 1, 'Cents?'), source('assistant', 2, 'Yes. Open: refunds.')];
  assert.deepEqual(halveSummarySources(short), short);
});

test('the model is told how many messages were left out', options, async t => {
  const app = await projectSummaryHost(t, 'project-left-out', { answer: failing('deadline') });
  await app.run(Effect.gen(function* () {
    yield* app.start('a');
    yield* app.on();
    yield* app.say('a', 1, { replies: [{ text: 'The replay of one batch went well. '.repeat(300).trim() }, { text: 'Use cents. '.repeat(100).trim() }, { text: longAnswer }] });
    yield* app.settle;
    assert.deepEqual(app.requests.map(request => messagesOf(request).length), [3, 2]);
    assert.match(app.requests[0].prompt, /1 more message was left out between/);
    assert.match(app.requests[1].prompt, /2 more messages were left out between/);
    assert.equal(record(app, 'a-1').leftOut, undefined);
  }));
});

test('messages that may not be sent count as left out, and tool output and progress do not', options, async t => {
  const app = await projectSummaryHost(t, 'project-left-out-excluded');
  await app.run(Effect.gen(function* () {
    yield* app.start('a');
    yield* app.on();
    yield* app.say('a', 1, { replies: [{ text: 'PRIVATE ' + 'The replay went well. '.repeat(1_200) }, { text: 'PRIVATE data:text/plain,secret' },
      { text: 'PRIVATE progress', phase: 'commentary' }, { text: ' ' }, { text: longAnswer }],
    extraItems: [{ type: 'command_execution', ordinal: 3, input: 'PRIVATE command', output: 'PRIVATE output', exitCode: 0 }] });
    yield* app.settle;
    const [{ prompt }] = app.requests;
    assert.match(prompt, /2 more messages were left out between/);
    assert.doesNotMatch(prompt, /PRIVATE/);
    assert.equal(messagesOf({ prompt }).length, 2);
  }));
});

test('a request that timed out before it was sent is tried again with all of the text', options, async t => {
  const early = () => Effect.fail(new TextGenerationError({ operation: 'generateFeature', detail: 'slow start', cause: new FeatureGenerationError({ code: 'deadline', retryable: false }) }));
  const answers = [];
  const app = await projectSummaryHost(t, 'project-slow-start', { answer: request => answers.shift()(request) });
  const lengths = () => app.requests.splice(0).map(request => shown(messagesOf(request)[0]).length);
  const whole = longQuestion.length;
  await app.run(Effect.gen(function* () {
    yield* app.start('a');
    yield* app.on();
    const turn = (ordinal, ...script) => Effect.gen(function* () {
      answers.push(...script);
      yield* app.say('a', ordinal);
      yield* app.settle;
      assert.equal(answers.length, 0);
      return [lengths(), record(app, 'a-' + ordinal).status, (yield* app.settings).sentLastHour];
    });
    assert.deepEqual(yield* turn(1, early, scripted()), [[whole, whole], 'published', 1]);
    // At most two requests are paid for, however often the start is slow.
    const [[first, second, half, again], ...outcome] = yield* turn(2, early, failing('deadline'), early, failing('deadline'));
    assert.deepEqual([first, second, again, ...outcome], [whole, whole, half, 'skipped', 3]);
    assert.ok(half < whole);
    // A start that is always too slow ends as well, without a paid request.
    assert.deepEqual(yield* turn(3, early, early), [[whole, whole], 'skipped', 3]);
    assert.equal(record(app, 'a-3').reason, 'too-slow');
    assert.equal((yield* app.settings).calls, 3, 'only sent requests are measured');
  }));
});

test('unusable answers are skipped, and an answer may only cite messages it was given', options, async t => {
  const answers = [{ statements: [] }, { statements: [{ text: 'Invented.', sources: [9] }] }, { nonsense: true }];
  const app = await projectSummaryHost(t, 'project-answers', { answer: request => request.beforeDispatch.pipe(Effect.as(answers.shift())) });
  await app.run(Effect.gen(function* () {
    yield* app.start('a');
    yield* app.on();
    for (const ordinal of [1, 2, 3]) { yield* app.say('a', ordinal); yield* app.settle; }
    assert.deepEqual([published(app), yield* stopReason(app), app.requests.length], [[], 'bad-answers', 3]);
  }));
});

test('agents in any thread search, list, read and expand to the original text', options, async t => {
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

    const all = yield* app.search('b');
    assert.deepEqual(all.summaries.map(({ threadId, turn }) => [threadId, turn]), [['b', 1], ['a', 1]], 'newest first');
    assert.deepEqual([all.enabled, all.coverage, all.hidden, all.next], [true, 'complete', 0, null]);
    const found = yield* app.search('b', { query: 'LEDGER postgres' });
    assert.deepEqual(found.summaries.map(({ excerpt }) => excerpt), ['The billing ledger moves to Postgres.']);
    assert.deepEqual((yield* app.search('b', { query: 'ledger lighthouse' })).summaries, [], 'every word must match');
    assert.deepEqual((yield* app.search('b', { threadId: 'b' })).summaries.length, 1);
    const first = yield* app.search('b', { limit: 1 });
    assert.equal(first.next, 1);
    assert.deepEqual((yield* app.search('b', { limit: 1, offset: first.next })).summaries[0].threadId, 'a');

    const { id } = found.summaries[0];
    const described = yield* app.read('b', { id });
    assert.deepEqual(described.statements, [{ text: 'The billing ledger moves to Postgres.', sources: [1, 2] }]);
    assert.deepEqual([described.originals, described.next, described.model], [[], null, 'local-flash / small-model']);
    assert.deepEqual(described.sources.map(({ role, whole }) => [role, whole]), [['user', true], ['assistant', false]]);
    // Follow the pages to the end. Together they are the exact text the model was given.
    const texts = ['', ''];
    let next = { source: 1, offset: 0 };
    for (let pages = 0; next; pages++) {
      assert.ok(pages < 40);
      const page = yield* app.read('b', { id, ...next, maxChars: 701 });
      for (const { source, offset, text } of page.originals) {
        const { omitted } = described.sources[source - 1];
        const read = texts[source - 1].length;
        assert.equal(offset, omitted && read >= omitted.start ? read + omitted.end - omitted.start : read);
        texts[source - 1] += text;
      }
      next = page.next;
    }
    assert.equal(texts[0], longQuestion);
    const { omitted, characters } = described.sources[1];
    assert.equal(texts[1], long.slice(0, omitted.start) + long.slice(omitted.end));
    assert.equal(characters, texts[1].length);
    // An offset inside the gap goes on where the model did.
    assert.equal((yield* app.read('b', { id, source: 2, offset: omitted.start + 5, maxChars: 50 })).originals[0].offset, omitted.end);
    assert.ok(texts[1].length > 5_000 && texts[1].isWellFormed());
    assert.equal(app.requests.length, sent, 'reading never starts a model');

    // Saved summaries stay readable while summaries are off. An edited message withholds its summary.
    yield* app.off;
    assert.deepEqual([(yield* app.search('b')).enabled, (yield* app.read('b', { id })).state], [false, 'ready']);
    const turn = yield* app.say('b', 2);
    yield* app.write([{ ...turn.edited, id: 'edit-b', runId: 'b-1', payload: { ...turn.edited.payload, id: 'b-1-user', runId: 'b-1' } }]);
    const after = yield* app.search('a');
    assert.deepEqual([after.summaries.map(({ threadId }) => threadId), after.hidden], [['a'], 1]);
    assert.deepEqual(yield* app.read('a', { id: 'f'.repeat(64) }), { state: 'not-found' });
  }));
});

test('every message with text counts, and nothing but text is sent', options, async t => {
  const app = await projectSummaryHost(t, 'project-sources');
  await app.run(Effect.gen(function* () {
    yield* app.start('a');
    yield* app.on();
    const image = { type: 'image', id: 'PRIVATE-image', name: 'PRIVATE.png', mimeType: 'image/png', sizeBytes: 1 };
    const withFiles = turn => [...turn.terminal, ...['message', 'turn-item'].map((type, index) => {
      const event = turn.terminal.find(event => event.type === type + '.updated');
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
    assert.deepEqual(offer.coveredItemIds, ['a-3-assistant-item']);
  }));
});

test('T3 receives handoff summaries only while they are on, and quickly', options, async t => {
  const app = await projectSummaryHost(t, 'project-handoff');
  const items = (...turns) => turns.flatMap(turn => [turn + '-user-item', turn + '-assistant-item']);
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
    assert.deepEqual(offers.map(({ coveredItemIds }) => [...coveredItemIds].sort()).sort(), [items('a-1'), items('a-3'), items('parent-1')].map(ids => ids.sort()).sort());
    assert.match(offers[0].text, /summarized by small-model/);
    assert.equal(yield* offers[0].isCurrent, true);
    // T3 asked for one message of this turn, so the summary may only stand for that one.
    assert.deepEqual((yield* app.handoff('a', ['a-2-user-item'])).map(({ coveredItemIds }) => coveredItemIds), [['a-2-user-item']]);
    yield* app.off;
    assert.deepEqual(yield* app.handoff('a', wanted, ['a', 'parent']), []);
    assert.equal(app.requests.length, sent);
  }));
});

test('a context restart asks twice and gets the same summaries', options, async t => {
  const app = await projectSummaryHost(t, 'project-restart-handoff');
  const items = (...turns) => turns.flatMap(turn => [turn + '-user-item', turn + '-assistant-item']);
  const answer = offers => offers.map(({ text, coveredItemIds }) => ({ text, coveredItemIds }));
  await app.run(Effect.gen(function* () {
    yield* app.start('a', 'parent');
    yield* app.on();
    for (const [thread, ordinal] of [['a', 1], ['a', 2], ['parent', 1]]) { yield* app.say(thread, ordinal); yield* app.settle; }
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
