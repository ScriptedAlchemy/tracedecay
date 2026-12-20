import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { FeatureInvocation } from '@t3tools/plugin-api/feature-server';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import * as Result from 'effect/Result';
import { decisionCurationDomain, recordDecisionFeedback } from '../src/curation/definition.ts';
import { decisionSearch, readDecisions } from '../src/decisionSearch.ts';
import { remember, retract } from '../src/impact.ts';
import { identity } from '../src/schema.ts';
import { featurePlugin } from '../src/server.ts';
import { path, prompt, setupContext, sha256 } from './contextFixture.mjs';
import { installedTest } from './installedRestart.mjs';

const testInstalled = installedTest(import.meta.filename);
const options = { skip: !process.env.T3_ROOT, timeout: 120000 };
const { canonicalJson } = process.env.T3_ROOT
  ? await import(pathToFileURL(join(process.env.T3_ROOT, 'apps/server/src/plugins/DomainPlanner.ts')))
  : {};

const modernNote = 'RETRACT-SYNTHETIC-41187 modern note';
const historicalNote = 'RETRACT-SYNTHETIC-52290 historical note';
const inFlightNote = 'RETRACT-SYNTHETIC-63304 in-flight note';
const keptNote = 'RETRACT-SYNTHETIC-74415 kept note';
const foreignNote = 'RETRACT-SYNTHETIC-85526 other project note';
const retractedNotes = [modernNote, historicalNote, inFlightNote];

test('ordinary decision search fences a real retraction committed while native ranking is held', options, async t => {
  let entered;
  let release;
  const ranking = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  const source = {
    ...featurePlugin,
    activate: featurePlugin.activate.pipe(Effect.map(operations => operations.map(operation =>
      operation.definition === readDecisions ? {
        ...decisionSearch,
        handle: input => Effect.gen(function* () {
          const invocation = yield* FeatureInvocation;
          assert.ok(invocation.queryProjectWorker);
          return yield* decisionSearch.handle(input).pipe(Effect.provideService(FeatureInvocation, {
            ...invocation,
            queryProjectWorker: (worker, resource, query) => Effect.gen(function* () {
              if (query.memoryRank) {
                entered();
                yield* Effect.promise(() => gate);
              }
              return yield* invocation.queryProjectWorker(worker, resource, query);
            }),
          }));
        }),
      } : operation))),
  };
  const host = await setupContext(t, undefined, { source });
  const { scope, Runtime, Domain, principal } = host;
  await host.run(Effect.gen(function* () {
    yield* host.save(0, inFlightNote);
    const runtime = yield* Runtime.FeatureRuntime;
    const generation = runtime.catalog[0].generation;
    const read = (requestId, input) => runtime.invoke({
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
    assert.equal(result.failure.pluginError?.reason, 'conflict');
    const reopened = yield* read('reopen-after-retraction', { path, revision: 1 });
    assert.deepEqual(reopened.value.decisions, []);
    assert.equal(reopened.value.projectRevision, 2);
  }));
});

testInstalled('a retracted decision stays erased across delivery, reopen and exact retries', {
  ...options, phases: 3, timeout: options.timeout / 3,
}, async (t, { root, phase, previous }) => {
  const host = await setupContext(t, undefined, { root, phase });
  const { run, scope, save, request, checkout, ContextCoordinator, ContextDeliveryStore, Domain, Sink, Runtime, principal } = host;
  const disabled = Domain.layer.pipe(Layer.provideMerge(host.disabled));
  const author = { ...scope, threadId: 'author' };
  const foreign = { ...scope, projectId: 'other-project', threadId: 'other-thread' };
  const rows = (sql, ...args) => {
    const db = new DatabaseSync(join(dirname(host.workspaceRoot), 'host.sqlite'), { readOnly: true });
    try { return db.prepare(sql).all(...args); } finally { db.close(); }
  };
  const write = (sql, ...args) => {
    const db = new DatabaseSync(join(dirname(host.workspaceRoot), 'host.sqlite'));
    try { db.prepare(sql).run(...args); } finally { db.close(); }
  };
  const dump = () => rows("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type IN ('table', 'shadow')")
    .map(({ name }) => JSON.stringify(rows(`SELECT * FROM main."${name.replaceAll('"', '""')}"`))).join('\n');
  const counts = () => Object.fromEntries(['plugin_domain_commands', 'plugin_domain_events', 'plugin_project_commits',
    'plugin_project_collections', 'orchestration_events', 'orchestration_v2_effect_outbox', 'plugin_context_deliveries']
    .map(name => [name, rows(`SELECT count(*) AS n, group_concat(rowid) AS ids FROM ${name}`)[0]]));
  const notes = projectId => rows(`SELECT value_json FROM plugin_project_records
    WHERE collection_id = 'decisions' AND project_id = ?`, projectId).map(row => JSON.parse(row.value_json).note).sort();
  const tombstoned = projectId => rows(`SELECT DISTINCT source_id FROM plugin_context_source_tombstones
    WHERE project_id = ? ORDER BY source_id`, projectId).map(row => row.source_id);
  const execute = wire => Effect.flatMap(Domain.DomainCommit, domain => domain.execute(wire, principal));
  const errorCode = effect => Effect.flip(effect).pipe(Effect.map(error => error.code));
  const activeGeneration = Effect.map(Runtime.FeatureRuntime, runtime => {
    assert.equal(runtime.catalog[0]?.available, true);
    return runtime.catalog[0].generation;
  });
  const wire = (generation, target, id, definition, input, version = definition.version) => ({
    ...identity, generation, domainId: 'knowledge', scope: target, commandId: id, requestId: id + '-request',
    commandName: definition.localId, commandVersion: version, input,
  });
  const saveInput = (note, projectRevision) => ({
    path, digest: sha256('pub fn fixture() {}\n'), worktree: sha256(checkout), note, projectRevision,
  });
  const historicalCommand = generation =>
    wire(generation, author, 'decision-1', remember, saveInput(historicalNote, 1), '1');
  const deliver = (input, send = Effect.succeed) => Effect.flatMap(ContextCoordinator,
    coordinator => coordinator.deliver(input, send, () => 'uncertain'));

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
    const review = (target, decisionRevision, explanation) => {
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
    const [{ receipt_json }] = rows("SELECT receipt_json FROM plugin_domain_commands WHERE command_id = 'decision-1'");
    const { pluginId, domainId, scope: commandScope, commandName, commandVersion, input } = historicalCommand(savedGeneration);
    const [{ value_json }] = rows("SELECT value_json FROM plugin_project_records WHERE value_json LIKE ?", `%${historicalNote}%`);
    write("UPDATE plugin_domain_commands SET receipt_json = ? WHERE command_id = 'decision-1'", JSON.stringify({
      ...JSON.parse(receipt_json), commandVersion,
      fingerprint: canonicalJson({ pluginId, domainId, scope: commandScope, commandName, commandVersion, input }),
      value: JSON.parse(value_json),
    }));
    return observations;
  }

  const { savedGeneration, acceptedTurn } = previous;
  const historical = historicalCommand(savedGeneration);

  if (phase === 1) {
    const original = dump();
    for (const note of retractedNotes) assert.ok(original.includes(note), note + ' must be observable before retraction');
    const reviewSnapshot = target => JSON.parse(rows(
      "SELECT snapshot_json FROM plugin_domain_aggregates WHERE domain_id = 'decision-review' AND thread_id = ?",
      target.threadId)[0].snapshot_json);
    const replay = Effect.gen(function* () {
      const receipt = yield* execute(historical);
      assert.equal(receipt.replayed, true);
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
      ]) {
        const sourceId = 'decisions/' + revision;
        const { items } = yield* deliveries.query(scope, identity.pluginId, { messageId: turn.messageId, source: { sourceId } });
        assert.equal(items.length, 1);
        assert.equal(items[0].contentErased, true);
        assert.equal(items[0].receipt.status, status);
        assert.ok(items[0].receipt.sources.some(source => source.sourceId === sourceId));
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
    const impact = yield* host.inspectImpact(scope, { path });
    assert.deepEqual(impact.decisions.map(item => item.note), [keptNote]);
    const runtime = yield* Runtime.FeatureRuntime;
    const result = yield* runtime.invoke({
      ...identity, generation, scope, requestId: 'search-after-rebuild',
      operationId: readDecisions.localId, operationVersion: readDecisions.version, input: { path, query: 'synthetic note' },
    }, principal);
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
