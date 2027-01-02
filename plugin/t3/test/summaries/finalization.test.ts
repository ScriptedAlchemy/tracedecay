import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as DateTime from 'effect/DateTime';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import * as Schema from 'effect/Schema';
import { readProjectSummary, searchProjectSummaries } from '../../src/lcm/projectDefinition.ts';
import { currentFixtureHost, serverImports } from '../fixtureHost.mjs';
import { drainGeneration, providerLayer } from '../generationFixture.mjs';
import { installedTest } from '../installedRestart.mjs';
import { messagesOf, model, offeredModel, readSettings, scripted, setSummaries, shown, type ScriptRequest } from '../projectSummaryFixture.mjs';
import { reviewFixture } from '../reviewFixture.mjs';
import { answer, exchange, question } from '../summaryExchange.mjs';
import { taskStorage } from '../taskStorage.ts';

const test = installedTest(import.meta.filename);

// The other summary tests load the plugin's source. These run the emitted remote, or the installed release.
test('the summary reader refuses a newer store and recovers citations and consent without another send',
  { skip: !process.env.T3_ROOT, timeout: 60_000, phases: 3 }, async (t, { root, phase, previous }) => {
    const projectId = 'summary-emitted';
    // The current collection starts at v1. Model a future reader floor only in
    // this disposable database, without changing any publication or consent row.
    const setReaderFloor = (version: 1 | 2) => {
      const db = new DatabaseSync(join(root, 'host.sqlite'));
      try {
        const migrations = version === 2 ? [{ id: 'summary-v2', checksum: 'a'.repeat(64), fromVersion: 1, toVersion: 2 }] : [];
        const from = version === 2 ? 1 : 2;
        const result = db.prepare(`UPDATE plugin_project_collections
          SET schema_version = ?, minimum_reader_version = ?, migrations_json = ?
          WHERE plugin_id = 'tracedecay/workspace' AND project_id = ? AND collection_id = 'project-summaries'
            AND schema_version = ? AND minimum_reader_version = ?`)
          .run(version, version, JSON.stringify(migrations), projectId, from, from);
        assert.equal(result.changes, 1);
        return db.prepare(`SELECT record_key, schema_version, value_json FROM plugin_project_records
          WHERE plugin_id = 'tracedecay/workspace' AND project_id = ? AND collection_id = 'project-summaries' ORDER BY record_key`).all(projectId)
          .map(row => ({ ...row }));
      } finally { db.close(); }
    };
    const hooks = await taskStorage('project-summaries');
    const host = await currentFixtureHost(t, projectId, root, hooks.layer);
    const scope = { environmentId: host.environmentId, projectId, threadId: 'author' };
    const { client } = reviewFixture(host, scope);
    let requests = 0;
    const providers = await providerLayer(host.infrastructure, model, (request: ScriptRequest) => {
      requests++;
      assert.deepEqual(request.modelSelection, model);
      return scripted('We keep decisions in a store.')(request);
    }, [], undefined, undefined, { mixedProviders: true });
    const drain = await drainGeneration(Layer.empty);
    const records = phase === 1 ? setReaderFloor(2) : undefined;
    const result = await host.run(Effect.gen(function* () {
      const { read } = yield* client;
      const expand = (id: string) => Effect.map(read('project-summary', { id, source: 1 }),
        Schema.decodeUnknownSync(readProjectSummary.output));
      const { write } = yield* host.Sink.EventSinkV2;
      if (phase === 1) {
        const prior = Schema.decodeUnknownSync(Schema.Struct({ saved: Schema.Struct({ id: Schema.String }) }))(previous);
        assert.deepEqual(yield* expand(prior.saved.id), { state: 'unavailable' });
        const change = yield* Effect.flip(setSummaries(host, projectId, { enabled: false }));
        assert.ok(Schema.is(Schema.Struct({ code: Schema.Literal('unavailable') }))(change));
        assert.equal(requests, 0);
        return previous;
      }
      if (phase === 2) {
        const prior = Schema.decodeUnknownSync(Schema.Struct({
          at: Schema.String, saved: Schema.Struct({ id: Schema.String }), expanded: readProjectSummary.output,
        }))(previous);
        const { duplicate, edited } = exchange(scope.threadId, 1, DateTime.makeUnsafe(prior.at));
        assert.deepEqual(yield* expand(prior.saved.id), prior.expanded);
        yield* write({ events: [duplicate] });
        yield* drain;
        assert.equal(requests, 0, 'a repeated completion is not paid for again');
        yield* write({ events: [edited] });
        assert.deepEqual(yield* expand(prior.saved.id), { state: 'source-changed' });
        return;
      }
      yield* host.createProject;
      yield* write({ events: [host.threadCreated(scope)] });
      yield* setSummaries(host, projectId, { enabled: true, modelSelection: yield* offeredModel(host, projectId) });
      const at = yield* DateTime.now;
      const turn = exchange(scope.threadId, 1, at);
      yield* write({ events: [turn.started] });
      yield* write({ events: turn.terminal });
      // Change the collection revision after the provider replies but before its answer commits.
      const publishing = Deferred.makeUnsafe<void>();
      const resume = Deferred.makeUnsafe<void>();
      hooks.beforeCommit = input => {
        if (!input.changes.some(change => 'value' in change && change.value && typeof change.value === 'object'
          && 'status' in change.value && change.value.status === 'published')) return;
        hooks.beforeCommit = undefined;
        return Deferred.succeed(publishing, undefined).pipe(Effect.andThen(Deferred.await(resume)));
      };
      const worker = yield* Effect.forkChild(drain);
      yield* Deferred.await(publishing).pipe(Effect.timeout('10 seconds'));
      yield* setSummaries(host, projectId, { enabled: true, modelSelection: yield* offeredModel(host, projectId) });
      yield* Deferred.succeed(resume, undefined);
      assert.equal(yield* Fiber.join(worker), 2, 'one task chooses the messages and one sends the request');
      assert.equal(hooks.commitError, 'conflict');
      assert.equal(requests, 1);
      const { summaries: [saved] } = yield* read('project-summaries', { query: 'decisions' });
      const expanded = yield* expand(saved.id);
      assert.ok(expanded.state === 'ready');
      assert.deepEqual(expanded.originals.map(({ text }) => text), [question, answer]);
      return { at: DateTime.formatIso(at), saved, expanded };
    }), host.Domain.layer.pipe(Layer.provideMerge(host.selected), Layer.provideMerge(providers)));
    if (records) {
      assert.ok(records.some(row => row.record_key === 'settings'));
      assert.deepEqual(setReaderFloor(1), records);
    }
    return result;
  });

test('restart skips a dispatched summary with no answer and sends the waiting turn once',
  { skip: !process.env.T3_ROOT, timeout: 60_000, phases: 2 }, async (t, { root, phase }) => {
    const projectId = 'summary-restart';
    const host = await currentFixtureHost(t, projectId, root);
    const sent = Deferred.makeUnsafe<void>();
    let requests = 0;
    const providers = await providerLayer(host.infrastructure, model, (request: ScriptRequest) => {
      requests++;
      assert.equal(shown(messagesOf(request)[0]!), phase === 0 ? 'First question' : 'Second question');
      return phase === 0 ? request.beforeDispatch.pipe(
        Effect.andThen(Deferred.succeed(sent, undefined)), Effect.andThen(Effect.never),
      ) : scripted()(request);
    }, [], join(root, 'provider-home'));
    const drain = await drainGeneration(Layer.empty);
    const { EffectOutboxV2 } = await serverImports().load('orchestration-v2/EffectOutbox');
    await host.run(Effect.gen(function* () {
      if (phase === 0) {
        yield* host.createProject;
        const { write } = yield* host.Sink.EventSinkV2;
        const scope = { environmentId: host.environmentId, projectId };
        yield* write({ events: ['sent', 'waiting'].map(threadId => host.threadCreated({ ...scope, threadId })) });
        yield* setSummaries(host, projectId, { enabled: true, modelSelection: yield* offeredModel(host, projectId) });
        const now = yield* DateTime.now;
        const first = exchange('sent', 1, now, { input: { text: 'First question' } });
        yield* write({ events: [first.started, ...first.terminal] });
        yield* Effect.forkChild(drain);
        yield* Deferred.await(sent).pipe(Effect.timeout('10 seconds'));
        const second = exchange('waiting', 2, now, { input: { text: 'Second question' } });
        yield* write({ events: [second.started, ...second.terminal] });
        assert.equal(requests, 1);
        return;
      }

      yield* (yield* EffectOutboxV2).reconcileAfterProcessLoss;
      yield* drain;
      assert.equal(yield* drain, 0);
      assert.equal(requests, 1);
      const settings = yield* readSettings(host, projectId);
      assert.ok(settings.state === 'ready');
      assert.equal(settings.skipped, 1);
      assert.equal(settings.saved, 1);
      const { client } = reviewFixture(host, { environmentId: host.environmentId, projectId, threadId: 'waiting' });
      const { read } = yield* client;
      const result = Schema.decodeUnknownSync(searchProjectSummaries.output)(yield* read('project-summaries', {}));
      assert.ok(result.state === 'ready');
      assert.deepEqual(result.summaries.map(row => row.threadId), ['waiting']);
    }), host.Domain.layer.pipe(Layer.provideMerge(host.selected), Layer.provideMerge(providers)));
  });

test('withdrawing consent during a send keeps queued turns off across restart and renewed consent',
  { skip: !process.env.T3_ROOT, timeout: 60_000, phases: 2 }, async (t, { root, phase }) => {
    const projectId = 'summary-withdrawal';
    const host = await currentFixtureHost(t, projectId, root);
    const sent = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    const dispatched: string[] = [];
    const providers = await providerLayer(host.infrastructure, model, (request: ScriptRequest) => request.beforeDispatch.pipe(
      Effect.andThen(Effect.sync(() => { dispatched.push(shown(messagesOf(request)[0]!)); })),
      Effect.andThen(Deferred.succeed(sent, undefined)),
      Effect.andThen(phase === 0 ? Deferred.await(release) : Effect.void),
      Effect.andThen(scripted()({ ...request, beforeDispatch: Effect.void })),
    ), [], join(root, 'provider-home'));
    const drain = await drainGeneration(Layer.empty);
    await host.run(Effect.gen(function* () {
      const { write } = yield* host.Sink.EventSinkV2;
      const turn = Effect.fnUntraced(function* (threadId: string, ordinal: number, text: string) {
        const run = exchange(threadId, ordinal, yield* DateTime.now, { input: { text } });
        yield* write({ events: [run.started, ...run.terminal] });
      });
      const enable = Effect.gen(function* () {
        yield* setSummaries(host, projectId, { enabled: true, modelSelection: yield* offeredModel(host, projectId) });
      });
      if (phase === 0) {
        yield* host.createProject;
        const scope = { environmentId: host.environmentId, projectId };
        yield* write({ events: ['active', 'queued'].map(threadId => host.threadCreated({ ...scope, threadId })) });
        yield* enable;
        yield* turn('active', 1, 'Already sent');
        const worker = yield* Effect.forkChild(drain);
        yield* Deferred.await(sent).pipe(Effect.timeout('10 seconds'));
        yield* turn('queued', 2, 'Waiting for the provider');
        yield* setSummaries(host, projectId, { enabled: false });
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(worker);
        yield* turn('active', 3, 'Written while off');
        assert.deepEqual(dispatched, ['Already sent']);
        return;
      }

      const settings = yield* readSettings(host, projectId);
      assert.ok(settings.state === 'ready');
      assert.equal(settings.settings?.enabled, false);
      yield* drain;
      yield* enable;
      yield* drain;
      assert.deepEqual(dispatched, []);
      yield* turn('active', 4, 'After renewed consent');
      yield* drain;
      assert.deepEqual(dispatched, ['After renewed consent']);
    }), host.Domain.layer.pipe(Layer.provideMerge(host.selected), Layer.provideMerge(providers)));
  });
