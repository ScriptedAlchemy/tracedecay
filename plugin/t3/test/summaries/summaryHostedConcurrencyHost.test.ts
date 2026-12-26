import assert from 'node:assert/strict';
import { test, type TestContext } from '@rstest/core';
import type { FeatureTaskHandler } from '@t3tools/plugin-api/feature-domain';
import {
  FeatureProjectStorage, FeatureProjectStorageError, FeatureProjectStorageWrite, FeatureProjectStorageWriter, type FeatureProjectStorageCommit,
} from '@t3tools/plugin-api/feature-project-storage';
import * as DateTime from 'effect/DateTime';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import * as Schema from 'effect/Schema';
import { configureHostedSummary, hostedSummaryDomain, readHostedSummary } from '../../src/lcm/hostedDefinition.ts';
import { traceDecayRelease } from '../../src/release.ts';
import { identity } from '../../src/schema.ts';
import { currentFixtureHost } from '../fixtureHost.mjs';
import { generationWorker } from '../generationFixture.mjs';
import { barrier } from '../summaryHostedConcurrencyFixture.mjs';
import { withoutWorkers } from '../withoutWorkers.mjs';

// T3's own project store, task fences and settlement decide every outcome here. The test
// only chooses when a task's storage call may proceed and what the generator answers.
const modelSelection = { instanceId: 'fixture', model: 'simulated' };
const hostTest = test.skipIf(!process.env.T3_ROOT);
const decodePayload = Schema.decodeUnknownSync(Schema.Struct({ runId: Schema.String }));

type Commit = FeatureProjectStorageCommit & { readonly runId: string };
type Committed = Commit & { readonly result: string };
type Hooks = {
  readonly beforeCommit?: (commit: Commit) => Effect.Effect<void>;
  readonly afterRead?: (read: { readonly runId: string; readonly key: string }) => Effect.Effect<void>;
};
type Call = { readonly threadId: string; readonly release: Deferred.Deferred<void> };
type Question = { readonly key: string; readonly text: string };
// The first source row of a prompt and the thread it asks about.
function questionOf(prompt: string) {
  const rows = prompt.split('\n')[1];
  assert.ok(rows);
  const [question]: Question[] = JSON.parse(rows);
  assert.ok(question);
  const threadId = /What did (\S+) decide/u.exec(question.text)?.[1];
  assert.ok(threadId);
  return { question, threadId };
}

async function contendedHost(t: TestContext, projectId: string, { beforeCommit = () => Effect.void, afterRead = () => Effect.void }: Hooks = {}) {
  const host = await currentFixtureHost(t, projectId);
  const { featurePlugin } = await import('../../src/server.ts');
  const release = withoutWorkers(traceDecayRelease(
    'http://127.0.0.1/mf-manifest.json', '/federation/tracedecay/mf-manifest.json'));
  const { projectWorkers: _registeredWorkers, ...source } = featurePlugin;
  const commits: Committed[] = [];
  const observe = (task: FeatureTaskHandler): FeatureTaskHandler => ({
    ...task,
    run: payload => Effect.gen(function* () {
      const reader = yield* FeatureProjectStorage;
      const writer = yield* FeatureProjectStorageWriter;
      const { runId } = decodePayload(payload);
      return yield* task.run(payload).pipe(
        Effect.provideService(FeatureProjectStorage, {
          ...reader,
          read: (collectionId, key) => reader.read(collectionId, key).pipe(Effect.tap(() => afterRead({ runId, key }))),
        }),
        Effect.provideService(FeatureProjectStorageWriter, {
          commit: (collectionId, input) => beforeCommit({ runId, ...input }).pipe(
            Effect.andThen(writer.commit(collectionId, input)),
            Effect.tap(() => Effect.sync(() => { commits.push({ runId, ...input, result: 'committed' }); })),
            Effect.tapError(error => Effect.sync(() => {
              assert.ok(error instanceof FeatureProjectStorageError);
              commits.push({ runId, ...input, result: error.reason });
            })),
          ),
        }),
      );
    }),
  });
  const plugin = {
    ...source,
    domains: source.domains.map(domain => domain.declaration.localId !== hostedSummaryDomain.localId ? domain :
      { ...domain, tasks: domain.tasks.map(observe) }),
  };
  const selected = host.Runtime.layerFromSelection({ format: 1, plugins: [{ enabled: true, release }] },
    async () => ({ featurePlugin: plugin })).pipe(Layer.provideMerge(host.infrastructure));
  const services = host.Domain.layer.pipe(Layer.provideMerge(selected));
  const scopeOf = (threadId: string) => ({ environmentId: host.environmentId, projectId, threadId });
  let requests = 0;
  const read = (threadId: string) => Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime;
    return (yield* runtime.invoke({ ...identity, generation: runtime.catalog[0].generation, scope: scopeOf(threadId),
      requestId: 'read-' + ++requests, operationId: readHostedSummary.localId,
      operationVersion: readHostedSummary.version, input: {} }, host.principal)).value;
  });
  // Opens each thread, opts it in and completes one exchange in it.
  const finishTogether = (threadIds: readonly string[]) => Effect.gen(function* () {
    yield* host.createProject;
    const sink = yield* host.Sink.EventSinkV2;
    const runtime = yield* host.Runtime.FeatureRuntime;
    const commit = yield* host.Domain.DomainCommit;
    for (const threadId of threadIds) {
      const scope = scopeOf(threadId);
      yield* sink.write({ events: [host.threadCreated(scope)] });
      const id = 'configure-' + threadId;
      yield* commit.execute({ ...identity, generation: runtime.catalog[0].generation, scope, commandId: id, requestId: id,
        domainId: hostedSummaryDomain.localId, commandName: configureHostedSummary.localId,
        commandVersion: configureHostedSummary.version, input: { enabled: true, modelSelection } }, host.principal);
    }
    for (const threadId of threadIds) {
      const [started, ...terminal] = exchange(threadId, yield* DateTime.now);
      yield* sink.write({ events: [started] });
      yield* sink.write({ events: terminal });
    }
  });
  return {
    run: <A, E, R>(program: Effect.Effect<A, E, R>) => host.run(program, services), read, finishTogether, runOf: (threadId: string) => threadId + '-run',
    commits: (prefix: string) => commits.filter(({ mutationId }) => mutationId.startsWith(prefix)),
  };
}

function exchange(threadId: string, startedAt: DateTime.DateTime) {
  const runId = threadId + '-run';
  const completedAt = DateTime.add(startedAt, { seconds: 1 });
  const event = (id: string, type: string, payload: object, occurredAt = completedAt) => ({ id: runId + '-' + id, type, threadId, runId, payload, occurredAt });
  const run = {
    id: runId, threadId, ordinal: 1, providerInstanceId: 'fixture', modelSelection, providerThreadId: null,
    userMessageId: runId + '-user', rootNodeId: null, activeAttemptId: null, status: 'running',
    requestedAt: startedAt, startedAt, completedAt: null, checkpointId: null, contextHandoffId: null,
  };
  const messages = [
    { role: 'user', createdBy: 'user', creationSource: 'web', text: 'What did ' + threadId + ' decide?' },
    { role: 'assistant', createdBy: 'agent', creationSource: 'provider', text: 'Use a persistent store.' },
  ].flatMap(({ role, createdBy, creationSource, text }, index) => {
    const id = runId + '-' + role;
    const base = { threadId, runId, nodeId: null, text, updatedAt: completedAt };
    return [
      event(id, 'message.updated', { ...base, id, role, createdBy, creationSource, attachments: [], streaming: false, createdAt: startedAt }),
      event(id + '-item', 'turn-item.updated', {
        ...base, messageId: id, id: id + '-item', providerThreadId: null, providerTurnId: null, nativeItemRef: null,
        parentItemId: null, ordinal: index + 1, status: 'completed', title: null, startedAt, completedAt,
        ...(index === 0 ? { type: 'user_message', createdBy, creationSource, attachments: [], inputIntent: 'turn_start' }
          : { type: 'assistant_message', streaming: false, phase: 'final_answer' }),
      }),
    ];
  });
  return [event('started', 'run.created', run, startedAt), ...messages,
    event('completed', 'run.updated', { ...run, status: 'completed', completedAt })];
}

// Each request waits at the generator until the test releases it.
function heldGenerator() {
  const calls: Call[] = [];
  const generate = (request: { readonly prompt: string }) => Effect.gen(function* () {
    const { question, threadId } = questionOf(request.prompt);
    const call = { threadId, release: Deferred.makeUnsafe<void>() };
    calls.push(call);
    yield* Deferred.await(call.release);
    return { statements: [{ text: 'Summary for ' + call.threadId, sourceKeys: [question.key] }] };
  });
  const releaseAll = Effect.suspend(() => Effect.forEach(calls, ({ release }) => Deferred.succeed(release, undefined)));
  return { calls, generate, releaseAll };
}
const poll = <E, R>(ready: Effect.Effect<boolean, E, R>, turns = 400) => Effect.gen(function* () {
  for (let turn = 0; turn < turns; turn++) {
    if (yield* ready) return true;
    yield* Effect.sleep('25 millis');
  }
  return false;
});

hostTest('T3 dispatches and publishes both threads that finish at one project revision', { timeout: 60000 }, async t => {
  const threads = ['first', 'second'];
  const together = barrier(threads.length).pipe(Effect.timeout('10 seconds'), Effect.ignore);
  const app = await contendedHost(t, 'summary-contention', {
    beforeCommit: ({ mutationId }) => mutationId.startsWith('reserve-') ? together : Effect.void,
  });
  const generator = heldGenerator();
  const drain = await generationWorker(modelSelection.instanceId, generator.generate);
  await app.run(Effect.gen(function* () {
    yield* app.finishTogether(threads);
    const workers = yield* Effect.forkChild(Effect.all([drain, drain], { concurrency: 2 }));
    yield* Effect.gen(function* () {
      yield* poll(Effect.sync(() => generator.calls.length === threads.length), 200);
      // Both tasks expected the revision that only one of them could take.
      const reserves = app.commits('reserve-');
      assert.deepEqual(reserves.map(({ result }) => result), ['committed', 'conflict', 'committed']);
      const [winner, loser, retry] = reserves;
      assert.ok(winner && loser && retry);
      assert.equal(loser.expectedRevision, winner.expectedRevision);
      assert.equal(retry.runId, loser.runId);
      assert.ok(retry.expectedRevision > loser.expectedRevision);
      assert.deepEqual(generator.calls.map(({ threadId }) => threadId).sort(), threads);
      // One request ends at a time, so neither publication meets the other task's writes.
      for (const { threadId, release } of generator.calls) {
        yield* Deferred.succeed(release, undefined);
        assert.ok(yield* poll(app.read(threadId).pipe(Effect.map((report: { readonly state: string }) => report.state === 'ready'))));
      }
    }).pipe(Effect.ensuring(generator.releaseAll));
    assert.deepEqual(yield* Fiber.join(workers), [1, 1]);
    for (const threadId of threads) {
      const { state, summary } = yield* app.read(threadId);
      assert.equal(state, 'ready');
      assert.equal(summary.statements[0].text, 'Summary for ' + threadId);
      assert.equal(summary.runId, app.runOf(threadId));
    }
    assert.equal(generator.calls.length, threads.length);
    assert.equal(yield* drain, 0);
  }));
});

hostTest('T3 protects a finished summary across an unrelated project write without another provider call', { timeout: 60000 }, async t => {
  // The second thread reserves after the first task took its last reading of the collection
  // and before T3 settles the plan built on it.
  const planned = Deferred.makeUnsafe<void>();
  let read = false;
  const reservedBy = (runId: string) => app.commits('reserve-').some(commit => commit.runId === runId && commit.result === 'committed');
  const app = await contendedHost(t, 'summary-publication', {
    beforeCommit: ({ runId, mutationId }) => runId === 'second-run' && mutationId.startsWith('reserve-')
      ? Deferred.await(planned).pipe(Effect.timeout('15 seconds'), Effect.ignore) : Effect.void,
    afterRead: ({ runId, key }) => Effect.suspend(() => {
      if (read || runId !== 'first-run' || !key.startsWith('run/') || app.commits('completed-').length === 0) return Effect.void;
      read = true;
      return Deferred.succeed(planned, undefined).pipe(Effect.andThen(poll(Effect.sync(() => reservedBy('second-run')))), Effect.asVoid);
    }),
  });
  const calls: string[] = [];
  const drain = await generationWorker(modelSelection.instanceId, (request: { readonly prompt: string }) => Effect.sync(() => {
    const { question, threadId } = questionOf(request.prompt);
    calls.push(threadId);
    return { statements: [{ text: 'Summary', sourceKeys: [question.key] }] };
  }));
  await app.run(Effect.gen(function* () {
    yield* app.finishTogether(['first', 'second']);
    yield* Effect.all([drain, drain], { concurrency: 2 });
    assert.equal(read, true);
    assert.deepEqual(calls.toSorted(), ['first', 'second']);
    assert.equal((yield* app.read('second')).state, 'ready');
    const first = yield* app.read('first');
    if ('expectedRecord' in FeatureProjectStorageWrite.fields) {
      assert.equal(first.state, 'ready');
      assert.equal(first.summary.runId, 'first-run');
      assert.equal(first.summary.statements[0].text, 'Summary');
    } else {
      // The pinned legacy host fences the entire collection, even for unrelated writes.
      assert.equal(first.state, 'empty');
      assert.equal(first.generationIssue, 'no-publication');
    }
    yield* drain;
    assert.deepEqual(yield* app.read('first'), first);
    assert.equal(calls.length, 2);
  }));
});
