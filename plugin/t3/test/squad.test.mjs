import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FeatureEvidenceError, FeatureProjectEvidence } from '@t3tools/plugin-api/feature-evidence';
import {
  FeatureProjectStorage, FeatureProjectStorageCommit, FeatureProjectStorageWriter,
} from '@t3tools/plugin-api/feature-project-storage';
import { FeatureProjectWorker } from '@t3tools/plugin-api/feature-project-workers';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';

import { readThread } from '../src/evidence.ts';
import { squadForProject } from '../src/projection.ts';
import { featurePlugin, synchronize } from '../src/server.ts';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';

const timestamp = '2026-12-11T00:00:00.000Z';
function executionNode(id, kind, parentNodeId) {
  return {
    id, kind, parentNodeId, rootNodeId: 'root', runId: 'run', threadId: 'lead',
    status: parentNodeId ? 'running' : 'completed', countsForRun: false,
    providerThreadId: null, providerTurnId: null, nativeItemRef: null,
    runtimeRequestId: null, checkpointScopeId: null, startedAt: timestamp,
    completedAt: parentNodeId ? null : timestamp,
  };
}

function sourceFor(threadId, records = {}, archived = false) {
  const scope = { environmentId: 'environment', projectId: 'project', threadId };
  return {
    readWorkspace: Effect.succeed({
      scope, revision: 'opaque', watermark: 1, threadTitle: threadId, threadArchived: archived,
    }),
    query({ kind, revision, activeOnly }) {
      assert.equal(revision, 'opaque');
      if (kind === 'thread') {
        return Effect.succeed({ items: [{ id: threadId, characters: 150000 }], nextCursor: null });
      }
      const items = (records[kind] ?? []).filter((item) => !activeOnly || item.status !== 'completed');
      return Effect.succeed({ items: items.map(({ id }) => ({ id, characters: 800 })), nextCursor: null });
    },
    readRecord({ kind, id, revision }) {
      assert.equal(revision, 'opaque');
      const record = records[kind].find((item) => item.id === id);
      if (!record) return Effect.fail(new FeatureEvidenceError({ reason: 'not-found' }));
      const json = JSON.stringify(record);
      return Effect.succeed({ json, characters: json.length, nextOffset: null });
    },
  };
}

test('retains an oversized thread and resolves overlapping calls through its completed turn', async () => {
  const summary = await Effect.runPromise(readThread(sourceFor('lead', {
    node: [executionNode('root', 'root_turn', null), executionNode('a', 'tool_call', 'root'),
      executionNode('b', 'tool_call', 'root')],
    'runtime-request': [{
      id: '0', nodeId: 'a', providerTurnId: null, nativeRequestRef: null, kind: 'command',
      status: 'pending', responseCapability: { type: 'not_resumable', reason: 'Session ended' },
      createdAt: timestamp, resolvedAt: null,
    }],
    'turn-item': [
      { id: 'other', type: 'tool_call', reason: null, questions: null, prompt: ['unrelated'] },
      { id: 'approval', type: 'approval_request', requestId: '0', reason: 'Needs permission' },
    ],
  }), 'lead'));
  assert.equal(summary.actors.length, 1);
  assert.equal(summary.actors[0].status, null);
  assert.equal(summary.operations.length, 2);
  assert.notEqual(summary.operations[0].id, summary.operations[1].id);
  assert.ok(summary.operations.every((operation) => operation.actorId === summary.actors[0].id));
  assert.equal(summary.requests[0].owner.threadId, 'lead');
  assert.equal(summary.requests[0].owner.requestId, '0');
  assert.equal(summary.requests[0].reason, 'Needs permission');
  assert.equal(summary.requests[0].response.reason, 'Session ended');
  assert.equal(squadForProject('project', [summary], false).coverage.actors, 'partial');
});

test('joining a delegate and child thread is independent of page order', async () => {
  const [lead, child] = await Promise.all(['lead', 'child'].map((id) =>
    Effect.runPromise(readThread(sourceFor(id), id))));
  const parentId = lead.actors[0].id;
  const delegate = { ...child.actors[0], parentId, name: 'Relay', link: 'linked', status: 'running' };
  child.actors[0] = { ...child.actors[0], parentId, link: 'linked' };
  lead.actors.push(delegate);
  for (const pages of [[lead, child], [child, lead]]) {
    const squad = squadForProject('project', pages, false);
    assert.equal(squad.actors.length, 2);
    assert.deepEqual(squad.actors.find((actor) => actor.id === delegate.id), delegate);
  }
});

function workerStore() {
  const records = new Map();
  const commits = [];
  const cursors = [];
  const stop = new Error('worker idle');
  const interrupted = new Error('publication interrupted');
  const run = async (ids, failAt, options = {}) => {
    const archived = new Set(options.archived ?? []);
    const failures = options.failures ?? {};
    const wakes = options.wakes ?? [];
    const task = synchronize.pipe(
      Effect.provideService(FeatureProjectWorker, {
        project: { environmentId: 'environment', projectId: 'project' },
        generation: 'generation', cache: { revision: 'workspace' },
        worktrees: ({ afterThreadId, limit }) => {
          const offset = afterThreadId === undefined ? 0 : ids.indexOf(afterThreadId) + 1;
          const items = ids.slice(offset, offset + limit).map((threadId) => ({ threadId, archived: archived.has(threadId) }));
          return Effect.succeed({ items, complete: offset + limit >= ids.length, nextThreadId: items.at(-1)?.threadId });
        },
      }),
      Effect.provideService(FeatureProjectStorage, {
        read: (_, key) => Effect.sync(() => ({
          revision: commits.length, record: records.has(key) ? { value: records.get(key) } : null,
        })),
      }),
      Effect.provideService(FeatureProjectStorageWriter, {
        commit: (_, input) => Effect.suspend(() => {
          if (commits.length === failAt) return Effect.fail(interrupted);
          const commit = Schema.decodeUnknownSync(FeatureProjectStorageCommit)(input);
          assert.equal(commit.expectedRevision, commits.length);
          for (const change of commit.changes) {
            if (change.type === 'clear') records.clear();
            else if (change.type === 'delete') records.delete(change.key);
            else records.set(change.key, change.value);
          }
          commits.push(commit);
          return Effect.succeed({ revision: commits.length });
        }),
      }),
      Effect.provideService(FeatureProjectEvidence, {
        thread: (id) => Effect.succeed(sourceFor(id, {}, archived.has(id))),
        readChanges: Effect.fn('readChanges')(function* ({ cursor }) {
          if (options.onWindow) yield* Effect.promise(() => options.onWindow(cursor));
          cursors.push(cursor);
          if (cursor === 'broken') yield* new FeatureEvidenceError({ reason: 'invalid-input' });
          const failure = failures.readChanges?.shift();
          if (failure) yield* new FeatureEvidenceError({ reason: failure });
          return {
            cursor: 'checkpoint-1', completeness: cursor ? 'complete' : 'resync-required',
            items: options.changes ?? [],
          };
        }),
        awaitChange: () => Effect.gen(function* () {
          if (options.onReady) yield* Effect.promise(options.onReady);
          const next = wakes.shift();
          if (next === undefined) return yield* Effect.fail(stop);
          if (next) return yield* new FeatureEvidenceError({ reason: next });
        }),
      }),
    );
    const observed = await Effect.runPromise(Effect.flip(task));
    assert.equal(observed, failAt === undefined ? stop : interrupted);
  };
  return { records, commits, cursors, run };
}

test('small refreshes publish a single checkpoint and an idle restart is a no-op', async () => {
  const store = workerStore();
  await store.run(['one', 'two']);
  assert.equal(store.commits.length, 1);
  assert.equal(store.records.size, 3);
  await store.run(['one', 'two']);
  assert.equal(store.commits.length, 1);
  assert.deepEqual(store.cursors, [undefined, 'checkpoint-1']);
  store.records.set('checkpoint', { ...store.records.get('checkpoint'), cursor: 'broken' });
  await store.run(['two']);
  assert.deepEqual(store.cursors.slice(-2), ['broken', undefined]);
  assert.equal(store.records.has('thread/one'), false);
});

test('interrupted multi-page publication withholds the cursor until the whole project is rebuilt', async () => {
  const store = workerStore();
  const ids = Array.from({ length: 130 }, (_, i) => 'thread-' + i);
  await store.run(ids, 1);
  assert.equal(store.records.get('checkpoint').cursor, null);
  await store.run(ids);
  assert.equal(store.records.get('checkpoint').cursor, 'checkpoint-1');
  assert.equal(store.records.size, ids.length + 1);
  assert.equal(store.commits.length, 4);
  assert.deepEqual(store.cursors, [undefined, undefined]);
});

const checkpointOf = (store) => store.records.get('checkpoint');
const threadKeys = (store) => [...store.records.keys()].filter((key) => key.startsWith('thread/')).sort();

test('a stale awaitChange cursor is caught up from the start instead of failing the worker', async () => {
  const store = workerStore();
  await store.run(['one'], undefined, { wakes: ['stale', 'stale'] });
  assert.deepEqual(store.cursors, [undefined, undefined, undefined]);
  assert.equal(checkpointOf(store).cursor, 'checkpoint-1');
});

test('a transient read failure is retried with backoff and never publishes partial evidence', async () => {
  const store = workerStore();
  await store.run(['one'], undefined, { failures: { readChanges: ['unavailable', 'internal'] } });
  assert.equal(store.commits.length, 1);
  assert.deepEqual(threadKeys(store), ['thread/one']);
});

test('an archived thread is removed on catch-up and on rebuild, and restored when unarchived', async () => {
  const store = workerStore();
  await store.run(['one', 'two']);
  assert.deepEqual(threadKeys(store), ['thread/one', 'thread/two']);
  const change = { sequence: 1, subject: 'thread', eventType: 'thread.metadata-updated', threadId: 'two', membership: 'present' };
  await store.run(['one', 'two'], undefined, { archived: ['two'], changes: [change] });
  assert.deepEqual(threadKeys(store), ['thread/one']);
  store.records.set('checkpoint', { ...checkpointOf(store), cursor: 'broken' });
  await store.run(['one', 'two'], undefined, { archived: ['two'] });
  assert.deepEqual(threadKeys(store), ['thread/one']);
  await store.run(['one', 'two'], undefined, { changes: [change] });
  assert.deepEqual(threadKeys(store), ['thread/one', 'thread/two']);
});

async function readSquadPage(store, input = {}) {
  const [handler] = await Effect.runPromise(featurePlugin.activate);
  return Effect.runPromise(handler.handle(input).pipe(
    Effect.provideService(FeatureProjectStorage, {
      read: (_, key) => Effect.succeed({
        revision: store.commits.length, record: store.records.has(key) ? { value: store.records.get(key) } : null,
      }),
      list: (_, { prefix = '', cursor, limit = 32 }) => Effect.succeed({
        revision: store.commits.length, complete: true,
        records: [...store.records].filter(([key]) => key.startsWith(prefix) && key > (cursor?.afterKey ?? ''))
          .slice(0, limit).map(([key, value]) => ({ key, schemaVersion: 1, value })),
      }),
    }),
    Effect.provideService(FeatureServiceInvocation, {
      scope: { type: 'project', environmentId: 'environment', projectId: 'project' },
      principal: { sessionId: 'session' }, pluginId: 'tracedecay/workspace', consumerPluginId: 'tracedecay/workspace',
    }),
  ));
}

test('a reader sees retrying while a pass is in flight and never a false unchanged', async () => {
  const store = workerStore();
  const ids = Array.from({ length: 130 }, (_, i) => 'thread-' + i);
  await store.run(ids, 1);
  const revision = store.commits.length;
  assert.equal((await readSquadPage(store, { knownRevision: revision })).state, 'retrying');
  await store.run(ids, undefined, { onReady: async () => {
    const settled = await readSquadPage(store);
    assert.equal(settled.state, 'ready');
    assert.equal((await readSquadPage(store, { knownRevision: settled.revision })).state, 'unchanged');
  } });
  await assert.rejects(readSquadPage(store), { reason: 'unavailable' });
});

test('a failed wake pauses reads until the same worker has caught up again', async () => {
  const store = workerStore();
  let ready = 0;
  await store.run(['one'], undefined, {
    wakes: ['unavailable'],
    onWindow: async cursor => {
      if (cursor) assert.equal((await readSquadPage(store)).state, 'retrying');
    },
    onReady: async () => {
      ready++;
      assert.equal((await readSquadPage(store)).state, 'ready');
    },
  });
  assert.equal(ready, 2);
  assert.equal(store.commits.length, 1);
});

test('the newest observed status wins without losing the delegation link or parsing revisions', async () => {
  const [lead, child] = await Promise.all(['lead', 'child'].map(id =>
    Effect.runPromise(readThread(sourceFor(id), id))));
  lead.revision = 'opaque-z';
  child.revision = 'opaque-a';
  child.watermark = 9;
  lead.actors.push({ ...child.actors[0], name: 'Relay', link: 'linked',
    parentId: lead.actors[0].id, status: 'running' });
  child.actors[0].status = 'completed';
  child.actors[0].endedAt = timestamp;
  for (const pages of [[child, lead], [lead, child]]) {
    const actor = squadForProject('project', pages, false).actors.find(row => row.id === child.actors[0].id);
    assert.equal(actor.name, 'Relay');
    assert.equal(actor.link, 'linked');
    assert.equal(actor.status, 'completed');
    assert.equal(actor.endedAt, timestamp);
  }
});
