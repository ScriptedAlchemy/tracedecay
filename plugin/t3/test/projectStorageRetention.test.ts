import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from '@rstest/core';
import { PluginOperationError } from '@t3tools/contracts';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Schema from 'effect/Schema';
import * as SqlClient from 'effect/sql/SqlClient';
import { saveFact, searchMemory } from '../src/facts/definition.ts';
import { traceDecayRelease } from '../src/release.ts';
import { identity } from '../src/schema.ts';
import { featurePlugin } from '../src/server.ts';
import { database, panel } from './factsFixture.mjs';
import { fixtureHost } from './fixtureHost.mjs';

const projectId = 'retained-project';
const collectionId = 'project-adoption';
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

function reviewedImport(environmentId: string) {
  const target = { environmentId, projectId };
  const content = 'The older fork retained an imported decision.';
  const factId = 'imported-decision';
  const snapshot = {
    format: 'tracedecay-project-adoption-v1', source: { ...target, environmentId: 'older-fork' }, target, revision: 1,
    payload: {
      type: 'snapshot', counts: { facts: 1, summaries: 0 },
      facts: [{ status: 'saved', id: factId, revision: 1, content, sources: [] }],
      summaries: [],
      fork: {
        sourceSha256: digest('synthetic fork export'), counts: { facts: 1, history: 1, commands: 0, deliveries: 0, views: 0, summaries: 0 },
        facts: [{ factId, supersedes: null, supersededBy: null, verdict: null, userSourcePositions: [0] }],
        history: [{ sequence: 1, factId, revision: 1, event: 'created', actorKind: 'person',
          contentDigest: digest(content), content, sources: [{ kind: 'user' }], trustBefore: null, trustAfter: 0.5,
          helpful: null, relatedFactId: null, createdAt: '2026-12-01T00:00:00.000Z', reason: null, reviewedFactIds: [] }],
      },
    },
  };
  const snapshotDigest = digest(JSON.stringify(snapshot));
  const handoff = {
    format: 'tracedecay-adoption-handoff-v1', target, adoption: { digest: snapshotDigest, revision: 1 },
    mapping: { projects: [{ source: projectId, target: projectId }], threads: [] },
  };
  return { digest: snapshotDigest, export: snapshot, handoff: { digest: digest(JSON.stringify(handoff)), handoff } };
}

test.skipIf(!process.env.T3_ROOT)('reopens project memory and preserves previously imported records', async t => {
  const release = traceDecayRelease('http://127.0.0.1:1/mf-manifest.json', '/federation/tracedecay/mf-manifest.json', []);
  const host = await fixtureHost({ after: t.onTestFinished }, projectId, release);
  const { Runtime, Storage, Sink, environmentId, principal } = host;
  const selected = Runtime.layerFromSelection({ format: 1, plugins: [{ enabled: true, release }] },
    async () => ({ featurePlugin })).pipe(Layer.provideMerge(host.infrastructure));
  const scope = { type: 'thread' as const, environmentId, projectId, threadId: 'memory-thread' };
  const statement = 'The current project stores invoices in the ledger.';
  const imported = reviewedImport(environmentId);
  const migration = { id: 'paged-snapshots', fromVersion: 1, toVersion: 2,
    checksum: '661869d976e1e055b79850ea956a48f77c9ef640b0d457ec528e622d04108890' };

  const savedId = await host.run(Effect.gen(function* () {
    yield* host.createProject;
    yield* (yield* Sink.EventSinkV2).write({ events: [host.threadCreated(scope)] });
    const saved = yield* panel(host, scope)(saveFact, { kind: 'note', statement, memoryRevision: 0 }, 'save-existing-fact');
    assert.equal(saved.value.memoryRevision, 1);

    // Seed the earlier release's two commits through T3 storage, using its former collection declaration.
    const storage = (yield* Storage.FeatureProjectStorageStore).bind({
      pluginId: identity.pluginId, environmentId, isCurrent: () => true,
      collections: [{
        declaration: { localId: collectionId, schemaVersion: 2, minimumReaderVersion: 2, migrations: [migration] },
        schema: Schema.Json, migrations: [],
      }],
    });
    const { handoff, ...snapshot } = imported;
    const sql = yield* SqlClient.SqlClient;
    for (const [revision, value, mutationId] of [
      [0, snapshot, 'adoption.' + snapshot.digest], [1, imported, 'adoption-handoff.' + handoff.digest],
    ] as const) {
      yield* sql.withTransaction(storage.compileWrites([{
        collectionId, expectedRevision: revision, mutationId, changes: [{ type: 'put', key: 'adoption', value }],
      }], { scope, commandId: mutationId, source: { type: 'task', taskId: 'adoption' }, isCurrent: () => true }));
    }
    return saved.value.id;
  }), selected);

  const db = database(host);
  const storedImport = () => {
    const filter = 'WHERE plugin_id = ? AND project_id = ? AND collection_id = ?';
    const keys = [identity.pluginId, projectId, collectionId] as const;
    return {
      collections: db.rows(`SELECT * FROM plugin_project_collections ${filter}`, ...keys),
      records: db.rows(`SELECT * FROM plugin_project_records ${filter} ORDER BY record_key`, ...keys),
      commits: db.rows(`SELECT * FROM plugin_project_commits ${filter} ORDER BY revision`, ...keys),
    };
  };
  const before = storedImport();
  assert.equal(before.collections[0]?.revision, 2);
  assert.equal(before.commits.length, 2);
  assert.equal(before.commits[0]?.revision, 1);
  assert.equal(before.commits[1]?.revision, 2);
  assert.deepEqual(JSON.parse(String(before.records[0]?.value_json)), imported);

  // Each host.run opens a fresh scoped runtime and SQLite connection to the same file.
  await host.run(Effect.gen(function* () {
    const runtime = yield* Runtime.FeatureRuntime;
    const loaded = runtime.catalog[0];
    assert.equal(loaded?.available, true, JSON.stringify(loaded));
    const read = (operationId: string) => runtime.invoke({ ...identity, generation: loaded.generation,
      scope, operationId, operationVersion: searchMemory.version, requestId: operationId, input: {} }, principal);
    const found = Schema.decodeUnknownSync(searchMemory.output)((yield* read(searchMemory.localId)).value);
    assert.deepEqual(found.items.map(item => [item.type, item.type === 'fact' && item.id, item.text]),
      [['fact', savedId, statement]]);
    for (const operationId of ['adopted-decisions', 'adopted-summaries']) {
      const response = yield* Effect.result(read(operationId));
      assert.equal(response._tag, 'Failure', JSON.stringify(response));
      assert.equal(Schema.decodeUnknownSync(PluginOperationError)(response.failure).code, 'incompatible');
    }
  }), selected);
  assert.deepEqual(storedImport(), before);
}, 60_000);
