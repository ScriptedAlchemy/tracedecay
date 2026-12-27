import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Schema from 'effect/Schema';
import { readProjectSummary } from '../../src/lcm/projectDefinition.ts';
import { currentFixtureHost } from '../fixtureHost.mjs';
import { drainGeneration, providerLayer } from '../generationFixture.mjs';
import { installedTest } from '../installedRestart.mjs';
import { model, offeredModel, scripted, setSummaries, type ScriptRequest } from '../projectSummaryFixture.mjs';
import { reviewFixture } from '../reviewFixture.mjs';
import { answer, exchange, question } from '../summaryExchange.mjs';

const test = installedTest(import.meta.filename);

// The other summary tests load the plugin's source. This one runs the emitted remote, or the installed release.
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
    const host = await currentFixtureHost(t, projectId, root);
    const scope = { environmentId: host.environmentId, projectId, threadId: 'author' };
    const { client } = reviewFixture(host, scope);
    let requests = 0;
    const providers = await providerLayer(host.infrastructure, model, (request: ScriptRequest) => { requests++; return scripted('We keep decisions in a store.')(request); });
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
      assert.equal(yield* drain, 2, 'one task chooses the messages and one sends the request');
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
