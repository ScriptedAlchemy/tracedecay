import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from 'node:sqlite';
import { test } from '@rstest/core';
import { pathToFileURL } from 'node:url';
import { PluginOperationScope, type PluginCommandError, type PluginCommandResult, type PluginOperationError, type PluginOperationResult } from '@t3tools/contracts';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import { FeatureInvocation } from '@t3tools/plugin-api/feature-server';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import * as Schema from 'effect/Schema';
import * as Result from 'effect/Result';
import { decisionReviewReceiptStorage } from '../../src/curation/assist.ts';
import { decisionFeedbackStorage } from '../../src/curation/host.ts';
import { factsStorage } from '../../src/facts/host.ts';
import { decisionCurationDomain, recordDecisionFeedback } from '../../src/curation/definition.ts';
import { decisionSearch, readDecisions } from '../../src/decisionSearch.ts';
import { readImpact, remember, retract } from '../../src/impact.ts';
import { identity } from '../../src/schema.ts';
import { featurePlugin } from '../../src/server.ts';
import { path, prompt, setupContext, sha256 } from '../contextFixture.mjs';
import { installedTest } from '../installedRestart.mjs';

const testInstalled = installedTest(import.meta.filename);
const options = { skip: !process.env.T3_ROOT, timeout: 120000 };
const t3Root = process.env.T3_ROOT;
const planner: unknown = t3Root
  ? await import(pathToFileURL(join(t3Root, 'apps/server/src/plugins/DomainPlanner.ts')).href)
  : undefined;

function canonicalJson(value: unknown): string {
  assert.ok(planner && typeof planner === 'object' && 'canonicalJson' in planner && typeof planner.canonicalJson === 'function');
  const json: unknown = planner.canonicalJson(value);
  assert.ok(typeof json === 'string');
  return json;
}

function readJson(value: SQLOutputValue | undefined): unknown {
  assert.ok(typeof value === 'string');
  return JSON.parse(value);
}

function expectRecord(value: unknown): asserts value is Record<string, unknown> {
  assert.ok(value && typeof value === 'object' && !Array.isArray(value));
}

const Scope = Schema.Struct({
  environmentId: Schema.String, projectId: Schema.String, threadId: Schema.String,
});
const Turn = Schema.Struct({
  threadId: Schema.String, projectId: Schema.String, messageId: Schema.String, runId: Schema.String,
  attemptId: Schema.String, providerThreadId: Schema.String, phase: Schema.String, text: Schema.String,
});
const Retraction = Schema.Struct({
  pluginId: Schema.String, releaseId: Schema.String, hostApiVersion: Schema.String,
  generation: Schema.String, domainId: Schema.String, scope: Scope, commandId: Schema.String,
  requestId: Schema.String, commandName: Schema.String, commandVersion: Schema.String, input: retract.input,
});
type Delivery = { turn: typeof Turn.Type; budgetBytes: number; isCurrent: Effect.Effect<boolean, unknown, unknown> };

function operationErrorReason(error: PluginOperationError) {
  expectRecord(error.pluginError);
  return error.pluginError.reason;
}

const modernNote = 'RETRACT-SYNTHETIC-41187 modern note';
const historicalNote = 'RETRACT-SYNTHETIC-52290 historical note';
const inFlightNote = 'RETRACT-SYNTHETIC-63304 in-flight note';
const keptNote = 'RETRACT-SYNTHETIC-74415 kept note';
const foreignNote = 'RETRACT-SYNTHETIC-85526 other project note';
const retractedNotes = [modernNote, historicalNote, inFlightNote];

if (!process.env.TD_INSTALLED_PHASE) {
  test.skipIf(options.skip)('ordinary decision search fences a real retraction committed while native ranking is held',
    { timeout: options.timeout }, async t => {
    const { promise: ranking, resolve: entered } = Promise.withResolvers<void>();
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    t.onTestFinished(() => release());
    const source = {
      ...featurePlugin,
      activate: featurePlugin.activate.pipe(Effect.map(operations => operations.map(operation =>
        operation.definition === readDecisions ? {
          ...decisionSearch,
          handle: (input: typeof readDecisions.input.Type) => Effect.gen(function* () {
            const invocation = yield* FeatureInvocation;
            const queryProjectWorker = invocation.queryProjectWorker;
            assert.ok(queryProjectWorker);
            return yield* decisionSearch.handle(input).pipe(Effect.provideService(FeatureInvocation, {
              ...invocation,
              queryProjectWorker: (worker, resource, query) => Effect.gen(function* () {
                if (query && typeof query === 'object' && 'memoryRank' in query && query.memoryRank) {
                  entered();
                  yield* Effect.promise(() => gate);
                }
                return yield* queryProjectWorker(worker, resource, query);
              }),
            }));
          }),
        } : operation))),
    };
    const context = { source, phase: 0 };
    const host = await setupContext(t, undefined, context);
    const { scope, Runtime, Domain, principal } = host;
    await host.run(Effect.gen(function* () {
      yield* host.save(0, inFlightNote);
      const runtime = yield* Runtime.FeatureRuntime;
      const generation = runtime.catalog[0].generation;
      const read = (requestId: string, input: typeof readDecisions.input.Type): Effect.Effect<PluginOperationResult, PluginOperationError> => runtime.invoke({
        ...identity, generation, scope, requestId, input,
        operationId: readDecisions.localId, operationVersion: readDecisions.version,
      }, principal);
      const pending = yield* read('held-search', { query: 'in-flight' }).pipe(
        Effect.result, Effect.forkScoped({ startImmediately: true }),
      );
      yield* Effect.promise(() => ranking);
      const committed = yield* (yield* Domain.DomainCommit).execute({
        ...identity, generation, scope, domainId: 'knowledge', commandId: 'held-retraction', requestId: 'held-retraction',
        commandName: retract.localId, commandVersion: retract.version,
        input: { path, revision: 1, projectRevision: 1 },
      }, principal);
      assert.deepEqual(committed.value, { projectRevision: 2 });
      release();
      const result = yield* Fiber.join(pending);
      assert.ok(Result.isFailure(result));
      assert.equal(result.failure.code, 'plugin-error');
      assert.equal(operationErrorReason(result.failure), 'conflict');
      const reopened = yield* read('reopen-after-retraction', { path, revision: 1 });
      const value: unknown = reopened.value;
      assert.ok(Schema.is(readDecisions.output)(value));
      assert.ok(value.state === 'ready' && value.mode === 'list');
      assert.deepEqual(value.decisions, []);
      assert.equal(value.projectRevision, 2);
    }));
  });
}

test.skipIf(options.skip)('host writes reject malformed feedback, receipts and facts', { timeout: options.timeout }, async t => {
  const host = await setupContext(t, undefined, { phase: 0 });
  await host.run(Effect.gen(function* () {
    const collections = [decisionFeedbackStorage, decisionReviewReceiptStorage, factsStorage];
    const { writer } = (yield* host.Storage.FeatureProjectStorageStore).bind({
      pluginId: identity.pluginId, environmentId: host.environmentId, collections, isCurrent: () => true,
    });
    for (const { declaration: { localId } } of collections) {
      const failure: unknown = yield* Effect.flip(writer.commit(localId, {
        mutationId: 'bad-record', expectedRevision: 0,
        changes: [{ type: 'put', key: 'invalid', value: { recall: true, unexpected: true } }],
      }).pipe(Effect.provideService(FeatureServiceInvocation, {
        scope: { type: 'thread', ...Schema.decodeUnknownSync(PluginOperationScope)(host.scope) },
        principal: { sessionId: host.principal.sessionId },
        pluginId: identity.pluginId, consumerPluginId: identity.pluginId,
      })));
      expectRecord(failure);
      assert.equal(failure.reason, 'invalid-record', localId);
    }
  }));
});

testInstalled('a retracted decision stays erased across delivery, reopen and exact retries', {
  ...options, phases: 3, timeout: options.timeout / 3,
}, async (t, { root, phase, previous }) => {
  const context = { root, phase };
  const host = await setupContext(t, undefined, context);
  const { run, scope, save, request, checkout, ContextCoordinator, ContextDeliveryStore, Domain, Sink, Runtime, principal } = host;
  const disabled = Domain.layer.pipe(Layer.provideMerge(host.disabled));
  const author = { ...scope, threadId: 'author' };
  const foreign = { ...scope, projectId: 'other-project', threadId: 'other-thread' };
  const rows = (sql: string, ...args: SQLInputValue[]) => {
    const db = new DatabaseSync(join(dirname(host.workspaceRoot), 'host.sqlite'), { readOnly: true });
    try { return db.prepare(sql).all(...args); } finally { db.close(); }
  };
  const write = (sql: string, ...args: SQLInputValue[]) => {
    const db = new DatabaseSync(join(dirname(host.workspaceRoot), 'host.sqlite'));
    try { db.prepare(sql).run(...args); } finally { db.close(); }
  };
  const dump = () => rows("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type IN ('table', 'shadow')")
    .map(({ name }) => {
      assert.ok(typeof name === 'string');
      return JSON.stringify(rows(`SELECT * FROM main."${name.replaceAll('"', '""')}"`));
    }).join('\n');
  const counts = () => Object.fromEntries(['plugin_domain_commands', 'plugin_domain_events', 'plugin_project_commits',
    'plugin_project_collections', 'orchestration_events', 'orchestration_v2_effect_outbox', 'plugin_context_deliveries']
    .map(name => [name, rows(`SELECT count(*) AS n, group_concat(rowid) AS ids FROM ${name}`)[0]]));
  const notes = (projectId: string) => rows(`SELECT value_json FROM plugin_project_records
    WHERE collection_id = 'decisions' AND project_id = ?`, projectId).map(row => {
    const value = readJson(row.value_json);
    expectRecord(value);
    return value.note;
  }).sort();
  const tombstoned = (projectId: string) => rows(`SELECT DISTINCT source_id FROM plugin_context_source_tombstones
    WHERE project_id = ? ORDER BY source_id`, projectId).map(row => row.source_id);
  const execute = (wire: object) => Effect.gen(function* () {
    const domain = yield* Domain.DomainCommit;
    assert.ok(domain && typeof domain.execute === 'function');
    const result: Effect.Effect<PluginCommandResult, PluginCommandError> = domain.execute(wire, principal);
    return yield* result;
  });
  const errorCode = <A, R>(effect: Effect.Effect<A, unknown, R>) =>
    Effect.flip(effect).pipe(Effect.map(error => {
      expectRecord(error);
      return error.code;
    }));
  const activeGeneration = Effect.gen(function* () {
    const runtime = yield* Runtime.FeatureRuntime;
    const active: unknown = runtime.catalog[0];
    assert.ok(Schema.is(Schema.Struct({ available: Schema.Literal(true), generation: Schema.String }))(active));
    return active.generation;
  });
  const wire = <Input>(generation: string, target: typeof Scope.Type, id: string,
    definition: { localId: string; version: string }, input: Input, version = definition.version) => ({
    ...identity, generation, domainId: 'knowledge', scope: target, commandId: id, requestId: id + '-request',
    commandName: definition.localId, commandVersion: version, input,
  });
  const saveInput = (note: string, projectRevision: number) => ({
    path, digest: sha256('pub fn fixture() {}\n'), worktree: sha256(checkout), note, projectRevision,
  });
  const historicalCommand = (generation: string) =>
    wire(generation, author, 'decision-1', remember, saveInput(historicalNote, 1), '1');
  const deliver = (input: Delivery, send: (text: string) => Effect.Effect<string, unknown, unknown> = Effect.succeed) =>
    Effect.gen(function* () {
      const coordinator = yield* ContextCoordinator;
      assert.ok(coordinator && typeof coordinator.deliver === 'function');
      const result: Effect.Effect<string, unknown, unknown> = coordinator.deliver(input, send, () => 'uncertain');
      return yield* result;
    });

  if (phase === 0) {
    const observations = await run(Effect.gen(function* () {
      const generation = yield* activeGeneration;
      yield* host.createProjectAt(foreign.projectId, checkout);
      yield* (yield* Sink.EventSinkV2).write({ events: [host.threadCreated(foreign)] });
      for (const [revision, note] of [modernNote, historicalNote, inFlightNote, keptNote].entries())
        yield* save(revision, note);
      const before = yield* host.inspectImpact(scope, { path });
      const { digest, worktree } = before.analysis;
      for (const [feedbackRevision, verdict] of ['unhelpful', null].entries()) {
        const action = wire(generation, scope, 'feedback-' + feedbackRevision, recordDecisionFeedback,
          { path, digest, worktree, decisionRevision: 1, feedbackRevision, verdict });
        const result = yield* execute({ ...action, domainId: decisionCurationDomain.localId });
        assert.deepEqual(result.value, { decisionRevision: 1, feedbackRevision: feedbackRevision + 1, verdict });
      }
      assert.deepEqual((yield* host.inspectImpact(scope, { path })).decisions, before.decisions);
      const other = yield* execute(wire(generation, foreign, 'other-save', remember, saveInput(foreignNote, 0)));
      assert.deepEqual(other.value, { decisionRevision: 1 });
      const accepted = yield* request('before');
      const delivered = yield* deliver(accepted);
      for (const note of [modernNote, historicalNote, inFlightNote, keptNote]) assert.ok(delivered.includes(note));
      assert.ok((yield* deliver(yield* request('other-before', prompt, {}, 'start', foreign))).includes(foreignNote));
      return { savedGeneration: generation, acceptedTurn: accepted.turn };
    }));

    const { savedGeneration } = observations;
    write('INSERT OR IGNORE INTO plugin_domain_namespaces (plugin_id, domain_id) VALUES (?, ?)', identity.pluginId, 'decision-review');
    const review = (target: typeof Scope.Type, decisionRevision: number, explanation: string) => {
      const state = {
        state: 'ready', checkoutBinding: sha256(checkout), recommendation: 'revise', explanation,
        binding: { path, worktree: sha256(checkout), digest: sha256('pub fn fixture() {}\n'), decisionRevision, feedbackRevision: 1 },
      };
      const domainId = 'decision-review';
      const snapshot = { pluginId: identity.pluginId, domainId, scope: target, stateVersion: 1, revision: 1, state, relations: [] };
      write('INSERT INTO plugin_domain_aggregates (plugin_id, domain_id, thread_id, state_version, revision, snapshot_json) VALUES (?, ?, ?, 1, 1, ?)',
        identity.pluginId, domainId, target.threadId, JSON.stringify(snapshot));
    };
    review(author, 1, modernNote);
    review(scope, 2, historicalNote);
    review(foreign, 1, foreignNote);
    const [receiptRow] = rows("SELECT receipt_json FROM plugin_domain_commands WHERE command_id = 'decision-1'");
    const { pluginId, domainId, scope: commandScope, commandName, commandVersion, input } = historicalCommand(savedGeneration);
    const [decisionRow] = rows("SELECT value_json FROM plugin_project_records WHERE value_json LIKE ?", `%${historicalNote}%`);
    const receipt = readJson(receiptRow?.receipt_json);
    expectRecord(receipt);
    write("UPDATE plugin_domain_commands SET receipt_json = ? WHERE command_id = 'decision-1'", JSON.stringify({
      ...receipt, commandVersion,
      fingerprint: canonicalJson({ pluginId, domainId, scope: commandScope, commandName, commandVersion, input }),
      value: readJson(decisionRow?.value_json),
    }));
    return observations;
  }

  assert.ok(Schema.is(Schema.Struct({ savedGeneration: Schema.String, acceptedTurn: Turn }))(previous));
  const { savedGeneration, acceptedTurn } = previous;
  const historical = historicalCommand(savedGeneration);

  if (phase === 1) {
    const original = dump();
    for (const note of retractedNotes) assert.ok(original.includes(note), note + ' must be observable before retraction');
    const reviewSnapshot = (target: typeof Scope.Type) => {
      const value = readJson(rows(
      "SELECT snapshot_json FROM plugin_domain_aggregates WHERE domain_id = 'decision-review' AND thread_id = ?",
      target.threadId)[0]?.snapshot_json);
      expectRecord(value);
      const { state } = value;
      expectRecord(state);
      return { state, revision: value.revision };
    };
    const replay = Effect.gen(function* () {
      const receipt = yield* execute(historical);
      assert.equal(receipt.replayed, true);
      expectRecord(receipt.value);
      assert.equal(receipt.value.note, historicalNote, 'the historical receipt returns its note before retraction');
    });
    await run(replay, disabled);
    const observations = await run(Effect.gen(function* () {
      yield* replay;

      const generation = yield* activeGeneration;
      const first = wire(generation, scope, 'retract-1', retract, { path, revision: 1, projectRevision: 4 });
      const prepared = yield* request('retract-before-send');
      const isCurrent = yield* Effect.cached(Effect.gen(function* () {
        assert.deepEqual((yield* execute(first)).value, { projectRevision: 5 });
        return true;
      }));
      const sentBeforeRetraction = yield* deliver({ ...prepared, isCurrent });
      assert.equal(sentBeforeRetraction, '', 'provider must receive no context from the withdrawn plan');
      assert.deepEqual(reviewSnapshot(author).state, { state: 'empty' });
      assert.equal(reviewSnapshot(author).revision, 2);
      assert.equal(reviewSnapshot(scope).state.explanation, historicalNote);
      assert.equal(reviewSnapshot(foreign).state.explanation, foreignNote);
      const second = wire(generation, scope, 'retract-2', retract, { path, revision: 2, projectRevision: 5 });
      assert.deepEqual((yield* execute(second)).value, { projectRevision: 6 });
      const inFlight = yield* request('in-flight');
      const sent = yield* deliver(inFlight, text => Effect.gen(function* () {
        assert.ok(text.includes(inFlightNote));
        const third = wire(generation, scope, 'retract-3', retract, { path, revision: 3, projectRevision: 6 });
        assert.deepEqual((yield* execute(third)).value, { projectRevision: 7 });
        return text;
      }));
      assert.ok(sent.includes(keptNote));
      const deliveries = yield* ContextDeliveryStore;
      for (const [turn, revision, status] of [
        [acceptedTurn, 1, 'accepted'], [prepared.turn, 1, 'unsent'], [inFlight.turn, 3, 'accepted'],
      ] as const) {
        const sourceId = 'decisions/' + revision;
        const { items } = yield* deliveries.query(scope, identity.pluginId, { messageId: turn.messageId, source: { sourceId } });
        assert.equal(items.length, 1);
        assert.equal(items[0].contentErased, true);
        assert.equal(items[0].receipt.status, status);
        assert.ok(items[0].receipt.sources.some((source: { sourceId: string }) => source.sourceId === sourceId));
      }
      return { firstRetraction: first, inFlightTurn: inFlight.turn };
    }));

    assert.deepEqual(notes('decisions'), [keptNote]);
    assert.deepEqual(notes(foreign.projectId), [foreignNote]);
    assert.deepEqual(tombstoned('decisions'), ['decisions/1', 'decisions/2', 'decisions/3']);
    assert.deepEqual(tombstoned(foreign.projectId), []);
    const stored = dump();
    for (const note of retractedNotes) assert.ok(!stored.includes(note), note + ' must be erased from host storage');
    assert.ok(stored.includes(keptNote) && stored.includes(foreignNote));

    await rm(host.cacheRoot, { recursive: true, force: true });
    return { savedGeneration, acceptedTurn, ...observations };
  }

  assert.ok(Schema.is(Schema.Struct({ firstRetraction: Retraction, inFlightTurn: Turn }))(previous));
  const { firstRetraction, inFlightTurn } = previous;
  const modern = wire(savedGeneration, author, 'decision-0', remember, saveInput(modernNote, 0));
  const before = counts();
  const retry = Effect.gen(function* () {
    const replay = yield* execute({ ...modern, requestId: 'modern-retry' });
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.value, { decisionRevision: 1 });
    assert.equal(yield* errorCode(execute({ ...historical, requestId: 'historical-retry' })), 'erased');
    const changed = { ...historical, requestId: 'changed-retry', input: { ...historical.input, note: 'different' } };
    assert.equal(yield* errorCode(execute(changed)), 'command-conflict');
    const again = yield* execute({ ...firstRetraction, requestId: 'retract-retry' });
    assert.deepEqual([again.replayed, again.value], [true, { projectRevision: 5 }]);
    const coordinator = yield* ContextCoordinator;
    for (const turn of [acceptedTurn, inFlightTurn]) {
      const refused = yield* coordinator.checkReplay(turn).pipe(Effect.flip);
      assert.equal(refused.reason, 'already-delivered');
    }
  });
  await run(retry, disabled);
  await run(Effect.gen(function* () {
    yield* retry;
    assert.deepEqual(counts(), before, 'retries must not write');

    const generation = yield* activeGeneration;
    const repeated = wire(generation, scope, 'retract-again', retract, { path, revision: 1, projectRevision: 7 });
    assert.equal(yield* errorCode(execute(repeated)), 'conflict');
    const impact: unknown = yield* host.inspectImpact(scope, { path });
    assert.ok(Schema.is(readImpact.output)(impact));
    assert.deepEqual(impact.decisions.map(item => item.note), [keptNote]);
    const runtime = yield* Runtime.FeatureRuntime;
    const result: PluginOperationResult = yield* runtime.invoke({
      ...identity, generation, scope, requestId: 'search-after-rebuild',
      operationId: readDecisions.localId, operationVersion: readDecisions.version, input: { path, query: 'synthetic note' },
    }, principal);
    assert.ok(Schema.is(readDecisions.output)(result.value));
    assert.equal(result.value.state, 'ready');
    assert.deepEqual(result.value.decisions.map(item => item.note), [keptNote]);
    const fresh = yield* deliver(yield* request('after'));
    assert.ok(fresh.includes(keptNote));
    for (const note of retractedNotes) assert.ok(!fresh.includes(note));
    const other = yield* deliver(yield* request('other-after', prompt, {}, 'start', foreign));
    assert.ok(other.includes(foreignNote));
  }));
  await run(Effect.gen(function* () {
    const attempt = yield* request('disabled-after-retraction');
    assert.equal(yield* deliver(attempt), '');
    const deliveries = yield* ContextDeliveryStore;
    const page = yield* deliveries.query(scope, identity.pluginId, { messageId: attempt.turn.messageId });
    assert.deepEqual(page.items, []);
  }), disabled);
  const after = dump();
  for (const note of retractedNotes) assert.ok(!after.includes(note), note + ' must not resurface');
});
