import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as DateTime from 'effect/DateTime';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import {
  configureHostedSummary, hostedSummaryHistoryDefinition, hostedSummarySourceDefinition, readHostedSummary,
} from '../src/lcm/hostedDefinition.ts';
import { generationModels, identity } from '../src/schema.ts';
import { drainGeneration, generationWorker, providerLayer } from './generationFixture.mjs';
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

for (const mode of ['generator', 'concurrent', 'provider']) {
  const concurrent = mode === 'concurrent';
  const provider = mode === 'provider';
  let selected = modelSelection;
  const name = provider ? 'the emitted provider summary retains its route and citations across restart' : concurrent ? 'the next run starting during generation preserves an unchanged cited summary' :
    'the emitted remote summarizes opted-in completions once and rechecks citations after a host restart';
  test(name, { skip: !process.env.T3_ROOT, timeout: 60000 }, async t => {
    const projectId = 'summaries';
    const host = await fixtureHost(t, projectId);
    const scope = { environmentId: host.environmentId, projectId, threadId: 'conversation' };
    const calls = [];
    let duringGeneration = Effect.void;
    const generate = request => Effect.gen(function* () {
        calls.push(request);
        yield* duringGeneration;
        const sources = JSON.parse(request.prompt.split('\n')[1]);
        return { statements: [{ text: 'Persist the decision.', sourceKeys: sources.map(row => row.key) }] };
    });
    const longest = { ...modelSelection, model: 'm'.repeat(256) };
    const providers = provider ? await providerLayer(host.infrastructure, modelSelection, generate, [
      'm'.repeat(257), longest.model,
    ]) : undefined;
    const services = providers && host.Domain.layer.pipe(Layer.provideMerge(host.selected), Layer.provideMerge(providers));
    const drain = providers ? await drainGeneration(Layer.empty) : await generationWorker(modelSelection.instanceId, generate);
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
      const choices = yield* read(generationModels);
      if (provider) {
        assert.deepEqual(choices.map(({ revision, ...choice }) => choice), [modelSelection, longest]);
        assert.equal(typeof choices[0].revision, 'string');
        selected = { ...choices[0], source: 'provider' };
      } else assert.deepEqual(choices, []);
      assert.equal(calls.length, 0, 'discovering providers cannot start generation');
      const off = exchange(scope.threadId, 1, host.threadCreated(scope).occurredAt);
      yield* sink.write({ events: [off.started] });
      yield* sink.write({ events: off.terminal });
      assert.equal(yield* drain, 1);
      assert.deepEqual(yield* read(), { state: 'disabled' });
      assert.equal(calls.length, 0);

      yield* configure({ enabled: true, modelSelection: selected });
      const duplicate = yield* configure({ enabled: true, modelSelection: selected }).pipe(Effect.flip);
      assert.equal(duplicate.pluginError, 'already-enabled');
      assert.deepEqual(yield* read(), { state: 'empty', modelSelection: selected, includeTools: false, multiStep: false });
      const turn = exchange(scope.threadId, 2, yield* DateTime.now);
      yield* sink.write({ events: [turn.started] });
      yield* sink.write({ events: turn.terminal });
      if (concurrent) {
        const nextRun = exchange(scope.threadId, 3, turn.duplicate.occurredAt);
        duringGeneration = sink.write({ events: [nextRun.started] });
      }
      assert.equal(yield* drain, 1);
      assert.equal(calls.length, 1);
      if (provider) assert.match(calls[0].cwd, /t3-feature-/);
      else assert.equal(calls[0].cwd, '');
      assert.deepEqual(calls[0].modelSelection, modelSelection);
      assert.deepEqual(JSON.parse(calls[0].prompt.split('\n')[1]).map(row => row.text), [question, answer]);
      const report = yield* read();
      assert.equal(report.state, 'ready');
      assert.equal(report.includeTools, false);
      assert.equal(report.multiStep, false);
      assert.deepEqual(report.summary.modelSelection, selected);
      assert.equal(report.summary.statements[0].text, 'Persist the decision.');
      const source = { key: report.summary.statements[0].sourceKeys[0], revision: report.summary.revision };
      assert.deepEqual(yield* read(hostedSummarySourceDefinition, source), { state: 'ready', text: question });
      return { source, turn };
    }), services);

    await host.run(Effect.gen(function* () {
      const sink = yield* host.Sink.EventSinkV2;
      yield* sink.write({ events: [turn.duplicate] });
      assert.equal(yield* drain, 0);
      assert.equal(calls.length, 1);
      assert.equal((yield* read()).summary.revision, source.revision);
      const match = { runId: turn.started.runId, revision: source.revision };
      const matches = yield* read(hostedSummaryHistoryDefinition, { query: 'persist decision' });
      assert.equal(matches.state, 'matches');
      assert.deepEqual(matches.summaries.map(({ runId, revision }) => ({ runId, revision })), [match]);
      const expanded = yield* read(hostedSummaryHistoryDefinition, match);
      assert.equal(expanded.state, 'ready');
      assert.deepEqual(expanded.excerpts.map(item => item.text), [question, answer]);
      assert.equal(expanded.truncated, false);

      const coordinator = yield* host.ContextCoordinator;
      const nextRun = exchange(scope.threadId, 3, turn.duplicate.occurredAt);
      const direct = nextRun.terminal[0];
      const text = 'tracedecay handoff';
      yield* sink.write({ events: [
        ...concurrent ? [] : [nextRun.started],
        { ...direct, payload: { ...direct.payload, text } },
      ] });
      const prepare = fromRunOrdinal => coordinator.prepareSessionTransition({
        turn: { threadId: scope.threadId, projectId, messageId: direct.payload.id, runId: nextRun.started.runId,
          attemptId: 'next-attempt', providerThreadId: 'existing-provider', nativeThreadId: 'native', phase: 'start', text },
        coverage: Effect.succeed({ fromRunOrdinal, throughRunOrdinal: 2 }),
        budgetBytes: 65_536, isCurrent: Effect.succeed(true), isGenerationCurrent: () => true,
      });
      assert.ok(Option.isNone(yield* prepare(1)), 'the first run has no publication');
      const handoff = Option.getOrThrow(yield* prepare(2));
      assert.match(handoff.summary, /Persist the decision/);
      assert.ok(handoff.summary.includes(source.key));
      assert.equal(yield* handoff.isCurrent, true);
      yield* sink.write({ events: [turn.edited] });
      assert.equal(yield* handoff.isCurrent, false);
      assert.ok(Option.isNone(yield* prepare(2)));
      assert.deepEqual(yield* read(hostedSummaryHistoryDefinition, match), { state: 'stale' });
      assert.deepEqual((yield* read(hostedSummaryHistoryDefinition, { query: 'persist' })).summaries, []);
      assert.deepEqual(yield* read(), { state: 'stale', modelSelection: selected, includeTools: false, multiStep: false });
      assert.deepEqual(yield* read(hostedSummarySourceDefinition, source), { state: 'stale' });
      yield* configure({ enabled: false });
      assert.deepEqual(yield* read(), { state: 'disabled' });
      assert.deepEqual(yield* read(hostedSummarySourceDefinition, source), { state: 'unavailable' });
      assert.deepEqual(yield* read(hostedSummaryHistoryDefinition, match), { state: 'disabled' });
      assert.equal(calls.length, 1);
    }), services);
  });
}

test('a missing T3 generator leaves a visible failure and never falls back to another provider',
  { skip: !process.env.T3_ROOT, timeout: 60000 }, async t => {
    const projectId = 'missing-generator';
    const host = await fixtureHost(t, projectId);
    const scope = { environmentId: host.environmentId, projectId, threadId: 'conversation' };
    const drain = await generationWorker('another-instance', () => Effect.die('unexpected fallback'));
    await host.run(Effect.gen(function* () {
      yield* host.createProject;
      const sink = yield* host.Sink.EventSinkV2;
      yield* sink.write({ events: [host.threadCreated(scope)] });
      const runtime = yield* host.Runtime.FeatureRuntime;
      const target = { ...identity, generation: runtime.catalog[0].generation, scope };
      yield* (yield* host.Domain.DomainCommit).execute({ ...target,
        commandId: 'configure', requestId: 'configure', domainId: 'summary', commandName: configureHostedSummary.localId,
        commandVersion: configureHostedSummary.version, input: { enabled: true, modelSelection } }, host.principal);
      const turn = exchange(scope.threadId, 1, yield* DateTime.now);
      yield* sink.write({ events: [turn.started] });
      yield* sink.write({ events: turn.terminal });
      assert.equal(yield* drain, 1);
      const { value } = yield* runtime.invoke({ ...target, requestId: 'check', operationId: readHostedSummary.localId,
        operationVersion: readHostedSummary.version, input: {} }, host.principal);
      assert.deepEqual(value, { state: 'empty', modelSelection, includeTools: false, multiStep: false,
        generationIssue: 'generator-unavailable' });
    }));
  });

test('an interrupted summary is visible after startup reconciliation and the next eligible run sends once',
  { skip: !process.env.T3_ROOT, timeout: 60000 }, async t => {
    const projectId = 'interrupted-summary';
    const host = await fixtureHost(t, projectId);
    const scope = { environmentId: host.environmentId, projectId, threadId: 'conversation' };
    const entered = Deferred.makeUnsafe();
    let calls = 0;
    const drain = await generationWorker(modelSelection.instanceId, ({ prompt }) => Effect.gen(function* () {
      if (++calls === 1) {
        yield* Deferred.succeed(entered, undefined);
        return yield* Effect.never;
      }
      const [first] = JSON.parse(prompt.split('\n')[1]);
      return { statements: [{ text: 'Persist the decision.', sourceKeys: [first.key] }] };
    }));
    let reads = 0;
    const read = Effect.gen(function* () {
      const runtime = yield* host.Runtime.FeatureRuntime;
      return (yield* runtime.invoke({ ...identity, generation: runtime.catalog[0].generation, scope,
        requestId: 'summary-' + ++reads, operationId: readHostedSummary.localId,
        operationVersion: readHostedSummary.version, input: {},
      }, host.principal)).value;
    });
    const first = await host.run(Effect.gen(function* () {
      yield* host.createProject;
      const sink = yield* host.Sink.EventSinkV2;
      yield* sink.write({ events: [host.threadCreated(scope)] });
      const runtime = yield* host.Runtime.FeatureRuntime;
      yield* (yield* host.Domain.DomainCommit).execute({ ...identity, generation: runtime.catalog[0].generation,
        scope, commandId: 'enable', requestId: 'enable', domainId: 'summary', commandName: 'configure',
        commandVersion: '1', input: { enabled: true, modelSelection },
      }, host.principal);
      const turn = exchange(scope.threadId, 1, yield* DateTime.now);
      yield* sink.write({ events: [turn.started] });
      yield* sink.write({ events: turn.terminal });
      yield* Effect.forkChild(drain);
      yield* Deferred.await(entered).pipe(Effect.timeout('8 seconds'));
      return turn;
    }));
    const { EffectOutboxV2 } = await serverImports().load('orchestration-v2/EffectOutbox');
    await host.run(Effect.gen(function* () {
      yield* (yield* EffectOutboxV2).reconcileAfterProcessLoss;
      const interrupted = { state: 'empty', modelSelection, includeTools: false, multiStep: false,
        generationIssue: 'interrupted' };
      assert.deepEqual(yield* read, interrupted);
      const sink = yield* host.Sink.EventSinkV2;
      yield* sink.write({ events: [first.duplicate] });
      assert.equal(yield* drain, 0);
      assert.deepEqual(yield* read, interrupted);
      const next = exchange(scope.threadId, 2, first.duplicate.occurredAt);
      yield* sink.write({ events: [next.started] });
      yield* sink.write({ events: next.terminal });
      assert.equal(yield* drain, 1);
      const ready = yield* read;
      assert.equal(ready.state, 'ready');
      assert.equal(ready.summary.runId, next.started.runId);
      assert.equal(ready.generationIssue, undefined);
      assert.equal(yield* drain, 0);
      assert.equal(calls, 2);
    }));
  });
