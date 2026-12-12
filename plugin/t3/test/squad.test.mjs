import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  FeatureEvidenceError, FeatureEvidenceWorkspace, FeatureProjectEvidence,
} from '@t3tools/plugin-api/feature-evidence';
import {
  FeatureProjectStorage, FeatureProjectStorageCommit, FeatureProjectStorageWriter,
} from '@t3tools/plugin-api/feature-project-storage';
import { FeatureProjectWorker } from '@t3tools/plugin-api/feature-project-workers';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';

import { readThread } from '../src/evidence.ts';
import { squadForProject } from '../src/projection.ts';
import { worker } from '../src/release.ts';
import { ThreadSummary } from '../src/schema.ts';
import { featurePlugin, synchronize } from '../src/server.ts';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';

const timestamp = '2026-12-11T00:00:00.000Z';
const workspaceRoot = '/fixtures/secret-project-parent/trace';
function appThread(id, fields = {}) {
  return {
    id, projectId: 'project', title: id, providerInstanceId: 'codex',
    createdBy: 'user', creationSource: 'web', modelSelection: { instanceId: 'codex', model: 'gpt-6' },
    runtimeMode: 'auto', interactionMode: 'default', branch: null, worktreePath: null,
    activeProviderThreadId: null, forkedFrom: null, createdAt: timestamp, updatedAt: timestamp,
    archivedAt: null, deletedAt: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    ...fields,
  };
}

function prLink(number, fields = {}) {
  return {
    host: 'github.com', repository: 'Team/Repo', number,
    url: 'https://github.com/Team/Repo/pull/' + number,
    source: 'agent', linkedAt: timestamp, snapshot: null, stack: null, ...fields,
  };
}

function legacyPr(number, fields = {}) {
  return { projectId: 'project', repository: 'team/repo', number,
    url: 'https://github.com/team/repo/pull/' + number, ...fields };
}

function issueLink(fields = {}) {
  return {
    tracker: 'linear', host: 'linear.app', scope: 'ENG', key: 'ENG-123', displayKey: 'ENG-123',
    title: 'Improve discovery', projectId: 'project', url: 'https://linear.app/team/issue/ENG-123',
    source: 'manual', linkedAt: timestamp, ...fields,
  };
}

function subagentRecord(i, status, childThreadId = 'thread-' + i) {
  return {
    id: 'child-' + i, threadId: 'lead', runId: 'run', parentNodeId: 'root',
    origin: 'provider_native', createdBy: 'agent', driver: 'codex', providerInstanceId: 'codex',
    providerThreadId: null, childThreadId, nativeTaskRef: null,
    prompt: 'Review', title: 'Review ' + i + ' ' + 'x'.repeat(105), model: null,
    status, result: null, startedAt: timestamp,
    completedAt: status === 'completed' ? timestamp : null, updatedAt: timestamp,
  };
}

function executionNode(id, kind, parentNodeId) {
  return {
    id, kind, parentNodeId, rootNodeId: 'root', runId: 'run', threadId: 'lead',
    status: parentNodeId ? 'running' : 'completed', countsForRun: false,
    providerThreadId: null, providerTurnId: null, nativeItemRef: null,
    runtimeRequestId: null, checkpointScopeId: null, startedAt: timestamp,
    completedAt: parentNodeId ? null : timestamp,
  };
}

function sourceFor(threadId, records = {}, archived = false, oversizedThread = false) {
  const scope = { environmentId: 'environment', projectId: 'project', threadId };
  const thread = records.thread?.find(row => row.id === threadId);
  const recordsOf = kind => (records[kind] ?? []).filter(row => !row.threadId || row.threadId === threadId);
  return {
    readWorkspace: Effect.succeed(Schema.decodeUnknownSync(FeatureEvidenceWorkspace)({
      scope, revision: 'opaque', watermark: 1, projectTitle: 'Trace', threadTitle: thread?.title ?? threadId,
      workspaceRoot, cwd: thread?.worktreePath ?? workspaceRoot,
      worktreePath: thread?.worktreePath ?? null, branch: thread?.branch ?? null,
      projectArchived: false, projectDeleted: false, threadDeleted: false, threadArchived: archived,
    })),
    query({ kind, revision, activeOnly, cursor, limit }) {
      assert.equal(revision, 'opaque');
      if (kind === 'thread') {
        const items = oversizedThread ? [{ id: threadId, characters: 150000 }]
          : thread ? [{ id: threadId, characters: [...JSON.stringify(thread)].length }] : [];
        return Effect.succeed({ items, nextCursor: null });
      }
      const items = recordsOf(kind).filter((item) => !activeOnly || item.status !== 'completed');
      const offset = Number(cursor ?? 0);
      return Effect.succeed({
        items: items.slice(offset, offset + limit).map(({ id }) => ({ id, characters: 800 })),
        nextCursor: offset + limit < items.length ? String(offset + limit) : null,
      });
    },
    readRecord({ kind, id, revision, offset, limit }) {
      assert.equal(revision, 'opaque');
      const record = recordsOf(kind).find((item) => item.id === id);
      if (!record) return Effect.fail(new FeatureEvidenceError({ reason: 'not-found' }));
      const characters = [...JSON.stringify(record)];
      const nextOffset = offset + limit < characters.length ? offset + limit : null;
      return Effect.succeed({ json: characters.slice(offset, offset + limit).join(''),
        characters: characters.length, nextOffset });
    },
    readLinkedPullRequest() { assert.fail('Squad should use only saved thread links'); },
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
  }, false, true), 'lead'));
  assert.equal(summary.actors.length, 1);
  assert.equal(summary.actors[0].status, null);
  assert.equal(summary.operations.length, 2);
  assert.notEqual(summary.operations[0].id, summary.operations[1].id);
  assert.ok(summary.operations.every((operation) => operation.actorId === summary.actors[0].id));
  assert.equal(summary.requests[0].owner.threadId, 'lead');
  assert.equal(summary.requests[0].owner.requestId, '0');
  assert.equal(summary.requests[0].reason, 'Needs permission');
  assert.equal(summary.requests[0].response.reason, 'Session ended');
  assert.match(summary.gaps.join(' '), /oversized source record/);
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
        generation: 'generation', cache: { revision: 'workspace-' + worker.version },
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
        thread: (id) => Effect.succeed(sourceFor(id, options.records ?? {}, archived.has(id))),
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

test('saved thread links and checkout identity reach the owning actor through storage', async () => {
  const store = workerStore();
  const snapshot = {
    title: 'Project search update', state: 'open', isDraft: true, headBranch: 'search', baseBranch: 'main',
    updatedAt: timestamp, syncedAt: timestamp, reviewDecision: 'changes-requested', checksState: 'pending',
  };
  const childPath = '/fixtures/secret-worktree-parent/trace';
  const thread = [
    appThread('lead', { branch: 'main', pullRequests: [prLink(123, { snapshot })], issues: [issueLink()] }),
    appThread('child', {
      branch: 'child-branch', worktreePath: childPath,
      lineage: { parentThreadId: 'lead', relationshipToParent: 'subagent', rootThreadId: 'lead' },
      pullRequests: [prLink(124, { snapshot: { ...snapshot, title: 'Delegate work', isDraft: false,
        reviewDecision: undefined, checksState: undefined } })],
    }),
    appThread('same-checkout', { branch: 'other-observed-branch' }),
    appThread('title-only', { title: 'Fix issue ENG-123 and PR #123' }),
  ];
  await store.run(thread.map(row => row.id), undefined, {
    records: { thread, node: [executionNode('root', 'root_turn', null)],
      subagent: [subagentRecord(0, 'running', 'child'), subagentRecord(1, 'running', null)] },
    onReady: async () => {
      const { threads } = await readSquadPage(store);
      const leadThread = threads.find(row => row.threadId === 'lead');
      assert.equal(leadThread.actors.filter(actor => actor.work || actor.checkout).length, 1);
      for (const pages of [threads, [...threads].reverse()]) {
        const { actors } = squadForProject('project', pages, false);
        const actor = id => actors.find(row => row.id === JSON.stringify(['thread', id]));
        const lead = actor('lead');
        const child = actor('child');
        const same = actor('same-checkout');
        assert.equal(child.name, 'Review 0 ' + 'x'.repeat(105));
        assert.equal(child.status, 'running');
        assert.equal(child.parentId, lead.id);
        assert.match(lead.checkout.id, /^[0-9a-f]{64}$/);
        assert.deepEqual(lead.checkout, { id: same.checkout.id, name: 'trace', branch: 'main' });
        assert.equal(same.checkout.branch, 'other-observed-branch');
        assert.equal(child.checkout.name, 'trace');
        assert.equal(child.checkout.branch, 'child-branch');
        assert.notEqual(lead.checkout.id, child.checkout.id);
        assert.equal(actor('title-only').checkout.branch, null);
        assert.equal(actor('title-only').work, undefined);
        assert.deepEqual(lead.work.map(({ id, ...work }) => work), [
          { kind: 'pr', scope: 'Team/Repo', key: '#123', title: 'Project search update',
            snapshot: { state: 'open', draft: true, review: 'changes-requested', checks: 'pending', syncedAt: timestamp } },
          { kind: 'issue', scope: 'ENG', key: 'ENG-123', title: 'Improve discovery' },
        ]);
        assert.deepEqual(child.work.map(({ id, ...work }) => work), [
          { kind: 'pr', scope: 'Team/Repo', key: '#124', title: 'Delegate work',
            snapshot: { state: 'open', draft: false, review: null, checks: null, syncedAt: timestamp } },
        ]);
        const native = actors.find(row => row.id === JSON.stringify(['node', 'lead', 'child-1']));
        assert.equal(native.work, undefined);
        assert.equal(native.checkout, undefined);
      }
      assert.doesNotMatch(JSON.stringify(threads), /secret-project-parent|secret-worktree-parent/);
    },
  });
});

test('thread work deduplicates canonical link keys and honors saved dismissals and legacy links', async () => {
  const snapshot = {
    title: 'Synced title', state: 'merged', isDraft: false, headBranch: 'topic', baseBranch: 'main',
    updatedAt: null, syncedAt: timestamp, reviewDecision: 'approved', checksState: 'passing',
  };
  const enterprise = prLink(123, { host: 'git.example.test', url: 'https://git.example.test:8443/team/repo/pull/123' });
  const meta = appThread('lead', {
    pullRequests: [prLink(123), prLink(123, { host: 'GITHUB.COM', repository: 'team/repo', snapshot }),
      enterprise, prLink(8, { host: 'source.tanstack.com', repository: '%40Team/Repo.private',
        url: 'https://source.tanstack.com/@Team/Repo/pull/8' }),
      prLink(8, { host: 'source.tanstack.com', repository: 'team/repo',
        url: 'https://source.tanstack.com/@Team/Repo/pull/8', snapshot }),
      prLink(42, { source: 'stack-dismissed' }), prLink(42, { repository: 'team/repo', snapshot })],
    linkedPullRequest: legacyPr(88), branchPullRequest: legacyPr(42),
    issues: [issueLink(), issueLink({ host: 'LINEAR.APP', scope: 'eng', projectId: 'other' }),
      issueLink({ tracker: 'jira', host: 'jira.example.test', url: 'https://jira.example.test/browse/ENG-123' }),
      issueLink({ tracker: 'github', scope: 'Team/Repo', host: 'github.com', key: '123', displayKey: '#123',
        url: 'https://github.com/Team/Repo/issues/123' })],
  });
  const workOf = async row => (await Effect.runPromise(
    readThread(sourceFor(row.id, { thread: [row] }), row.id))).actors[0].work;
  const work = await workOf(meta);
  assert.equal(new Set(work.map(item => item.id)).size, 6);
  assert.deepEqual(work.map(({ scope, key }) => [scope, key]), [
    ['team/repo', '#123'], ['git.example.test:8443/Team/Repo', '#123'],
    ['source.tanstack.com/team/repo', '#8'], ['ENG', 'ENG-123'],
    ['jira.example.test/ENG', 'ENG-123'], ['Team/Repo', '#123'],
  ]);
  assert.equal(work[0].snapshot.state, 'merged');
  assert.equal(work[0].snapshot.review, 'approved');
  assert.equal(work[0].snapshot.checks, 'passing');
  assert.equal(work[2].title, 'Synced title');
  const legacy = await workOf(appThread('legacy', { linkedPullRequest: legacyPr(123) }));
  assert.deepEqual(legacy, [{ ...work[0], title: null, snapshot: null }]);
  const branch = await workOf(appThread('branch', { branchPullRequest: legacyPr(123, { url: enterprise.url }) }));
  assert.equal(branch, undefined);
  assert.equal(await workOf(appThread('unlinked', { pullRequests: [], linkedPullRequest: legacyPr(123) })), undefined);
  assert.equal(await workOf(appThread('dismissed', {
    pullRequests: [prLink(42, { source: 'stack-dismissed' })], branchPullRequest: legacyPr(42),
  })), undefined);
});

test('forge aliases and equivalent repository escaping identify the same saved PR', async () => {
  const thread = appThread('lead', { pullRequests: [
    prLink(12, { host: 'altssh.gitlab.com', repository: 'team/Ä project',
      url: 'https://gitlab.com/team/%C3%84%20project/-/merge_requests/12' }),
    prLink(12, { host: 'gitlab.com', repository: 'TEAM/%C3%84%20project',
      url: 'https://gitlab.com/TEAM/%C3%84%20project/-/merge_requests/12' }),
    prLink(13, { host: 'altssh.bitbucket.org', repository: 'team/repo',
      url: 'https://bitbucket.org/team/repo/pull-requests/13' }),
    prLink(13, { host: 'bitbucket.org', repository: 'team/repo', url: 'https://bitbucket.org/team/repo/pull-requests/13' }),
    prLink(14, { host: 'project.visualstudio.com', repository: 'DefaultCollection/_git/team%20repo',
      url: 'https://project.visualstudio.com/DefaultCollection/_git/team%20repo/pullrequest/14' }),
    prLink(14, { host: 'dev.azure.com', repository: 'project/team%20repo/_git/team%20repo',
      url: 'https://dev.azure.com/project/team%20repo/_git/team%20repo/pullrequest/14' }),
  ] });
  const summary = await Effect.runPromise(readThread(sourceFor('lead', { thread: [thread] }), 'lead'));
  assert.deepEqual(summary.actors[0].work.map(entry => entry.key), ['#12', '#13', '#14']);
});

test('a changed worker cache refreshes older summaries with optional metadata fields', async () => {
  const store = workerStore();
  const old = {
    type: 'thread', threadId: 'lead', revision: 'before', actors: [{ id: 'old', name: 'Old', provider: 'codex',
      parentId: null, link: 'root', status: null, startedAt: null, endedAt: null }],
    operations: [], requests: [], gaps: [],
  };
  assert.deepEqual(Schema.decodeUnknownSync(ThreadSummary)(old), old);
  store.records.set('thread/lead', old);
  store.records.set('checkpoint', { type: 'checkpoint', cache: 'workspace-2', cursor: 'old-cursor' });
  const thread = [appThread('lead', { issues: [issueLink()] })];
  await store.run(['lead'], undefined, { records: { thread } });
  assert.deepEqual(store.cursors, [undefined]);
  assert.equal(store.records.get('thread/lead').actors[0].work[0].key, 'ENG-123');
});

test('a thread change replaces saved work and checkout metadata', async () => {
  const store = workerStore();
  const thread = [appThread('lead', { branch: 'main', pullRequests: [prLink(123)], issues: [issueLink()] })];
  await store.run(['lead'], undefined, { records: { thread } });
  const initial = store.records.get('thread/lead').actors[0];
  assert.equal(initial.work.length, 2);
  const changed = [appThread('lead', {
    branch: 'next', worktreePath: '/fixtures/secret-next-parent/next', pullRequests: [], issues: [],
  })];
  await store.run(['lead'], undefined, {
    records: { thread: changed },
    changes: [{ sequence: 1, subject: 'thread', eventType: 'thread.metadata-updated', threadId: 'lead', membership: 'present' }],
    onReady: async () => {
      const { threads } = await readSquadPage(store);
      const changedActor = squadForProject('project', threads, false).actors[0];
      assert.equal(changedActor.work, undefined);
      assert.equal(changedActor.checkout.name, 'next');
      assert.equal(changedActor.checkout.branch, 'next');
      assert.notEqual(changedActor.checkout.id, initial.checkout.id);
    },
  });
});

test('large saved work lists leave room for active delegates and pending requests', async () => {
  const store = workerStore();
  const issues = Array.from({ length: 80 }, (_, i) => issueLink({
    key: 'ENG-' + i, displayKey: 'ENG-' + i, title: '🔎'.repeat(270),
  }));
  const thread = [appThread('lead', { issues })];
  const subagent = Array.from({ length: 230 }, (_, i) => subagentRecord(i, i < 200 ? 'completed' : 'running'));
  await store.run(['lead'], undefined, {
    records: { thread, node: [executionNode('root', 'root_turn', null)], subagent, 'runtime-request': [{
      id: 'approval-1', nodeId: 'child-229', providerTurnId: null, nativeRequestRef: null, kind: 'command',
      status: 'pending', responseCapability: { type: 'live', providerSessionId: 'provider-session' },
      createdAt: timestamp, resolvedAt: null,
    }] },
  });
  const summary = store.records.get('thread/lead');
  assert.ok(Buffer.byteLength(JSON.stringify(summary)) <= 48000);
  assert.match(summary.gaps.join(' '), /Some linked work exceeded/);
  assert.ok(summary.actors[0].work.length > 0 && summary.actors[0].work.length < issues.length);
  assert.equal(summary.actors.filter(a => a.status === 'running').length, 30);
  assert.equal(summary.operations.filter(o => o.kind === 'subagent').length, 30);
  assert.equal(summary.requests[0].owner.requestId, 'approval-1');
  assert.ok(summary.actors.some(actor => actor.id === summary.requests[0].implicated.actorId));
});

test('a busy lead keeps all 30 live delegates when 200 older delegations fill the history pages', async () => {
  const store = workerStore();
  const subagent = Array.from({ length: 230 }, (_, i) => subagentRecord(i, i < 200 ? 'completed' : 'running'));
  await store.run(['lead'], undefined, {
    records: { node: [executionNode('root', 'root_turn', null)], subagent },
  });
  const summary = store.records.get('thread/lead');
  assert.ok(Buffer.byteLength(JSON.stringify(summary)) <= 48000);
  assert.ok(summary.gaps.length > 0);
  assert.equal(summary.actors.filter(a => a.status === 'running').length, 30);
  assert.equal(summary.operations.filter(o => o.kind === 'subagent').length, 30);
  assert.ok(summary.operations.every(o => o.actorId === summary.actors[0].id));
});
