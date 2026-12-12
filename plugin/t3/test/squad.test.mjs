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
import { synchronize } from '../src/server.ts';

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

function sourceFor(threadId, records = {}) {
  const scope = { environmentId: 'environment', projectId: 'project', threadId };
  return {
    readWorkspace: Effect.succeed({ scope, revision: 'opaque', threadTitle: threadId }),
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
  const run = async (ids, failAt) => {
    const task = synchronize.pipe(
      Effect.provideService(FeatureProjectWorker, {
        generation: 'generation', cache: { revision: 'workspace' },
        worktrees: ({ afterThreadId, limit }) => {
          const offset = afterThreadId === undefined ? 0 : ids.indexOf(afterThreadId) + 1;
          const items = ids.slice(offset, offset + limit).map((threadId) => ({ threadId }));
          return Effect.succeed({ items, complete: offset + limit >= ids.length, nextThreadId: items.at(-1)?.threadId });
        },
      }),
      Effect.provideService(FeatureProjectStorage, {
        read: (_, key) => Effect.succeed({
          revision: commits.length, record: records.has(key) ? { value: records.get(key) } : null,
        }),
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
        thread: (id) => Effect.succeed(sourceFor(id)),
        readChanges: ({ cursor }) => {
          cursors.push(cursor);
          if (cursor === 'broken') return Effect.fail(new FeatureEvidenceError({ reason: 'invalid-input' }));
          return Effect.succeed({
            cursor: 'checkpoint-1', completeness: cursor ? 'complete' : 'resync-required', items: [],
          });
        },
        awaitChange: () => Effect.fail(stop),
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
