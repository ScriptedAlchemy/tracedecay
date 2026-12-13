import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { configureHostedSummary, hostedSummarySourceDefinition, readHostedSummary } from '../src/lcm/hostedDefinition.ts';
import { identity } from '../src/schema.ts';
import { fixtureHost, serverImports } from './fixtureHost.mjs';

const modelSelection = { instanceId: 'fixture', model: 'simulated' };
const question = 'How do we keep the decision?';
const answer = 'Use a persistent store.';

function exchange(threadId, ordinal, startedAt) {
  const runId = 'run-' + ordinal;
  const completedAt = DateTime.add(startedAt, { seconds: 1 });
  const event = (id, type, payload) => ({
    id: runId + '-' + id, type, threadId, runId, payload, occurredAt: type === 'run.created' ? startedAt : completedAt,
  });
  const run = {
    id: runId, threadId, ordinal, providerInstanceId: 'fixture', modelSelection, providerThreadId: null,
    userMessageId: runId + '-user', rootNodeId: null, activeAttemptId: null, status: 'running',
    requestedAt: startedAt, startedAt, completedAt: null, checkpointId: null, contextHandoffId: null,
  };
  const started = event('started', 'run.created', run);
  const messages = [
    { role: 'user', createdBy: 'user', creationSource: 'web', text: question },
    { role: 'assistant', createdBy: 'agent', creationSource: 'provider', text: answer },
  ].flatMap(({ role, createdBy, creationSource, text }, index) => {
    const id = runId + '-' + role;
    const base = { threadId, runId, nodeId: null, text, updatedAt: completedAt };
    return [
      event(role, 'message.updated', { ...base, id, role, createdBy, creationSource, attachments: [],
        streaming: false, createdAt: startedAt }),
      event(role + '-item', 'turn-item.updated', {
        ...base, messageId: id, id: id + '-item', providerThreadId: null, providerTurnId: null, nativeItemRef: null,
        parentItemId: null, ordinal: index + 1, status: 'completed', title: null, startedAt, completedAt,
        ...(index === 0 ? { type: 'user_message', createdBy, creationSource, attachments: [], inputIntent: 'turn_start' }
          : { type: 'assistant_message', streaming: false, phase: 'final_answer' }),
      }),
    ];
  });
  const completed = event('completed', 'run.updated', { ...run, status: 'completed', completedAt });
  const edited = event('edited', 'message.updated', { ...messages[0].payload, text: 'Changed after publication' });
  return { started, terminal: [...messages, completed], duplicate: { ...completed, id: runId + '-repeated' }, edited };
}

test('the emitted remote summarizes opted-in completions once and rechecks citations after a host restart',
  { skip: !process.env.T3_ROOT, timeout: 60000 }, async t => {
    const { load } = serverImports();
    const Worker = await load('orchestration-v2/EffectWorker');
    const Generation = await load('plugins/GenerationPort');
    const { TextGenerators } = await load('textGeneration/TextGenerators');
    const projectId = 'summaries';
    const host = await fixtureHost(t, projectId);
    const scope = { environmentId: host.environmentId, projectId, threadId: 'conversation' };
    const calls = [];
    // Only replace the provider. Dispatch, evidence, task fencing and publication use T3's real stores.
    const generators = Layer.succeed(TextGenerators, {
      runner: id => Effect.succeed(id === modelSelection.instanceId ? request => Effect.sync(() => {
        calls.push(request);
        const sources = JSON.parse(request.prompt.split('\n')[1]);
        return { statements: [{ text: 'Persist the decision.', sourceKeys: sources.map(row => row.key) }] };
      }) : undefined),
    });
    const drain = Effect.gen(function* () {
      const dependencies = Layer.mergeAll(Layer.succeedContext(yield* Effect.context()), generators,
        Layer.mock(Worker.OrchestrationEffectExecutorV2)({}));
      const services = Generation.layer.pipe(Layer.provideMerge(dependencies));
      return yield* Worker.OrchestrationEffectWorkerV2.pipe(
        Effect.flatMap(worker => worker.drain(4)), Effect.provide(Worker.layerWithFeatures.pipe(Layer.provide(services))));
    });
    let next = 0;
    const read = (op = readHostedSummary, input = {}) => Effect.gen(function* () {
      const runtime = yield* host.Runtime.FeatureRuntime;
      const result = yield* runtime.invoke({ ...identity, generation: runtime.catalog[0].generation, scope,
        requestId: 'read-' + ++next, operationId: op.localId, operationVersion: op.version, input }, host.principal);
      return result.value;
    });
    const configure = input => Effect.gen(function* () {
      const runtime = yield* host.Runtime.FeatureRuntime;
      const id = 'configure-' + ++next;
      yield* (yield* host.Domain.DomainCommit).execute({ ...identity, generation: runtime.catalog[0].generation, scope,
        commandId: id, requestId: id, domainId: 'summary', commandName: configureHostedSummary.localId,
        commandVersion: configureHostedSummary.version, input }, host.principal);
    });
    const { source, turn } = await host.run(Effect.gen(function* () {
      yield* host.createProject;
      const sink = yield* host.Sink.EventSinkV2;
      yield* sink.write({ events: [host.threadCreated(scope)] });
      const off = exchange(scope.threadId, 1, host.threadCreated(scope).occurredAt);
      yield* sink.write({ events: [off.started] });
      yield* sink.write({ events: off.terminal });
      assert.equal(yield* drain, 1);
      assert.deepEqual(yield* read(), { state: 'disabled' });
      assert.equal(calls.length, 0);

      yield* configure({ enabled: true, modelSelection });
      assert.deepEqual(yield* read(), { state: 'empty', modelSelection });
      const turn = exchange(scope.threadId, 2, yield* DateTime.now);
      yield* sink.write({ events: [turn.started] });
      yield* sink.write({ events: turn.terminal });
      assert.equal(yield* drain, 1);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].cwd, '');
      assert.deepEqual(calls[0].modelSelection, modelSelection);
      assert.deepEqual(JSON.parse(calls[0].prompt.split('\n')[1]).map(row => row.text), [question, answer]);
      const report = yield* read();
      assert.equal(report.state, 'ready');
      assert.equal(report.summary.statements[0].text, 'Persist the decision.');
      const source = { key: report.summary.statements[0].sourceKeys[0], revision: report.summary.revision };
      assert.deepEqual(yield* read(hostedSummarySourceDefinition, source), { state: 'ready', text: question });
      return { source, turn };
    }));

    await host.run(Effect.gen(function* () {
      const sink = yield* host.Sink.EventSinkV2;
      yield* sink.write({ events: [turn.duplicate] });
      assert.equal(yield* drain, 0);
      assert.equal(calls.length, 1);
      assert.equal((yield* read()).summary.revision, source.revision);
      yield* sink.write({ events: [turn.edited] });
      assert.deepEqual(yield* read(), { state: 'stale', modelSelection });
      assert.deepEqual(yield* read(hostedSummarySourceDefinition, source), { state: 'stale' });
      yield* configure({ enabled: false });
      assert.deepEqual(yield* read(), { state: 'disabled' });
      assert.deepEqual(yield* read(hostedSummarySourceDefinition, source), { state: 'unavailable' });
    }));
  });
