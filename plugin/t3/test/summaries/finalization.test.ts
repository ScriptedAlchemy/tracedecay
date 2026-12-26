import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { TestContext } from '@rstest/core';
import { DatabaseSync } from 'node:sqlite';
import { installedTest } from '../installedRestart.mjs';
import { pathToFileURL } from 'node:url';
import * as Cause from 'effect/Cause';
import type { SqlClient as SqlService } from 'effect/sql/SqlClient';
import * as DateTime from 'effect/DateTime';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import * as Schema from 'effect/Schema';
import * as Option from 'effect/Option';
import {
  configureHostedSummary, hostedSummaryDomain, hostedSummaryHistoryDefinition, hostedSummarySourceDefinition, readHostedSummary,
} from '../../src/lcm/hostedDefinition.ts';
import { generationModels, identity } from '../../src/schema.ts';
import { traceDecayRelease } from '../../src/release.ts';
import { drainGeneration, generationWorker as fixtureGenerationWorker, providerLayer, refusal } from '../generationFixture.mjs';
import { currentFixtureHost, fixtureHost, serverImports } from '../fixtureHost.mjs';
import { answer, exchange as fixtureExchange, modelSelection, question, startAttempt } from '../summaryExchange.mjs';
import { withoutWorkers } from '../withoutWorkers.mjs';

const test = installedTest(import.meta.filename);

type ReadOperation = { localId: string; version: string };
type Scope = { environmentId: string; projectId: string; threadId: string };
type GenerationRequest = {
  prompt: string;
  cwd: string;
  modelSelection: unknown;
  beforeDispatch: Effect.Effect<void, unknown>;
};
type ExchangeOptions = {
  input?: { text: string; senderThreadId?: string };
  status?: string;
  runId?: string;
  replies?: { text: string; phase?: string; notification?: object }[];
  extraItems?: object[];
};
const exchange = fixtureExchange as typeof fixtureExchange & ((
  threadId: string, ordinal: number, at: DateTime.DateTime, options?: ExchangeOptions,
) => ReturnType<typeof fixtureExchange>);
const generationWorker = fixtureGenerationWorker as typeof fixtureGenerationWorker & ((
  instanceId: string, generate: (request: GenerationRequest) => Effect.Effect<unknown, unknown, unknown>,
  refuse?: Effect.Effect<void, unknown>,
) => ReturnType<typeof fixtureGenerationWorker>);

const PromptRow = Schema.Struct({
  key: Schema.optionalKey(Schema.String), text: Schema.optionalKey(Schema.String),
  role: Schema.optionalKey(Schema.String), provenance: Schema.optionalKey(Schema.Unknown),
  statements: Schema.optionalKey(Schema.Array(Schema.Struct({ sourceKeys: Schema.Array(Schema.String) }))),
});
type PromptRow = typeof PromptRow.Type;

function promptRows(prompt: string) {
  const line = prompt.split('\n')[1];
  assert.ok(line !== undefined);
  const rows: unknown = JSON.parse(line);
  assert.ok(Schema.is(Schema.Array(PromptRow))(rows));
  return rows;
}

function promptSourceKeys(rows: readonly PromptRow[]) {
  return rows.flatMap(row => {
    if (row.key !== undefined) return [row.key];
    assert.ok(row.statements);
    return row.statements.flatMap(statement => statement.sourceKeys);
  });
}

const RunId = Schema.Struct({ runId: Schema.String });
const RunPrompts = Schema.Struct({ ...RunId.fields, prompts: Schema.Array(Schema.String) });

function requireRecord(value: unknown): asserts value is Record<string, unknown> {
  assert.ok(value && typeof value === 'object' && !Array.isArray(value));
}

function commandError(cause: Cause.Cause<unknown>) {
  const reason = cause.reasons[0];
  const error = reason && Cause.isFailReason(reason) ? reason.error : undefined;
  if (error === undefined) return undefined;
  requireRecord(error);
  return error;
}

async function summaryFixtureHost(t: TestContext, projectId: string, retainedRoot?: string) {
  if (process.env.TRACEDECAY_SUMMARY_SOURCE !== '1') return currentFixtureHost(t, projectId, retainedRoot);
  const host = await currentFixtureHost(t, projectId, retainedRoot);
  const { featurePlugin } = await import('../../src/server.ts');
  // Summary finalization has no native worker dependency. Source tests can exercise the host
  // registration and persistence without a matching resource archive in the shared dist.
  const release = withoutWorkers(traceDecayRelease(
    'http://127.0.0.1/mf-manifest.json', '/federation/tracedecay/mf-manifest.json'));
  const { projectWorkers: _registeredWorkers, ...source } = featurePlugin;
  const selected = host.Runtime.layerFromSelection({ format: 1, plugins: [{ enabled: true, release }] },
    async () => ({ featurePlugin: source })).pipe(Layer.provideMerge(host.infrastructure));
  const domains = host.Domain.layer.pipe(Layer.provideMerge(selected));
  return { ...host, selected, run: <A, E, R>(program: Effect.Effect<A, E, R>, services = domains): Promise<A> => host.run(program, services) };
}

for (const mode of ['generator', 'concurrent', 'provider']) {
  const concurrent = mode === 'concurrent';
  const provider = mode === 'provider';
  const name = provider ? 'the emitted provider summary retains its route and citations across restart' : concurrent ? 'the next run starting during generation preserves an unchanged cited summary' :
    'the emitted remote summarizes opted-in completions once and rechecks citations after a host restart';
  test(name, { skip: !process.env.T3_ROOT, timeout: 60000, phases: 2 }, async (t, { root, phase, previous }) => {
    const projectId = 'summaries';
    const host = await summaryFixtureHost(t, projectId, root);
    const scope = { environmentId: host.environmentId, projectId, threadId: 'conversation' };
    const calls: GenerationRequest[] = [];
    let duringGeneration = Effect.void;
    const generate = (request: GenerationRequest) => Effect.gen(function* () {
        if (provider) yield* request.beforeDispatch;
        calls.push(request);
        yield* duringGeneration;
        const sources = promptRows(request.prompt);
        return { statements: [{ text: 'Persist the decision.', sourceKeys: promptSourceKeys(sources) }] };
    });
    const longest = { ...modelSelection, model: 'm'.repeat(256) };
    const providers = provider ? await providerLayer(host.infrastructure, modelSelection, generate, [
      'm'.repeat(257), longest.model,
    ]) : undefined;
    const services = providers && host.Domain.layer.pipe(Layer.provideMerge(host.selected), Layer.provideMerge(providers));
    const drain = providers ? await drainGeneration(Layer.empty) : await generationWorker(modelSelection.instanceId, generate);
    let next = 0;
    const read = (op: ReadOperation = readHostedSummary, input = {}) => Effect.gen(function* () {
      const runtime = yield* host.Runtime.FeatureRuntime;
      const result = yield* runtime.invoke({ ...identity, generation: runtime.catalog[0].generation, scope,
        requestId: 'read-' + ++next, operationId: op.localId, operationVersion: op.version, input }, host.principal);
      return result.value;
    });
    const configure = (input: object) => Effect.gen(function* () {
      const runtime = yield* host.Runtime.FeatureRuntime;
      const id = 'configure-' + ++next;
      yield* (yield* host.Domain.DomainCommit).execute({ ...identity, generation: runtime.catalog[0].generation, scope,
        commandId: id, requestId: id, domainId: 'summary', commandName: configureHostedSummary.localId,
        commandVersion: configureHostedSummary.version, input }, host.principal);
    });
    if (phase === 0) return host.run(Effect.gen(function* () {
      yield* host.createProject;
      const sink = yield* host.Sink.EventSinkV2;
      yield* sink.write({ events: [host.threadCreated(scope)] });
      const choices: unknown = yield* read(generationModels);
      assert.ok(Schema.is(generationModels.output)(choices));
      let selected: typeof modelSelection & { source?: 'provider'; revision?: string } = modelSelection;
      if (provider) {
        assert.deepEqual(choices.map(({ revision, ...choice }) => choice), [modelSelection, longest]);
        assert.ok(choices[0]);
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
      requireRecord(duplicate);
      assert.equal(duplicate.pluginError, 'already-enabled');
      assert.deepEqual(yield* read(), { state: 'empty', modelSelection: selected });
      const turn = exchange(scope.threadId, 2, yield* DateTime.now);
      yield* sink.write({ events: [turn.started] });
      yield* sink.write({ events: turn.terminal });
      if (concurrent) {
        const nextRun = exchange(scope.threadId, 3, turn.duplicate.occurredAt);
        assert.ok(nextRun.terminal[0]);
        duringGeneration = sink.write({ events: startAttempt(nextRun.started, {
          attemptId: 'next-attempt', providerThreadId: 'existing-provider', messageId: nextRun.terminal[0].payload.id,
        }) });
      }
      assert.equal(yield* drain, 1);
      assert.equal(calls.length, 1);
      assert.ok(calls[0]);
      if (provider) assert.match(calls[0].cwd, /t3-feature-/);
      else assert.equal(calls[0].cwd, '');
      assert.deepEqual(calls[0].modelSelection, modelSelection);
      assert.deepEqual(promptRows(calls[0].prompt).map(row => row.text), [question, answer]);
      const report = yield* read();
      assert.equal(report.state, 'ready');
      assert.deepEqual(report.summary.modelSelection, selected);
      assert.equal(report.summary.statements[0].text, 'Persist the decision.');
      const source = { key: report.summary.statements[0].sourceKeys[0], revision: report.summary.revision };
      assert.deepEqual(yield* read(hostedSummarySourceDefinition, source), { state: 'ready', text: question });
      return { source, startedAt: DateTime.formatIso(turn.started.occurredAt), selected };
    }), services);

    assert.ok(Schema.is(Schema.Struct({
      source: hostedSummarySourceDefinition.input, startedAt: Schema.String, selected: Schema.Unknown,
    }))(previous));
    const { source, startedAt, selected } = previous;
    const turn = exchange(scope.threadId, 2, DateTime.makeUnsafe(startedAt));
    if (mode === 'generator') {
      // An existing opt-in can still carry the retired marker after a host restart.
      const db = new DatabaseSync(join(dirname(host.workspaceRoot), 'host.sqlite'));
      try {
        const persisted = db.prepare(`UPDATE plugin_domain_aggregates
          SET snapshot_json = json_set(snapshot_json, '$.state.tracksLatestAttempt', json('true'))
          WHERE plugin_id = ? AND domain_id = ? AND thread_id = ?`)
          .run(identity.pluginId, hostedSummaryDomain.localId, scope.threadId);
        assert.equal(persisted.changes, 1);
      } finally { db.close(); }
    }

    await host.run(Effect.gen(function* () {
      const sink = yield* host.Sink.EventSinkV2;
      yield* sink.write({ events: [turn.duplicate] });
      assert.equal(yield* drain, 0);
      assert.equal(calls.length, 0);
      assert.equal((yield* read()).summary.revision, source.revision);
      const match = { runId: turn.started.runId, revision: source.revision };
      const matches: unknown = yield* read(hostedSummaryHistoryDefinition, { query: 'persist decision' });
      assert.ok(Schema.is(hostedSummaryHistoryDefinition.output)(matches));
      assert.equal(matches.state, 'matches');
      assert.deepEqual(matches.summaries.map(({ runId, revision }) => ({ runId, revision })), [match]);
      const expanded: unknown = yield* read(hostedSummaryHistoryDefinition, match);
      assert.ok(Schema.is(hostedSummaryHistoryDefinition.output)(expanded));
      assert.equal(expanded.state, 'ready');
      assert.deepEqual(expanded.excerpts.map(item => item.text), [question, answer]);
      assert.equal(expanded.truncated, false);

      const coordinator = yield* host.ContextCoordinator;
      const nextRun = exchange(scope.threadId, 3, turn.duplicate.occurredAt);
      const direct = nextRun.terminal[0];
      assert.ok(direct);
      const text = 'tracedecay handoff';
      yield* sink.write({ events: [
        ...concurrent ? [] : startAttempt(nextRun.started, {
          attemptId: 'next-attempt', providerThreadId: 'existing-provider', messageId: direct.payload.id,
        }),
        { ...direct, payload: { ...direct.payload, text } },
      ] });
      const prepare = (fromRunOrdinal: number): Effect.Effect<Option.Option<{
        summary: string; isCurrent: () => Effect.Effect<boolean>;
      }>, unknown, unknown> => coordinator.prepareSessionTransition({
        turn: { threadId: scope.threadId, projectId, messageId: direct.payload.id, runId: nextRun.started.runId,
          attemptId: 'next-attempt', providerThreadId: 'existing-provider', nativeThreadId: 'native', phase: 'start', text },
        coverage: Effect.succeed({ fromRunOrdinal, throughRunOrdinal: 2 }),
        budgetBytes: 65_536,
      });
      assert.ok(Option.isNone(yield* prepare(1)), 'the first run has no publication');
      const handoff = Option.getOrThrow(yield* prepare(2));
      assert.match(handoff.summary, /Persist the decision/);
      assert.ok(handoff.summary.includes(source.key));
      assert.equal(yield* handoff.isCurrent(), true);
      yield* sink.write({ events: [turn.edited] });
      assert.equal(yield* handoff.isCurrent(), false);
      assert.ok(Option.isNone(yield* prepare(2)));
      assert.deepEqual(yield* read(hostedSummaryHistoryDefinition, match), { state: 'stale' });
      assert.deepEqual((yield* read(hostedSummaryHistoryDefinition, { query: 'persist' })).summaries, []);
      assert.deepEqual(yield* read(), { state: 'stale', modelSelection: selected });
      assert.deepEqual(yield* read(hostedSummarySourceDefinition, source), { state: 'stale' });
      yield* configure({ enabled: false });
      assert.deepEqual(yield* read(), { state: 'disabled' });
      assert.deepEqual(yield* read(hostedSummarySourceDefinition, source), { state: 'unavailable' });
      assert.deepEqual(yield* read(hostedSummaryHistoryDefinition, match), { state: 'disabled' });
      assert.equal(calls.length, 0);
    }), services);
  });
}

test('a missing T3 generator leaves a visible failure and never falls back to another provider',
  { skip: !process.env.T3_ROOT, timeout: 60000 }, async t => {
    const projectId = 'missing-generator';
    const host = await summaryFixtureHost(t, projectId);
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
      assert.deepEqual(value, { state: 'empty', modelSelection, generationIssue: 'generator-unavailable',
        latestCompletedAt: DateTime.formatIso(turn.duplicate.occurredAt),
        latestRun: { runId: turn.started.runId, ordinal: 1, status: 'generation-failed' } });
    }));
  });

test('an interrupted summary is visible after startup reconciliation and the next eligible run sends once',
  { skip: !process.env.T3_ROOT, timeout: 60000, phases: 2 }, async (t, { root, phase, previous }) => {
    const projectId = 'interrupted-summary';
    const host = await summaryFixtureHost(t, projectId, root);
    const scope = { environmentId: host.environmentId, projectId, threadId: 'conversation' };
    const entered = Deferred.makeUnsafe<void>();
    let calls = 0;
    const drain = await generationWorker(modelSelection.instanceId, ({ prompt }: GenerationRequest) => Effect.gen(function* () {
      calls++;
      if (phase === 0) {
        yield* Deferred.succeed(entered, undefined);
        return yield* Effect.never;
      }
      const [first] = promptRows(prompt);
      assert.ok(first?.key);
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
    if (phase === 0) return host.run(Effect.gen(function* () {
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
      assert.equal(calls, 1);
      return DateTime.formatIso(turn.started.occurredAt);
    }));
    assert.ok(typeof previous === 'string');
    const first = exchange(scope.threadId, 1, DateTime.makeUnsafe(previous));
    const { EffectOutboxV2 } = await serverImports().load('orchestration-v2/EffectOutbox');
    await host.run(Effect.gen(function* () {
      yield* (yield* EffectOutboxV2).reconcileAfterProcessLoss;
      const interrupted = { state: 'empty', modelSelection, generationIssue: 'interrupted',
        latestRun: { runId: first.started.runId, ordinal: 1, status: 'generation-failed' } };
      {
        const { stopped, choices, continuation, dismissible, ...report } = yield* read;
        assert.deepEqual(dismissible.map((item: { runId: string; confirm: boolean }) => [item.runId, item.confirm]), [[first.started.runId, true]]);
        assert.deepEqual(report, interrupted);
        assert.deepEqual(stopped, [{ runId: first.started.runId, reason: 'answer-lost', saved: 0, calls: 2 }]);
        assert.equal(choices[0].runId, first.started.runId);
        assert.ok(continuation.key);
      }
      const sink = yield* host.Sink.EventSinkV2;
      yield* sink.write({ events: [first.duplicate] });
      yield* drain;
      assert.equal(calls, 0, 'the requeued task may settle without another request');
      {
        const { stopped, choices, continuation, dismissible, ...report } = yield* read;
        assert.deepEqual(dismissible.map((item: { runId: string; confirm: boolean }) => [item.runId, item.confirm]), [[first.started.runId, true]]);
        assert.deepEqual(report, interrupted);
        assert.deepEqual(stopped, [{ runId: first.started.runId, reason: 'answer-lost', saved: 0, calls: 2 }]);
        assert.equal(choices[0].runId, first.started.runId);
        assert.ok(continuation.key);
      }
      const next = exchange(scope.threadId, 2, first.duplicate.occurredAt);
      yield* sink.write({ events: [next.started] });
      yield* sink.write({ events: next.terminal });
      assert.equal(yield* drain, 1);
      const ready = yield* read;
      assert.equal(ready.state, 'ready');
      assert.equal(ready.summary.runId, next.started.runId);
      assert.equal(ready.generationIssue, undefined);
      assert.equal(yield* drain, 0);
      assert.equal(calls, 1);
    }));
  });

test('T3 keeps a refused summary across a restart and continues it from one command',
  { skip: !process.env.T3_ROOT, timeout: 60000, phases: 2 }, async (t, { root, phase, previous = { prompts: [] } }) => {
    const projectId = 'paused-summary';
    const host = await summaryFixtureHost(t, projectId, root);
    const scope = { environmentId: host.environmentId, projectId, threadId: 'conversation' };
    assert.ok(Schema.is(Schema.Struct({
      prompts: Schema.Array(Schema.String), runId: Schema.optionalKey(Schema.String),
    }))(previous));
    const prompts = [...previous.prompts];
    let code = phase === 0 ? 'daily-limit' : undefined;
    const drain = await generationWorker(modelSelection.instanceId, ({ prompt }: GenerationRequest) => Effect.sync(() => {
      prompts.push(prompt);
      const rows = promptRows(prompt);
      const sourceKeys = [...new Set(promptSourceKeys(rows))];
      return { statements: [{ text: 'Persist the decision.', sourceKeys }] };
    }), Effect.suspend(() => code !== undefined && prompts.length >= 1 ? Effect.fail(refusal(code)) : Effect.void));
    let next = 0;
    const read = Effect.gen(function* () {
      const runtime = yield* host.Runtime.FeatureRuntime;
      return (yield* runtime.invoke({ ...identity, generation: runtime.catalog[0].generation, scope, requestId: `read-${phase}-${++next}`,
        operationId: readHostedSummary.localId, operationVersion: readHostedSummary.version, input: {} }, host.principal)).value;
    });
    const command = (commandName: string, input: object) => Effect.gen(function* () {
      const runtime = yield* host.Runtime.FeatureRuntime;
      const id = `${commandName}-${phase}-${++next}`;
      return yield* (yield* host.Domain.DomainCommit).execute({ ...identity, generation: runtime.catalog[0].generation, scope,
        commandId: id, requestId: id, domainId: 'summary', commandName, commandVersion: '1', input }, host.principal);
    });
    const waiting = { reason: 'daily-limit', resuming: false, runs: 1, savedSteps: 1, dropped: 0, nextCalls: 3 };
    if (phase === 0) return host.run(Effect.gen(function* () {
      yield* host.createProject;
      const sink = yield* host.Sink.EventSinkV2;
      yield* sink.write({ events: [host.threadCreated(scope)] });
      yield* command('configure', { enabled: true, multiStep: true, modelSelection });
      const turn = exchange(scope.threadId, 1, yield* DateTime.now, {
        input: { text: 'Please retain the evidence. '.repeat(500) }, replies: [{ text: 'The public tests passed. '.repeat(500) }],
      });
      yield* sink.write({ events: [turn.started] });
      yield* sink.write({ events: turn.terminal });
      assert.equal(yield* drain, 2, 'one paid step and one refused step, with no T3 retry');
      assert.equal(prompts.length, 1);
      assert.deepEqual((yield* read).paused, waiting);
      assert.equal(yield* drain, 0, 'nothing wakes a paused summary');
      return { prompts, runId: turn.started.runId };
    }));
    await host.run(Effect.gen(function* () {
      assert.deepEqual((yield* read).paused, waiting);
      const { continuation, next: targetRun } = yield* read;
      yield* command('resume', { continuation, target: targetRun, action: 'continue' });
      assert.equal((yield* read).paused.resuming, true);
      const stale = yield* command('resume', { continuation, target: targetRun, action: 'continue' }).pipe(Effect.flip);
      requireRecord(stale);
      assert.equal(stale.pluginError, 'stale-view');
      assert.equal(yield* drain, 2);
      const report = yield* read;
      assert.deepEqual([report.state, report.paused, report.summary.runId], ['ready', undefined, previous.runId]);
      assert.equal(prompts.length, 3);
      assert.equal(new Set(prompts).size, 3, 'the finished step is not requested again');
      const conflict = yield* command('resume', { continuation, target: targetRun, action: 'continue' }).pipe(Effect.flip);
      requireRecord(conflict);
      assert.equal(conflict.code, 'conflict');
    }));
  });

const longTurn = (ordinal: number, at: DateTime.DateTime) => exchange('conversation', ordinal, at, {
  input: { text: `Turn ${ordinal}. ` + 'Please retain the evidence. '.repeat(500) },
  replies: [{ text: `Reply ${ordinal}. ` + 'The public tests passed. '.repeat(500) }],
});

/** One thread with multi-step summaries. `prompts` collects every request the model receives. */
async function summaryThread(t: TestContext, {
  projectId, root, phase, prompts, during = () => Effect.void, beforeCommit,
}: {
  projectId: string;
  root: string;
  phase: number;
  prompts: string[];
  during?: (count: number) => Effect.Effect<unknown, unknown, unknown>;
  beforeCommit?: () => Effect.Effect<unknown, unknown, unknown>;
}) {
  const host = await summaryFixtureHost(t, projectId, root);
  const scope = { environmentId: host.environmentId, projectId, threadId: 'conversation' };
  const { SqlClient }: { SqlClient: typeof SqlService } = await import(serverImports().require.resolve('effect/sql/SqlClient'));
  // One effect per drain, so a test can act between a task and its retry.
  const step = await generationWorker(modelSelection.instanceId, ({ prompt }: GenerationRequest) => Effect.gen(function* () {
    prompts.push(prompt);
    yield* during(prompts.length);
    const rows = promptRows(prompt);
    return { statements: [{ text: 'Persist the decision.',
      sourceKeys: [...new Set(promptSourceKeys(rows))] }] };
  }), undefined, { maxEffects: 1, beforeCommit });
  let next = 0;
  const invoke = (operation: ReadOperation = readHostedSummary, input = {}) => Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime;
    return (yield* runtime.invoke({ ...identity, generation: runtime.catalog[0].generation, scope, requestId: `read-${phase}-${++next}`,
      operationId: operation.localId, operationVersion: operation.version, input }, host.principal)).value;
  });
  const configure = (enabled: boolean) => Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime;
    const id = `configure-${phase}-${++next}`;
    yield* (yield* host.Domain.DomainCommit).execute({ ...identity, generation: runtime.catalog[0].generation, scope, commandId: id, requestId: id,
      domainId: 'summary', commandName: 'configure', commandVersion: '1', input: enabled ? { enabled, multiStep: true, modelSelection } : { enabled } }, host.principal);
  });
  const complete = (turn: ReturnType<typeof exchange>) => Effect.gen(function* () {
    const sink = yield* host.Sink.EventSinkV2;
    yield* sink.write({ events: [turn.started] });
    yield* sink.write({ events: turn.terminal });
  });
  const settle = Effect.gen(function* () { while ((yield* step) > 0); });
  const calls = Effect.gen(function* () {
    const sql = yield* SqlClient;
    const [row] = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM t3_feature_provider_dispatches`;
    assert.ok(row);
    return row.n;
  });
  return { host, scope, SqlClient, step, settle, invoke, configure, complete, calls };
}

test('Stop cancels the real queued task despite newer steps and unrelated writes', { skip: !process.env.T3_ROOT, timeout: 60000 },
  async (t, { root, phase }) => {
    const prompts: string[] = [];
    const { host, scope, SqlClient, step, settle, invoke, configure, complete, calls } =
      await summaryThread(t, { projectId: 'summary-stop', root, phase, prompts });
    await host.run(Effect.gen(function* () {
      yield* host.createProject;
      yield* (yield* host.Sink.EventSinkV2).write({ events: [host.threadCreated(scope)] });
      yield* configure(true);
      yield* complete(longTurn(1, yield* DateTime.now));
      assert.equal(yield* step, 1);
      const { continuation, current } = yield* invoke();
      assert.ok(current);
      assert.equal(yield* step, 1);
      const sql = yield* SqlClient;
      const [job] = yield* sql`SELECT effect_id FROM orchestration_v2_effect_outbox
        WHERE effect_type = 'plugin.task' AND status = 'pending' AND json_extract(payload_json, '$.domainId') = 'summary'`;
      assert.ok(job);
      yield* sql`UPDATE plugin_project_collections SET revision = revision + 1 WHERE collection_id = 'summaries'`;
      const runtime = yield* host.Runtime.FeatureRuntime;
      const execute = (id: string, input: object) => Effect.gen(function* () {
        yield* (yield* host.Domain.DomainCommit).execute({ ...identity, generation: runtime.catalog[0].generation, scope,
          commandId: id, requestId: id, domainId: 'summary', commandName: 'resume', commandVersion: '1', input }, host.principal);
      });
      yield* execute('stop', { continuation, target: current, action: 'stop' });
      assert.equal((yield* sql`SELECT status FROM orchestration_v2_effect_outbox WHERE effect_id = ${job.effect_id}`)[0]?.status, 'cancelled');
      yield* settle;
      assert.deepEqual([prompts.length, yield* calls], [2, 2]);
      const stopped = yield* invoke();
      assert.equal(stopped.paused.savedSteps, 2);
      yield* sql`UPDATE plugin_project_collections SET revision = revision + 1 WHERE collection_id = 'summaries'`;
      yield* execute('continue', { continuation: stopped.continuation, target: stopped.next, action: 'continue' });
      yield* settle;
      assert.equal((yield* invoke()).state, 'ready');
      assert.deepEqual([prompts.length, yield* calls, new Set(prompts).size], [3, 3, 3]);
    }));
  });

for (const published of [false, true]) test(published
  ? 'Stop after publication but before the task scope closes leaves automatic summaries resumable'
  : 'Stop during real failed-turn settlement leaves automatic summaries resumable',
  { skip: !process.env.T3_ROOT, timeout: 60000 }, async (t, { root, phase }) => {
    const prompts: string[] = [];
    const entered = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    const wait = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)));
    let block = false;
    const { host, scope, step, settle, invoke, configure, complete, calls } =
      await summaryThread(t, { projectId: 'summary-stop-settling', root, phase, prompts,
        // Finalizers run in reverse order. Hold the committed task just before it releases the thread.
        beforeCommit: () => !block ? Effect.void : published ? Effect.addFinalizer(() => wait) : wait });
    await host.run(Effect.gen(function* () {
      yield* host.createProject;
      yield* (yield* host.Sink.EventSinkV2).write({ events: [host.threadCreated(scope)] });
      yield* configure(true);
      yield* complete(longTurn(1, yield* DateTime.now));
      assert.equal(yield* step, 1);
      const { current, continuation } = yield* invoke();
      assert.equal(current.runId, 'run-1');
      if (published) assert.equal(yield* step, 1);
      else {
        yield* settle;
        yield* complete(exchange(scope.threadId, 2, yield* DateTime.now, { status: 'failed', replies: [] }));
      }
      block = true;
      const settling = yield* Effect.forkChild(step);
      const runtime = yield* host.Runtime.FeatureRuntime;
      const command = (action: string, target: unknown) => Effect.gen(function* () {
        return yield* (yield* host.Domain.DomainCommit).execute({ ...identity, generation: runtime.catalog[0].generation, scope,
          commandId: action, requestId: action, domainId: 'summary', commandName: 'resume', commandVersion: '1',
          input: { action, continuation, target } }, host.principal);
      });
      try {
        yield* Deferred.await(entered).pipe(Effect.timeout('8 seconds'));
        assert.equal((yield* invoke()).summary.runId, 'run-1');
        yield* command('stop', current);
      } finally {
        block = false;
        yield* Deferred.succeed(release, undefined);
      }
      yield* Fiber.join(settling);
      yield* settle;
      const stopped = yield* invoke();
      assert.equal(stopped.summary.runId, 'run-1');
      assert.equal(stopped.suspended.runId, undefined);
      assert.equal(stopped.suspended.held, false);
      assert.equal(stopped.dismissible, undefined);
      yield* command('automatic', { revision: stopped.suspended.revision });
      assert.equal((yield* invoke()).suspended, undefined);
      assert.deepEqual([prompts.length, yield* calls], [3, 3]);
    }));
  });

test('Stop survives a later completion and a host restart in both directions',
  { skip: !process.env.T3_ROOT, timeout: 60000, phases: 3 }, async (t, { root, phase }) => {
    const prompts: string[] = [];
    const { host, scope, step, settle, invoke, configure, complete, calls } =
      await summaryThread(t, { projectId: 'summary-suspended', root, phase, prompts });
    await host.run(Effect.gen(function* () {
      const runtime = yield* host.Runtime.FeatureRuntime;
      const command = (action: string, target: unknown, continuation?: unknown) => Effect.gen(function* () {
        yield* (yield* host.Domain.DomainCommit).execute({ ...identity, generation: runtime.catalog[0].generation, scope,
          commandId: action, requestId: action, domainId: 'summary', commandName: 'resume', commandVersion: '1',
          input: { action, target, continuation } }, host.principal);
      });
      if (phase === 0) {
        yield* host.createProject;
        yield* (yield* host.Sink.EventSinkV2).write({ events: [host.threadCreated(scope)] });
        yield* configure(true);
        yield* complete(longTurn(1, yield* DateTime.now));
        assert.equal(yield* step, 1);
        const { current, continuation } = yield* invoke();
        yield* command('stop', current, continuation);
        assert.equal(yield* calls, 1);
      } else if (phase === 1) {
        yield* complete(longTurn(2, yield* DateTime.now));
        yield* settle;
        assert.deepEqual([prompts.length, yield* calls], [0, 1]);
      } else {
        const { suspended, next, paused, continuation } = yield* invoke();
        assert.deepEqual([suspended.runId, next.runId, paused.savedSteps], ['run-1', 'run-1', 1]);
        yield* command('continue', next, continuation);
        yield* settle;
        assert.equal((yield* invoke()).summary.runId, 'run-1');
        assert.deepEqual([prompts.length, yield* calls], [2, 3]);
      }
    }));
  });

test('the real host commits a confirmed dismissal without another model request',
  { skip: !process.env.T3_ROOT, timeout: 60000, phases: 2 }, async (t, { root, phase }) => {
    const prompts: string[] = [];
    const { host, scope, step, settle, invoke, configure, complete, calls } =
      await summaryThread(t, { projectId: 'summary-dismiss', root, phase, prompts });
    await host.run(Effect.gen(function* () {
      if (!phase) {
        yield* host.createProject;
        yield* (yield* host.Sink.EventSinkV2).write({ events: [host.threadCreated(scope)] });
        yield* configure(true);
        yield* complete(longTurn(1, yield* DateTime.now));
        assert.equal(yield* step, 1);
        const runtime = yield* host.Runtime.FeatureRuntime;
        const execute = (id: string, input: object) => Effect.gen(function* () {
          yield* (yield* host.Domain.DomainCommit).execute({ ...identity, generation: runtime.catalog[0].generation, scope,
            commandId: id, requestId: id, domainId: 'summary', commandName: 'resume', commandVersion: '1', input }, host.principal);
        });
        const { current, continuation } = yield* invoke();
        yield* execute('stop', { action: 'stop', continuation, target: current });
        const { dismissible: [target] } = yield* invoke();
        assert.equal(target.saved, 1);
        const input = { action: 'dismiss', target, continuation };
        const refused = yield* Effect.exit(execute('unconfirmed', { ...input, confirmed: false }));
        assert.equal(refused._tag, 'Failure', 'a paid dismissal requires confirmation');
        assert.equal(commandError(refused.cause)?.code, 'conflict');
        yield* execute('confirmed', { ...input, confirmed: true });
      }
      yield* settle;
      const report = yield* invoke();
      assert.equal(report.state, 'empty');
      assert.equal(report.suspended.held, false);
      assert.equal(report.dismissible, undefined);
      assert.equal(yield* calls, 1);
    }));
  });

test('the real host refuses Continue for a stopped run that only offers Start again', { skip: !process.env.T3_ROOT, timeout: 60000 },
  async (t, { root, phase }) => {
    const prompts: string[] = [];
    const { host, scope, SqlClient, step, settle, invoke, configure, complete, calls } =
      await summaryThread(t, { projectId: 'summary-start-again', root, phase, prompts });
    await host.run(Effect.gen(function* () {
      yield* host.createProject;
      yield* (yield* host.Sink.EventSinkV2).write({ events: [host.threadCreated(scope)] });
      yield* configure(true);
      yield* complete(longTurn(1, yield* DateTime.now));
      assert.equal(yield* step, 1);
      const runtime = yield* host.Runtime.FeatureRuntime;
      const execute = (id: string, input: object) => Effect.gen(function* () {
        yield* (yield* host.Domain.DomainCommit).execute({ ...identity, generation: runtime.catalog[0].generation, scope,
          commandId: id, requestId: id, domainId: 'summary', commandName: 'resume', commandVersion: '1', input }, host.principal);
      });
      const { continuation, current } = yield* invoke();
      yield* execute('stop', { continuation, target: current, action: 'stop' });
      yield* settle;
      const sent = prompts.length;
      // The run ends with a reason that only allows Start again (as text-changed does after an upgrade).
      const sql = yield* SqlClient;
      const path = `$.state.runs."${current.runId}"`;
      yield* sql`UPDATE plugin_domain_aggregates SET snapshot_json =
        json_set(snapshot_json, ${path + '.place'}, 'stopped', ${path + '.reason'}, 'text-changed')
        WHERE domain_id = 'summary'`;
      const view = yield* invoke();
      assert.deepEqual(view.stopped?.map((run: { reason: string }) => run.reason), ['text-changed']);
      const target = view.choices.find((run: { runId: string }) => run.runId === current.runId);
      const exit = yield* Effect.exit(execute('forged-continue', { continuation: view.continuation, target, action: 'continue' }));
      assert.equal(exit._tag, 'Failure', 'the host accepted Continue on a run that only offers Start again');
      assert.equal(commandError(exit.cause)?.pluginError ?? JSON.stringify(exit.cause).match(/nothing-paused/)?.[0], 'nothing-paused');
      yield* settle;
      assert.deepEqual([prompts.length, yield* calls], [sent, sent]);
    }));
  });

for (const paid of [0, 1]) test(`a task queued by beta.142 with ${paid} accepted step${paid === 1 ? '' : 's'} runs after the upgrade`,
  { skip: !process.env.T3_ROOT, timeout: 60000, phases: 2 }, async (t, { root, phase }) => {
    const prompts: string[] = [];
    const { host, scope, SqlClient, step, settle, invoke, configure, complete, calls } =
      await summaryThread(t, { projectId: 'summary-upgrade', root, phase, prompts });
    await host.run(Effect.gen(function* () {
      if (phase === 0) {
        yield* host.createProject;
        yield* (yield* host.Sink.EventSinkV2).write({ events: [host.threadCreated(scope)] });
        yield* configure(true);
        yield* complete(longTurn(1, yield* DateTime.now));
        if (paid) assert.equal(yield* step, 1);
        const sql = yield* SqlClient;
        // Restore the released wire shape. Its tasks had no continuation ticket, and
        // the aggregate had no run index. Keep the real outbox policy and claim.
        const rows = yield* sql`UPDATE orchestration_v2_effect_outbox SET payload_json =
          json_set(json_remove(payload_json, '$.task.payload.ticket'), '$.stateVersion', 2, '$.releaseId', 'tracedecay-v40')
          WHERE effect_type = 'plugin.task' AND status = 'pending' AND json_extract(payload_json, '$.domainId') = 'summary'
          RETURNING effect_id`;
        assert.equal(rows.length, 1);
        yield* sql`UPDATE plugin_domain_aggregates SET state_version = 2, snapshot_json =
          json_set(json_remove(snapshot_json, '$.state.runs', '$.state.through'), '$.stateVersion', 2)
          WHERE domain_id = 'summary'`;
        yield* sql`UPDATE plugin_project_records SET value_json = json_remove(value_json, '$.starts', '$.requestId', '$.origin')
          WHERE collection_id = 'summaries'`;
        assert.equal(prompts.length, paid);
        return;
      }
      yield* settle;
      if (!paid) {
        // A terminal task is tied to its release. The host cancels it before
        // entering the handler. A regular continuation has no such restriction.
        const sql = yield* SqlClient;
        const [old] = yield* sql`SELECT status FROM orchestration_v2_effect_outbox
          WHERE effect_type = 'plugin.task' AND json_extract(payload_json, '$.domainId') = 'summary'`;
        assert.equal(old?.status, 'cancelled');
        const { continuation, next, paused } = yield* invoke();
        assert.deepEqual([next.runId, paused.reason, paused.savedSteps, yield* calls], ['run-1', 'not-started', 0, 0]);
        const runtime = yield* host.Runtime.FeatureRuntime;
        yield* (yield* host.Domain.DomainCommit).execute({ ...identity, generation: runtime.catalog[0].generation, scope,
          commandId: 'recover', requestId: 'recover', domainId: 'summary', commandName: 'resume', commandVersion: '1',
          input: { action: 'continue', target: next, continuation } }, host.principal);
        yield* settle;
      }
      const report = yield* invoke();
      assert.equal(report.state, 'ready');
      assert.deepEqual([prompts.length, yield* calls], [3 - paid, 3]);
    }));
  });

test('a storage conflict after a saved answer resumes the finished steps through a restart',
  { skip: !process.env.T3_ROOT, timeout: 60000, phases: 2 }, async (t, { root, phase, previous }) => {
    const prompts: string[] = [];
    let conflicts = 0;
    let conflict: Effect.Effect<void, unknown, unknown> = Effect.void;
    const thread = await summaryThread(t, { projectId: 'summary-conflict', root, phase, prompts, beforeCommit: () => Effect.suspend(() => conflict) });
    const { host, SqlClient, step, settle, invoke, complete, calls } = thread;
    // Another writer changes the run's record after the plugin read it, and puts it back once T3 refused the commit.
    const sql = Effect.map(SqlClient, client => client);
    const record = Effect.gen(function* () {
      const client = yield* sql;
      const [row] = yield* client<{key: string; value: string}>`SELECT record_key AS key, value_json AS value FROM plugin_project_records
        WHERE collection_id = 'summaries' AND record_key LIKE 'run/%'`;
      assert.ok(row);
      return row;
    });
    const write = ({ key, value }: { key: string; value: string }) => Effect.flatMap(sql, client => client`UPDATE plugin_project_records SET value_json = ${value}
      WHERE collection_id = 'summaries' AND record_key = ${key}`);
    const withConflict = Effect.gen(function* () {
      const context = yield* Effect.context<SqlService>();
      let saved: { key: string; value: string } | undefined;
      conflict = Effect.gen(function* () {
        saved = yield* record;
        const value = JSON.parse(saved.value);
        yield* write({ key: saved.key, value: JSON.stringify({ ...value, ordinal: value.ordinal + 1 }) });
        conflicts++;
      }).pipe(Effect.provideContext(context));
      assert.equal(yield* step, 1);
      conflict = Effect.void;
      assert.ok(saved, 'the task reached its commit');
      yield* write(saved);
    });
    if (phase === 0) return host.run(Effect.gen(function* () {
      yield* host.createProject;
      yield* (yield* host.Sink.EventSinkV2).write({ events: [host.threadCreated(thread.scope)] });
      yield* thread.configure(true);
      const turn = longTurn(1, yield* DateTime.now);
      yield* complete(turn);
      yield* withConflict;
      assert.equal(prompts.length, 1, 'the first answer is saved, but moving to the next step conflicts');
      assert.equal(yield* step, 1);
      assert.equal(prompts.length, 1, 'the retry uses the saved answer');
      assert.equal(yield* step, 1);
      assert.equal(prompts.length, 2);
      yield* withConflict;
      assert.deepEqual([prompts.length, conflicts, yield* calls], [3, 2, 3]);
      const report = yield* invoke();
      assert.deepEqual([report.state, report.generationIssue, report.latestRun], ['empty', undefined, undefined], 'publishing conflicts, and nothing is shown as failed');
      return { runId: turn.started.runId };
    }));
    await host.run(Effect.gen(function* () {
      yield* settle;
      const report = yield* invoke();
      assert.ok(Schema.is(RunId)(previous));
      assert.deepEqual([report.state, report.summary.runId, report.paused, report.stopped], ['ready', previous.runId, undefined, undefined]);
      assert.deepEqual([prompts.length, yield* calls], [0, 3], 'no step is requested again');
      const { workflow } = report.summary;
      assert.equal(workflow.nodes.length, 3);
      for (const index of workflow.nodes.keys())
        assert.equal((yield* invoke(hostedSummaryHistoryDefinition, { runId: previous.runId, step: index })).state, 'ready');
    }));
  });

for (const moment of ['between two steps', 'during a request']) test(`turning summaries off ${moment} ends that permission for good, through a restart`,
  { skip: !process.env.T3_ROOT, timeout: 60000, phases: 2 }, async (t, { root, phase, previous }) => {
    const prompts: string[] = [];
    let during: Effect.Effect<void, unknown, unknown> = Effect.void;
    const { host, scope, step, settle, invoke, configure, complete, calls } = await summaryThread(t, {
      projectId: 'summary-withdrawal', root, phase, prompts, during: () => Effect.suspend(() => during) });
    const nothing = Effect.gen(function* () {
      const [sent, counted] = [prompts.length, yield* calls];
      yield* settle;
      assert.deepEqual([prompts.length, yield* calls], [sent, counted], 'nothing more is sent');
    });
    if (phase === 0) return host.run(Effect.gen(function* () {
      yield* host.createProject;
      yield* (yield* host.Sink.EventSinkV2).write({ events: [host.threadCreated(scope)] });
      yield* configure(true);
      const turn = longTurn(1, yield* DateTime.now);
      yield* complete(turn);
      if (moment === 'during a request') {
        const context = yield* Effect.context();
        during = configure(false).pipe(Effect.provideContext(context), Effect.orDie);
      }
      yield* step;
      if (moment === 'between two steps') yield* configure(false);
      assert.deepEqual([prompts.length, yield* calls], [1, 1]);
      during = Effect.void;
      yield* nothing;
      assert.deepEqual(yield* invoke(), { state: 'disabled' });
      yield* configure(true);
      yield* nothing;
      const report = yield* invoke();
      assert.deepEqual([report.state, report.paused, report.stopped], ['empty', undefined, undefined], 'the old work does not come back');
      return { prompts, runId: turn.started.runId };
    }));
    await host.run(Effect.gen(function* () {
      yield* nothing;
      assert.ok(Schema.is(RunPrompts)(previous));
      assert.notEqual((yield* invoke(hostedSummaryHistoryDefinition, { runId: previous.runId })).state, 'ready');
      const next = longTurn(2, yield* DateTime.now);
      yield* complete(next);
      yield* settle;
      const report = yield* invoke();
      assert.deepEqual([report.state, report.summary.runId], ['ready', next.started.runId], 'the new permission covers new runs');
      assert.deepEqual([prompts.length, yield* calls], [3, 4]);
      assert.equal(new Set([...previous.prompts, ...prompts]).size, 4, 'the first run is never requested again');
      assert.notEqual((yield* invoke(hostedSummaryHistoryDefinition, { runId: previous.runId })).state, 'ready');
    }));
  });

for (const [resumed, held] of [[true, 2], [false, 1], [false, 2], [false, 3]]) test(`a run that completes during ${resumed ? 'a resumed' : 'fresh'} request ${held} keeps the paid answer and gets its own summary`,
  { skip: !process.env.T3_ROOT, timeout: 60000 }, async (t, { root }) => {
    const host = await summaryFixtureHost(t, `overlapping-summary-${resumed}-${held}`, root);
    const scope = { environmentId: host.environmentId, projectId: `overlapping-summary-${resumed}-${held}`, threadId: 'conversation' };
    const prompts: string[] = [];
    const arrived = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    let refuse = resumed;
    const drain = await generationWorker(modelSelection.instanceId, ({ prompt }: GenerationRequest) => Effect.gen(function* () {
      prompts.push(prompt);
      const rows = promptRows(prompt);
      // Hold one request of the first run until the next run has completed.
      if (prompts.length === held) yield* Deferred.succeed(arrived, undefined).pipe(Effect.andThen(Deferred.await(release)));
      return { statements: [{ text: 'Persist the decision.',
        sourceKeys: [...new Set(promptSourceKeys(rows))] }] };
    }), Effect.suspend(() => refuse && prompts.length >= 1 ? Effect.fail(refusal('daily-limit')) : Effect.void));
    const settle = Effect.gen(function* () { while ((yield* drain) > 0); });
    let next = 0;
    await host.run(Effect.gen(function* () {
      yield* host.createProject;
      const sink = yield* host.Sink.EventSinkV2;
      yield* sink.write({ events: [host.threadCreated(scope)] });
      const runtime = yield* host.Runtime.FeatureRuntime;
      const target = { ...identity, generation: runtime.catalog[0].generation, scope };
      const command = (commandName: string, input: object) => Effect.gen(function* () {
        const id = commandName + ++next;
        yield* (yield* host.Domain.DomainCommit).execute({ ...target, commandId: id, requestId: id, domainId: 'summary',
          commandName, commandVersion: '1', input }, host.principal);
      });
      const complete = (ordinal: number, repeats: number) => Effect.gen(function* () {
        const turn = exchange(scope.threadId, ordinal, yield* DateTime.now, {
          input: { text: 'Please retain the evidence. '.repeat(repeats) }, replies: [{ text: 'The public tests passed. '.repeat(repeats) }] });
        yield* sink.write({ events: [turn.started] });
        yield* sink.write({ events: turn.terminal });
      });
      yield* command('configure', { enabled: true, multiStep: true, modelSelection });
      yield* complete(1, 500);
      if (resumed) {
        yield* settle;
        assert.equal(prompts.length, 1);
        refuse = false;
        const { continuation, next: targetRun } = (yield* runtime.invoke({ ...target, requestId: 'before-resume', operationId: readHostedSummary.localId,
          operationVersion: readHostedSummary.version, input: {} }, host.principal)).value;
        yield* command('resume', { continuation, target: targetRun, action: 'continue' });
      }
      const chain = yield* Effect.forkScoped(settle);
      yield* Deferred.await(arrived).pipe(Effect.timeout('8 seconds'));
      yield* complete(2, 1);
      const other = yield* Effect.forkScoped(settle);
      yield* Effect.sleep('300 millis');
      assert.equal(prompts.length, held, 'the new run waits for the answer in progress');
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(chain);
      yield* Fiber.join(other);
      yield* settle;
      const report = (yield* runtime.invoke({ ...target, requestId: 'read', operationId: readHostedSummary.localId,
        operationVersion: readHostedSummary.version, input: {} }, host.principal)).value;
      assert.deepEqual([report.state, report.summary.ordinal, report.paused, report.stopped, report.generationIssue],
        ['ready', 2, undefined, undefined, undefined]);
      assert.equal(prompts.length, 4, 'three steps for the first run and one for the second');
      assert.equal(new Set(prompts).size, 4);
      const older = (yield* runtime.invoke({ ...target, requestId: 'history', operationId: hostedSummaryHistoryDefinition.localId,
        operationVersion: hostedSummaryHistoryDefinition.version, input: { query: 'decision' } }, host.principal)).value;
      assert.deepEqual(older.summaries.map(({ ordinal }: { ordinal: number }) => ordinal), [2, 1]);
    }).pipe(Effect.scoped));
  });

test('hosted finalization scopes delegated inputs and reports partial, skipped and failed runs',
  { skip: !process.env.T3_ROOT, timeout: 60000, phases: 2 }, async (t, { root, phase, previous }) => {
    const projectId = 'summary-coverage';
    const host = await summaryFixtureHost(t, projectId, root);
    const parent = { environmentId: host.environmentId, projectId, threadId: 'parent' };
    const child = { ...parent, threadId: 'child' };
    const prompts: (readonly PromptRow[])[] = [];
    const drain = await generationWorker(modelSelection.instanceId, ({ prompt }: GenerationRequest) => Effect.sync(() => {
      assert.ok(Buffer.byteLength(prompt) < 24_000);
      const sources = promptRows(prompt);
      prompts.push(sources);
      return { statements: [{ text: 'The verified messages record a decision.', sourceKeys: promptSourceKeys(sources) }] };
    }));
    const command = (scope: Scope, input: { enabled: boolean }) => Effect.gen(function* () {
      const runtime = yield* host.Runtime.FeatureRuntime;
      const id = `${scope.threadId}-${input.enabled}`;
      return yield* (yield* host.Domain.DomainCommit).execute({ ...identity, generation: runtime.catalog[0].generation,
        scope, commandId: id, requestId: id, domainId: 'summary', commandName: configureHostedSummary.localId,
        commandVersion: configureHostedSummary.version, input }, host.principal);
    });
    const read = (scope: Scope, op: ReadOperation = readHostedSummary, input = {}) => Effect.gen(function* () {
      const runtime = yield* host.Runtime.FeatureRuntime;
      return (yield* runtime.invoke({ ...identity, generation: runtime.catalog[0].generation, scope,
        requestId: 'coverage-' + scope.threadId, operationId: op.localId, operationVersion: op.version, input }, host.principal)).value;
    });
    const settle = (scope: Scope, ordinal: number, options?: ExchangeOptions) => Effect.gen(function* () {
      const sink = yield* host.Sink.EventSinkV2;
      const observed = { runId: `${scope.threadId}-run-${ordinal}`, ...options };
      const turn = exchange(scope.threadId, ordinal, yield* DateTime.now, observed);
      yield* sink.write({ events: [turn.started] });
      yield* sink.write({ events: turn.terminal });
      assert.equal(yield* drain, 1);
      return turn.started.runId;
    });
    const delegated = { createdBy: 'agent', creationSource: 'mcp', senderThreadId: parent.threadId, text: 'Investigate the store.' };
    const enabled = { enabled: true, modelSelection };
    const long = '🌱 '.repeat(6_000);
    if (phase === 0) return host.run(Effect.gen(function* () {
      yield* host.createProject;
      const sink = yield* host.Sink.EventSinkV2;
      yield* sink.write({ events: [host.threadCreated(parent), host.threadCreated(child, {
        createdBy: 'agent', creationSource: 'mcp', forkedFrom: { type: 'node', nodeId: 'parent-task' },
        lineage: { parentThreadId: parent.threadId, relationshipToParent: 'subagent', rootThreadId: parent.threadId },
      })] });
      yield* command(parent, enabled);
      yield* settle(child, 1, { input: delegated });
      assert.deepEqual(yield* read(child), { state: 'disabled' });
      assert.equal(prompts.length, 0);

      yield* settle(parent, 1, {
        replies: [
          { text: 'Private progress.', phase: 'commentary' },
          { text: 'Private side notification.', notification: { source: { kind: 'system' }, outcome: 'updated', summary: 'wake' } },
          { text: answer },
        ],
        extraItems: [
          { type: 'command_execution', input: 'Private command', output: 'Private tool output. '.repeat(40_000) },
          { type: 'reasoning', text: 'Private hidden reasoning.', streaming: false },
          { type: 'notification', source: { kind: 'system' }, outcome: 'updated', summary: 'Private notice.' },
        ],
      });
      assert.ok(prompts[0]);
      assert.deepEqual(prompts[0].map(({ text }) => text), [question, answer]);
      const ordinary = yield* read(parent);
      assert.equal(ordinary.state, 'ready');
      assert.deepEqual(ordinary.summary.coverage, { omittedMessages: 0, clippedMessages: 0, excludedMessages: 2, otherItems: 3 });

      const longRun = yield* settle(parent, 2, { input: { text: long + 'Full initiating text.' }, replies: [
        ...Array.from({ length: 15 }, (_, index) => ({ text: `Earlier answer ${index}` })),
        { text: long + 'Full final answer.' },
      ] });
      const bounded = yield* read(parent);
      assert.equal(bounded.summary.runId, longRun);
      assert.ok(prompts[1]);
      assert.equal(bounded.summary.coverage.omittedMessages, 17 - prompts[1].length);
      assert.equal(bounded.summary.coverage.clippedMessages, 2);
      assert.ok(prompts[1].length <= 12 && prompts[1].every(({ text }) => typeof text === 'string' && text.isWellFormed()));
      const shortExpansion = yield* read(parent, hostedSummaryHistoryDefinition, { runId: longRun, maxChars: 48 });
      assert.equal(shortExpansion.state, 'ready');
      assert.ok(shortExpansion.truncated && shortExpansion.excerpts.every(({ text }: { text: string }) => typeof text === 'string' && text.isWellFormed()));
      assert.equal(shortExpansion.summary.revision, bounded.summary.revision);

      const skipped = yield* settle(parent, 3, { replies: [{ text: 'Commentary only.', phase: 'commentary' }] });
      const previous = yield* read(parent);
      assert.equal(previous.summary.runId, longRun);
      assert.deepEqual(previous.latestRun, { runId: skipped, ordinal: 3, status: 'skipped', reason: 'no-verified-exchange' });
      const limited = yield* settle(parent, 4, { input: { text: 'Essential evidence. '.repeat(2_000) } });
      assert.deepEqual((yield* read(parent)).latestRun, { runId: limited, ordinal: 4, status: 'skipped', reason: 'evidence-limit' });
      const failed = yield* settle(parent, 5, { status: 'failed', replies: [] });
      assert.deepEqual((yield* read(parent)).latestRun, { runId: failed, ordinal: 5, status: 'failed' });
      assert.equal(prompts.length, 2);

      yield* command(child, enabled);
      const childRun = yield* settle(child, 2, { input: delegated });
      const report = yield* read(child);
      assert.ok(prompts[2]);
      assert.deepEqual(prompts[2].map(({ role, provenance, text }) => ({ role, provenance, text })), [
        { role: 'agent', provenance: 'delegated-mcp', text: delegated.text },
        { role: 'assistant', provenance: 'provider', text: answer },
      ]);
      assert.equal(report.summary.sources[0].senderThreadId, parent.threadId);
      assert.equal(report.summary.sources[0].role, 'agent');
      const foreignSender = yield* settle(child, 3, { input: { ...delegated, senderThreadId: 'third-thread' } });
      assert.deepEqual((yield* read(child)).latestRun, { runId: foreignSender, ordinal: 3, status: 'skipped', reason: 'no-verified-exchange' });
      assert.deepEqual(yield* read(parent, hostedSummaryHistoryDefinition, { runId: childRun }), { state: 'unavailable' });
      assert.equal(prompts.length, 3);
      return { longRun, childRun };
    }));

    await host.run(Effect.gen(function* () {
      assert.ok(Schema.is(Schema.Struct({ longRun: Schema.String, childRun: Schema.String }))(previous));
      const { longRun, childRun } = previous;
      const older = yield* read(parent);
      assert.equal(older.summary.runId, longRun);
      assert.equal(older.latestRun.status, 'failed');
      const expanded = yield* read(child, hostedSummaryHistoryDefinition, { runId: childRun });
      assert.equal(expanded.state, 'ready');
      assert.deepEqual(expanded.excerpts.map(({ text }: { text: string }) => text), [delegated.text, answer]);
      yield* command(child, { enabled: false });
      assert.deepEqual(yield* read(child, hostedSummaryHistoryDefinition, { runId: childRun }), { state: 'disabled' });
      assert.equal(prompts.length, 0);
    }));
  });

const priorStore = process.env.TRACEDECAY_TEST_PRIOR_SUMMARY_STORE;
const recovery = priorStore ? 'the installed reader downgrade' : 'host restart';
test('provider steps retain usage, citations and uncertainty through ' + recovery, {
  skip: !process.env.T3_ROOT, timeout: 60000, phases: priorStore ? 3 : 2, priorStore,
}, async (t, { root, phase, previous }) => {
  const projectId = 'summary-downgrade';
  const { load, require } = serverImports();
  const { SqlClient }: { SqlClient: typeof SqlService } = await import(require.resolve('effect/sql/SqlClient'));
  let requestCount = 0;
  const invoke = (host: Awaited<ReturnType<typeof summaryFixtureHost>>, operation: ReadOperation = readHostedSummary, input = {}) => Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime;
    const [{ pluginId, releaseId, hostApiVersion, generation, available }] = runtime.catalog;
    assert.equal(available, true);
    const scope = { environmentId: host.environmentId, projectId, threadId: 'conversation' };
    return (yield* runtime.invoke({
      pluginId, releaseId, hostApiVersion, generation, scope, requestId: 'history-' + ++requestCount,
      operationId: operation.localId, operationVersion: operation.version, input,
    }, host.principal)).value;
  });
  const configure = (host: Awaited<ReturnType<typeof summaryFixtureHost>>, input: object) => Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime;
    const [{ pluginId, releaseId, hostApiVersion, generation }] = runtime.catalog;
    const id = 'consent-' + ++requestCount;
    const scope = { environmentId: host.environmentId, projectId, threadId: 'conversation' };
    return yield* (yield* host.Domain.DomainCommit).execute({
      pluginId, releaseId, hostApiVersion, generation, scope, commandId: id, requestId: id,
      domainId: hostedSummaryDomain.localId, commandName: configureHostedSummary.localId,
      commandVersion: configureHostedSummary.version, input,
    }, host.principal);
  });
  const dispatches = Effect.gen(function* () {
    const sql = yield* SqlClient;
    return yield* sql<{ dispatch_id: string; task_id: string; attempt_count: number;
      outcome: string; usage_json: string; route_revision: string }>`SELECT dispatch_id, task_id, attempt_count, outcome, usage_json, route_revision
      FROM t3_feature_provider_dispatches ORDER BY started_at, dispatch_id`;
  });

  if (phase === 1 && priorStore) {
    const selection = JSON.parse(await readFile(join(priorStore, 'selection.json'), 'utf8'));
    const [{ release: prior }] = JSON.parse(selection.environment.T3CODE_FEATURE_PLUGINS).plugins;
    assert.equal(prior.projectStorage.find(({ localId }: { localId: string }) => localId === 'summaries').schemaVersion, 1);
    const older = await fixtureHost(t, projectId, prior, root);
    await older.run(Effect.gen(function* () {
      assert.deepEqual(yield* invoke(older), { state: 'unavailable' });
      assert.deepEqual(yield* invoke(older, hostedSummaryHistoryDefinition, { runId: 'run-1' }), { state: 'unavailable' });
      assert.equal((yield* dispatches).length, 7);
    }));
    return previous;
  }

  const current = await summaryFixtureHost(t, projectId, root);
  const scope = { environmentId: current.environmentId, projectId, threadId: 'conversation' };
  const t3Root = process.env.T3_ROOT;
  assert.ok(t3Root);
  const { ReportUsage } = await import(pathToFileURL(
    join(t3Root, 'packages/provider-core/src/server/textGenerationOperations.ts')).href);
  const { TextGenerationError } = await import('@t3tools/contracts');
  const { EffectOutboxV2 } = await load('orchestration-v2/EffectOutbox');

  let entered = 0;
  let interruptedStep: string | undefined;
  const generate = ({ prompt, beforeDispatch }: GenerationRequest) => Effect.gen(function* () {
    yield* beforeDispatch;
    entered++;
    const rows = promptRows(prompt);
    const reportUsage = yield* ReportUsage;
    yield* reportUsage({ usageStatus: 'complete', usageScope: 'main_agent', hasSubagents: false,
      inputTokens: 91 + entered, outputTokens: 7 });
    assert.ok(rows[0]);
    const step = rows[0].key ? 'leaf' : 'rollup';
    if (step === interruptedStep)
      return yield* new TextGenerationError({ operation: 'generateFeature', detail: 'simulated reply lost' });
    const sourceKeys = [...new Set(promptSourceKeys(rows))];
    return { statements: [{ text: 'Keep the durable evidence.', sourceKeys }] };
  });
  const provider = await providerLayer(current.infrastructure, modelSelection, generate);
  const services = current.Domain.layer.pipe(Layer.provideMerge(current.selected), Layer.provideMerge(provider));
  const drain = await drainGeneration(Layer.empty);
  if (phase === 0) return current.run(Effect.gen(function* () {
    yield* current.createProject;
    const sink = yield* current.Sink.EventSinkV2;
    yield* sink.write({ events: [current.threadCreated(scope)] });
    const [choice] = yield* invoke(current, generationModels);
    yield* configure(current, { enabled: true, modelSelection: { ...choice, source: 'provider' }, multiStep: true });
    const turn = exchange(scope.threadId, 1, yield* DateTime.now, {
      input: { text: '界'.repeat(4_500) }, replies: [{ text: '証'.repeat(4_500) }],
    });
    yield* sink.write({ events: [turn.started, ...turn.terminal] });
    assert.equal(yield* drain, 3);
    assert.equal(entered, 3);
    const publication = yield* invoke(current);
    assert.equal(publication.state, 'ready');
    assert.equal(publication.summary.workflow.nodes.length, 3);
    const cited = yield* invoke(current, hostedSummaryHistoryDefinition, { runId: 'run-1', step: 0, maxChars: 64 });
    assert.equal(cited.state, 'ready');
    assert.ok(cited.excerpts[0].text.startsWith('界'));
    interruptedStep = 'leaf';
    const next = exchange(scope.threadId, 2, turn.duplicate.occurredAt);
    yield* sink.write({ events: [next.started, ...next.terminal] });
    assert.equal(yield* drain, 1);
    assert.equal((yield* invoke(current)).generationIssue, 'interrupted');

    interruptedStep = 'rollup';
    const last = exchange(scope.threadId, 3, next.duplicate.occurredAt, {
      input: { text: '葉'.repeat(4_500) }, replies: [{ text: '答'.repeat(4_500) }],
    });
    yield* sink.write({ events: [last.started, ...last.terminal] });
    assert.equal(yield* drain, 3);
    const interrupted = yield* invoke(current);
    assert.equal(interrupted.generationIssue, 'interrupted');
    assert.equal(interrupted.latestRun.runId, 'run-3');
    assert.deepEqual(interrupted.summary, publication.summary);
    const receipts = yield* dispatches;
    assert.equal(receipts.length, 7);
    assert.equal(new Set(receipts.map(row => row.task_id)).size, 7);
    assert.equal(new Set(receipts.map(row => row.dispatch_id)).size, 7);
    assert.equal(receipts.filter(row => row.outcome === 'returned').length, 5);
    assert.equal(receipts.filter(row => row.outcome === 'failed').length, 2);
    assert.deepEqual(receipts.map(row => JSON.parse(row.usage_json).inputTokens).sort(), [92, 93, 94, 95, 96, 97, 98]);
    assert.ok(receipts.every(row => row.attempt_count === 1 && row.route_revision === choice.revision));
    assert.equal(entered, 7);
    return { publication, cited, receipts, startedAt: DateTime.formatIso(next.started.occurredAt) };
  }), services);

  assert.ok(Schema.is(Schema.Struct({
    publication: Schema.Struct({ summary: Schema.Unknown }), cited: Schema.Unknown,
    receipts: Schema.Array(Schema.Unknown), startedAt: Schema.String,
  }))(previous));
  const before = previous;
  const next = exchange(scope.threadId, 2, DateTime.makeUnsafe(before.startedAt));
  await current.run(Effect.gen(function* () {
    yield* (yield* EffectOutboxV2).reconcileAfterProcessLoss;
    const last = exchange(scope.threadId, 3, next.duplicate.occurredAt);
    yield* (yield* current.Sink.EventSinkV2).write({ events: [next.duplicate, last.duplicate] });
    assert.equal(yield* drain, 0);
    const after = yield* invoke(current);
    assert.equal(after.generationIssue, 'interrupted');
    assert.equal(after.latestRun.runId, 'run-3');
    assert.deepEqual(after.summary, before.publication.summary);
    const expanded = yield* invoke(current, hostedSummaryHistoryDefinition, { runId: 'run-1', step: 0, maxChars: 64 });
    assert.deepEqual(expanded, before.cited);
    assert.deepEqual(yield* dispatches, before.receipts);
    yield* configure(current, { enabled: false });
    assert.deepEqual(yield* invoke(current), { state: 'disabled' });
    assert.equal(entered, 0);
  }), services);
});
