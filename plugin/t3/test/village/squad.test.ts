import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from '@rstest/core';
import { OrchestrationV2TurnItemJson, PluginOperationJson, ThreadId } from '@t3tools/contracts';
import type { FeatureOperation, PluginScreenItem, PluginScreenParameters } from '@t3tools/plugin-api/feature';
import {
  FeatureEvidence, FeatureEvidenceError, FeatureEvidenceWorkspace, FeatureProjectEvidence,
} from '@t3tools/plugin-api/feature-evidence';
import { FeatureProjectStorageError,
  FeatureProjectStorage, FeatureProjectStorageCommit, FeatureProjectStorageWriter,
} from '@t3tools/plugin-api/feature-project-storage';
import { FeatureProjectWorker, FeatureProjectWorkerError } from '@t3tools/plugin-api/feature-project-workers';
import * as Clock from 'effect/Clock';
import * as DateTime from 'effect/DateTime';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';

import type { PullRequest } from '../../../../dashboard/src/workspaces/agents/squad/model.ts';
import { readThread as readThreadOnce, type ThreadHistory } from '../../src/evidence.ts';
import { changeStages } from '../../../../dashboard/src/workspaces/agents/squad/village/changeStages.ts';
import { changeWitness } from '../../../../dashboard/src/workspaces/agents/squad/village/changeWitness.ts';
import { observedTravel } from '../../../../dashboard/src/workspaces/agents/squad/village/travel.ts';
import { observedDestination } from '../../../../dashboard/src/workspaces/agents/squad/village/workPlace.ts';
import { squadForProject, threadKey, unreadGap } from '../../src/projection.ts';
import { stackGaps } from '../../src/stackGaps.ts';
import { worker } from '../../src/release.ts';
import { readSquad, ThreadSummary } from '../../src/schema.ts';
import { readBramblewickScreen, screenView, squadPageModel } from '../../src/bramblewickScreen.ts';
import { heldRoster, readPages } from '../../src/readPages.ts';
import { askRoster, awaitRoster, demandFor, projectKey } from '../../src/rosterDemand.ts';
import { featurePlugin, synchronize } from '../../src/server.ts';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';

// Most of these tests have no timeout of their own.

type Fields = Record<string, unknown>;
type Writable<T> = T extends object ? { -readonly [K in keyof T]: T[K] } : T;
type Mutable = Writable<Omit<ThreadSummary, 'actors' | 'compaction'>> & {
  actors: Writable<ThreadSummary['actors'][number]>[]; compaction?: NonNullable<ThreadSummary['compaction']>;
};
type Pr = PullRequest;
type Tool = NonNullable<ThreadSummary['actors'][number]['tools']>[number];
type Placed = { id: string; checkoutId: string | null };
type SquadPage = typeof readSquad.output.Type;
type Row = Fields & {
  id: string; threadId?: string; runId?: string | null; status?: string; type?: string; title?: string | null;
  worktreePath?: string | null; branch?: string | null; updatedAt?: unknown; message?: object;
  pendingBackgroundTasks?: unknown[];
};
/** Records by evidence kind, as a host would hold them. */
type Records = { [kind: string]: readonly object[] | undefined };
type Evidence = FeatureEvidence['Service'];
type ErrorReason = FeatureEvidenceError['reason'];
type Change = { eventType: string; entityId: string | null; subject: string };
type Page = Effect.Success<ReturnType<Evidence['query']>>;
type ChangePage = Effect.Success<ReturnType<Evidence['readChanges']>>;
type Read = { kind: string; id: string; offset: number; limit: number };
type Asked = { kind: string; turnItemFilter: string | undefined; messageMetadata: boolean | undefined; cursor: string | undefined; limit: number };
type Batched = { kind: string; ids: readonly string[] };
type SourceOptions = {
  scope?: object; checkoutChanges?: Change[]; changes?: Change[];
  queries?: Asked[]; reads?: Read[]; messageMetadata?: 'stale';
  messageRevision?: (cursor: string | undefined) => string | undefined; finishedRevision?: string;
  queryPage?: (query: Fields & { kind: string; turnItemFilter: string | undefined; cursor: string | undefined }, page: Page) => Page | undefined;
  changesError?: ErrorReason; prunedThroughSequence?: number; checkoutPage?: (page: ChangePage) => ChangePage | undefined;
  replaceRecord?: (kind: string, record: Row) => object | undefined;
  recordRevision?: (kind: string, id: string, offset: number) => string | undefined;
};

const timestamp = '2026-12-11T00:00:00.000Z';
const workspaceRoot = '/fixtures/secret-project-parent/trace';
function appThread(id: string, fields: Fields = {}) {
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

function prLink(number: number, fields: Fields = {}) {
  return {
    host: 'github.com', repository: 'Team/Repo', number,
    url: 'https://github.com/Team/Repo/pull/' + number,
    source: 'agent', linkedAt: timestamp, snapshot: null, stack: null, ...fields,
  };
}

function legacyPr(number: number, fields: Fields = {}) {
  return { projectId: 'project', repository: 'team/repo', number,
    url: 'https://github.com/team/repo/pull/' + number, ...fields };
}

function issueLink(fields: Fields = {}) {
  return {
    tracker: 'linear', host: 'linear.app', scope: 'ENG', key: 'ENG-123', displayKey: 'ENG-123',
    title: 'Improve discovery', projectId: 'project', url: 'https://linear.app/team/issue/ENG-123',
    source: 'manual', linkedAt: timestamp, ...fields,
  };
}

function subagentRecord(i: number, status: string, childThreadId: string | null = 'thread-' + i) {
  return {
    id: 'child-' + i, threadId: 'lead', runId: 'run', parentNodeId: 'root',
    origin: 'provider_native', createdBy: 'agent', driver: 'codex', providerInstanceId: 'codex',
    providerThreadId: null, childThreadId, nativeTaskRef: null,
    prompt: 'Review', title: 'Review ' + i + ' ' + 'x'.repeat(105), model: null,
    status, result: null, startedAt: timestamp,
    completedAt: status === 'completed' ? timestamp : null, updatedAt: timestamp,
  };
}

function executionNode(id: string, kind: string, parentNodeId: string | null) {
  return {
    id, kind, parentNodeId, rootNodeId: 'root', runId: 'run', threadId: 'lead',
    status: parentNodeId ? 'running' : 'completed', countsForRun: false,
    providerThreadId: null, providerTurnId: null, nativeItemRef: null,
    runtimeRequestId: null, checkpointScopeId: null, startedAt: timestamp,
    completedAt: parentNodeId ? null : timestamp,
  };
}

const turnItemPayload = Schema.fromJsonString(OrchestrationV2TurnItemJson);
const decodeTurnItem = Schema.decodeUnknownSync(OrchestrationV2TurnItemJson);
const encodeTurnItem = Schema.encodeSync(turnItemPayload);

function fileItem(id: string, nodeId: string | null, details: Fields = {}) {
  return decodeTurnItem({
    id, threadId: 'lead', runId: 'run', nodeId, providerThreadId: null, providerTurnId: null,
    nativeItemRef: null, parentItemId: null, ordinal: 1, status: 'completed', title: null,
    startedAt: timestamp, completedAt: timestamp, updatedAt: timestamp,
    type: 'file_change', fileName: 'src/index.ts', ...details,
  });
}

function messageReceipt(id: string, threadId = 'lead', provenance: Fields = {}) {
  return {
    id, threadId, text: 'private-message-body',
    message: { threadId, role: 'user', createdBy: 'agent', creationSource: 'mcp',
      senderThreadId: 'reviewer', createdAt: timestamp, ...provenance },
  };
}

function sourceFor(threadId: string, records: Records = {}, archived = false, oversizedThread = false,
  options: SourceOptions = {}): Evidence {
  const scope = { environmentId: 'environment', projectId: 'project', threadId, ...options.scope };
  const rows = (kind: string) => (records[kind] ?? []) as Row[];
  const thread = rows('thread').find(row => row.id === threadId);
  const recordsOf = (kind: string) => rows(kind).filter(row => !row.threadId || row.threadId === threadId);
  const json = (kind: string, row: object) => kind === 'turn-item' && 'updatedAt' in row && DateTime.isDateTime(row.updatedAt)
    ? encodeTurnItem(row as typeof OrchestrationV2TurnItemJson.Type) : JSON.stringify(row);
  const turnItems = recordsOf('turn-item');
  const change = (eventType: string, entityId: string | null) => ({ subject: 'thread', eventType, entityId });
  const changes = (options.checkoutChanges ?? options.changes ?? [
    change('thread.created', threadId),
    ...[...new Set(turnItems.map(row => row.runId))].filter((id): id is string => Boolean(id)).map(id => change('run.created', id)),
    ...turnItems.map(row => change('turn-item.updated', row.id)),
  ]).map((row, index) => ({ sequence: index + 1, ...row }));
  const watermark = changes.length;
  return {
    readWorkspace: Effect.succeed(Schema.decodeUnknownSync(FeatureEvidenceWorkspace)({
      scope, revision: 'core:2:1', watermark, projectTitle: 'Trace', threadTitle: thread?.title ?? threadId,
      workspaceRoot, cwd: thread?.worktreePath ?? workspaceRoot,
      worktreePath: thread?.worktreePath ?? null, branch: thread?.branch ?? null,
      projectArchived: false, projectDeleted: false, threadDeleted: false, threadArchived: archived,
    })),
    readLatestCompaction({ revision }) {
      const item = turnItems.find(row => row.type === 'compaction');
      const status = item?.status;
      const updatedAt = item?.updatedAt;
      if (!item) return Effect.succeed({ _tag: 'absent', revision });
      if (status === 'completed' && typeof updatedAt === 'string')
        return Effect.succeed({ _tag: 'observed', revision, status, updatedAt, providerInstanceId: null });
      return Effect.succeed({ _tag: 'unavailable', revision });
    },
    query({ kind, revision, activeOnly, turnItemFilter, messageMetadata, cursor, limit }) {
      // Only the question whether a thread is running takes any revision.
      if (kind === 'run' && activeOnly && revision === undefined) revision = 'core:2:1';
      else options.queries?.push({ kind, turnItemFilter, messageMetadata, cursor, limit });
      if (kind === 'thread') {
        const items = oversizedThread ? [{ id: threadId, characters: 150000 }]
          : thread ? [{ id: threadId, characters: [...JSON.stringify(thread)].length }] : [];
        return Effect.succeed({ items, revision, watermark, nextCursor: null, completeness: 'complete' } as unknown as Page);
      }
      if (kind === 'message') {
        assert.equal(messageMetadata, true);
        if (options.messageMetadata) return Effect.fail(new FeatureEvidenceError({ reason: options.messageMetadata }));
      }
      const items = recordsOf(kind).filter((item) =>
        (!activeOnly || ['pending', 'waiting', 'running', 'queued', 'preparing', 'starting', 'active'].includes(item.status!) ||
          (kind === 'provider-thread' && item.pendingBackgroundTasks?.length)) &&
        (turnItemFilter !== 'active-tools' || ['pending','waiting','running'].includes(item.status!)) &&
        (turnItemFilter !== 'finished-tools' || (
          ['command_execution', 'file_search', 'web_search', 'dynamic_tool'].includes(item.type!) &&
          ['completed', 'failed', 'cancelled', 'interrupted'].includes(item.status!)
        )) &&
        (turnItemFilter !== 'file-changes' || ['file_change', 'checkpoint'].includes(item.type!)));
      const offset = Number(cursor ?? 0);
      const more = offset + limit < items.length;
      assert.equal(revision, 'core:2:1');
      const page = {
        revision: kind === 'message' ? options.messageRevision?.(cursor) ?? revision
          : turnItemFilter === 'finished-tools' ? options.finishedRevision ?? revision : revision,
        watermark, completeness: more ? 'more' : 'complete',
        items: items.slice(offset, offset + limit).map(row => ({
          id: row.id, runId: row.runId ?? null, characters: [...json(kind, row)].length,
          ...(kind === 'message' && row.message && { message: row.message }),
        })),
        nextCursor: more ? String(offset + limit) : null,
      };
      return Effect.succeed(options.queryPage?.({ kind, activeOnly, turnItemFilter, cursor }, page as Page) ?? page as Page);
    },
    readChanges({ afterSequence, throughSequence, limit }) {
      if (options.changesError) return Effect.fail(new FeatureEvidenceError({ reason: options.changesError }));
      assert.equal(throughSequence, watermark);
      const prunedThroughSequence = options.prunedThroughSequence ?? 0;
      if (options.changes && afterSequence < prunedThroughSequence) return Effect.succeed({
        items: [], nextSequence: afterSequence, throughSequence, prunedThroughSequence, completeness: 'resync-required',
      } as ChangePage);
      const pending = changes.filter(row => row.sequence > afterSequence);
      const page = {
        items: pending.slice(0, limit), throughSequence, prunedThroughSequence,
        nextSequence: pending.length > limit ? pending[limit - 1]!.sequence : throughSequence,
        completeness: pending.length > limit ? 'more' : 'complete',
      };
      return Effect.succeed(options.checkoutPage?.(page as ChangePage) ?? page as ChangePage);
    },
    readRecord({ kind, id, revision, offset, limit }) {
      assert.equal(revision, 'core:2:1');
      assert.notEqual(kind, 'message', 'Squad reads metadata without hydrating message bodies');
      options.reads?.push({ kind, id, offset, limit });
      const record = recordsOf(kind).find((item) => item.id === id);
      if (!record) return Effect.fail(new FeatureEvidenceError({ reason: 'not-found' }));
      const returned = options.replaceRecord?.(kind, record) ?? record;
      const characters = [...json(kind, returned)];
      const nextOffset = offset + limit < characters.length ? offset + limit : null;
      return Effect.succeed({ json: characters.slice(offset, offset + limit).join(''),
        revision: options.recordRevision?.(kind, id, offset) ?? revision, encoding: 'orchestration-v2-json',
        characters: characters.length, nextOffset,
        completeness: nextOffset === null ? 'complete' : 'more' } as Effect.Success<ReturnType<Evidence['readRecord']>>);
    },
    readLinkedPullRequest() { assert.fail('Squad should use only saved thread links'); },
  };
}

/** A T3 host that also answers whole records, under the limits that T3 documents for `readRecords`. */
type Batch = Effect.Success<ReturnType<NonNullable<Evidence['readRecords']>>>;
function batchHost(source: Evidence, answer: (batch: Batch, request: { kind: string; ids: readonly string[] }) => Batch = batch => batch): Evidence {
  const readRecords: NonNullable<Evidence['readRecords']> = Effect.fn('readRecords')(function* ({ kind, ids, revision }: Parameters<NonNullable<Evidence['readRecords']>>[0]) {
    assert.ok(ids.length >= 1 && ids.length <= 100);
    const records: Batch['records'][number][] = [], omitted: Batch['omitted'][number][] = [];
    let room = 1_048_576;
    for (const id of new Set(ids)) {
      let json = '', offset: number | null = 0, body: Effect.Success<ReturnType<Evidence['readRecord']>> | null;
      do {
        body = yield* source.readRecord({ kind, id, revision, offset, limit: 8192 }).pipe(
          Effect.catch(error => error.reason === 'not-found' ? Effect.succeed(null) : Effect.fail(error)));
        if (body && body.revision !== revision) return yield* new FeatureEvidenceError({ reason: 'stale' });
        json += body?.json ?? '';
        offset = body?.nextOffset ?? null;
      } while (offset !== null);
      if (!body) omitted.push({ id, reason: 'not-found' });
      else if (body.characters > 1_048_576) omitted.push({ id, reason: 'too-large' });
      else if (body.characters > room) { omitted.push({ id, reason: 'budget' }); room = 0; }
      else {
        room -= body.characters;
        records.push({ id, json, characters: body.characters,
          ...(body.recordRevision !== undefined && { recordRevision: body.recordRevision }) });
      }
    }
    return answer({ revision, records, omitted }, { kind, ids });
  });
  return { ...source, readRecords };
}

/** Reads the thread with and without batches. Both must end the same. */
type ReadArgs = Parameters<typeof readThreadOnce>;
const readThread = (source: Evidence, id: string, project?: ReadArgs[2], history?: ReadArgs[3], siblingThread?: ReadArgs[4]) => Effect.gen(function* () {
  const threadId = ThreadId.make(id);
  const batched = yield* readThreadOnce(batchHost(source), threadId, project, history && { ...history },
    siblingThread && (id => siblingThread(id).pipe(Effect.map(parent => batchHost(parent))))).pipe(Effect.result);
  const single = yield* readThreadOnce(source, threadId, project, history, siblingThread).pipe(Effect.result);
  const ending = (result: typeof single) => Result.isSuccess(result) ? result.success : [result.failure._tag, 'reason' in result.failure ? result.failure.reason : undefined];
  assert.deepEqual(ending(batched), ending(single));
  return (yield* Effect.fromResult(single)) as Mutable;
});

test('attests the same checkout before and after its first file change', async () => {
  const thread = appThread('lead', { worktreePath: workspaceRoot, branch: 'main' });
  const records = {
    thread: [thread],
    node: [executionNode('root', 'root_turn', null), executionNode('search', 'tool_call', 'root')],
    'turn-item': [fileItem('search', 'search', {
      type: 'file_search', pattern: 'Reader', status: 'running', completedAt: null,
    })],
  };
  const digest = 'a'.repeat(64);
  const observe = async (state: Records, readCheckoutIdentity: Evidence['readCheckoutIdentity']) => {
    const source = sourceFor(thread.id, state);
    const summary = await Effect.runPromise(readThread({ ...source, ...(readCheckoutIdentity && { readCheckoutIdentity }) }, thread.id));
    return squadForProject('project', [summary!], false).actors[0];
  };
  const attest = (revision: string) => {
    assert.equal(revision, 'core:2:1');
    return Effect.succeed({ digest, binding: 'b'.repeat(64) });
  };

  const before = await observe(records, attest);
  const edited = {
    ...records,
    'turn-item': [...records['turn-item'], fileItem('edit', 'root', {
      status: 'running', completedAt: null,
      changes: [{ operation: 'update', path: 'src/index.ts' }],
    })],
  };
  const after = await observe(edited, attest);
  assert.equal(before!.files, undefined);
  assert.deepEqual(after!.files!.map(file => [file.kind, file.path, file.checkoutId]), [
    ['file_change', 'src/index.ts', before!.checkout!.id],
  ]);
  assert.equal(before!.checkout!.digest, digest);
  assert.deepEqual(after!.checkout, before!.checkout);

  const unavailable = await observe(records, () => Effect.fail(new FeatureEvidenceError({ reason: 'unavailable' })));
  assert.equal(unavailable!.checkout!.digest, undefined);
  assert.equal(unavailable!.files, undefined);
  await assert.rejects(observe(records, () => Effect.fail(new FeatureEvidenceError({ reason: 'stale' }))),
    { reason: 'stale' });
});

test('a running call names its file only from provider evidence in the thread’s own checkout', async () => {
  const thread = appThread('lead', { worktreePath: workspaceRoot, branch: 'main' });
  const running = { status: 'running', completedAt: null };
  const claude = { driver: 'claudeAgent', nativeId: 'native', strength: 'strong' };
  const read = (id: string, input: object, nativeItemRef: typeof claude | null = claude) =>
    fileItem(id, id, { ...running, type: 'dynamic_tool', toolName: 'Read', input, nativeItemRef });
  const items = [
    fileItem('edit', 'edit', { ...running, changes: [{ operation: 'update', path: './src/index.ts' }] }),
    fileItem('two', 'two', { ...running, changes: [{ operation: 'update', path: 'a.ts' }, { operation: 'update', path: 'b.ts' }] }),
    fileItem('outside', 'outside', { ...running, changes: [{ operation: 'update', path: '/etc/private-absolute' }] }),
    fileItem('placeholder', 'placeholder', { ...running, fileName: 'Write result', nativeItemRef: claude }),
    read('read', { file_path: workspaceRoot + '/src/read.ts', limit: 5 }),
    read('unknown', { file_path: 'src/read.ts', private: true }),
    read('foreign', { file_path: 'src/read.ts' }, null),
    fileItem('test', 'test', { ...running, type: 'command_execution', input: 'vitest run src/private.test.ts' }),
  ];
  const records = { thread: [thread], 'turn-item': items,
    node: [executionNode('root', 'root_turn', null), ...items.map(item => executionNode(item.id, 'tool_call', 'root'))] };
  const observe = async (options?: SourceOptions) => {
    const summary = await Effect.runPromise(readThread(sourceFor(thread.id, records, false, false, options), thread.id));
    const { operations, actors } = squadForProject('project', [summary], false);
    return { targets: operations.flatMap(({ kind, target }) => target ? [[kind, target.path, target.at]] : []),
      checkouts: operations.flatMap(({ target }) => target ? [target.checkoutId] : []), actors, operations };
  };
  const { targets, checkouts, actors, operations } = await observe();
  const named = [['file_change', 'src/index.ts', timestamp], ['file_change', 'a.ts', timestamp], ['file_search', 'src/read.ts', timestamp]];
  const { id } = actors[0]!.checkout!;
  assert.deepEqual(targets, named);
  assert.deepEqual(checkouts, [id, id, id]);
  assert.equal(operations.length, items.length, 'Every concurrent call stays separate');
  assert.doesNotMatch(JSON.stringify(operations), /private|Write result|vitest/);
  // Without a continuous checkout history only an absolute path still proves where its call runs.
  const unproven = await observe({ checkoutChanges: [] });
  assert.deepEqual(unproven.targets, named);
  assert.deepEqual(unproven.checkouts, [null, null, id]);
});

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
      { id: 'other', threadId: 'lead', runId: 'run', type: 'tool_call', reason: null, questions: null, prompt: ['unrelated'] },
      { id: 'approval', threadId: 'lead', runId: 'run', type: 'approval_request', requestId: '0', reason: 'Needs permission' },
    ],
  }, false, true), 'lead'));
  assert.equal(summary.actors.length, 1);
  assert.equal(summary.actors[0]!.status, null);
  assert.equal(summary.operations.length, 2);
  assert.notEqual(summary.operations[0]!.id, summary.operations[1]!.id);
  assert.ok(summary.operations.every((operation) => operation.actorId === summary.actors[0]!.id));
  assert.equal(summary.requests[0]!.owner.threadId, 'lead');
  assert.equal(summary.requests[0]!.owner.requestId, '0');
  assert.equal(summary.requests[0]!.reason, 'Needs permission');
  assert.equal((summary.requests[0]!.response as { reason?: string }).reason, 'Session ended');
  assert.match(summary.gaps.join(' '), /oversized source record/);
  assert.equal(squadForProject('project', [summary], false).coverage.actors, 'partial');
});

test('an archive before or during roster hydration withholds the project', async () => {
  for (const [archiveAt, reason] of [[1, 'invalid-scope'], [2, 'stale']] as const) {
    const source = sourceFor('lead', { thread: [appThread('lead')] });
    let reads = 0;
    const readWorkspace = source.readWorkspace.pipe(Effect.map(row => ({ ...row, projectArchived: ++reads >= archiveAt! })));
    await assert.rejects(Effect.runPromise(readThreadOnce({ ...source, readWorkspace }, ThreadId.make('lead'))), { reason });
  }
});

test('the roster withholds mismatched execution and request evidence', async () => {
  const records = {
    thread: [appThread('lead')],
    subagent: [subagentRecord(1, 'running', null)],
    node: [executionNode('root', 'root_turn', null), executionNode('call', 'tool_call', 'root')],
    'runtime-request': [{ id: 'approval', nodeId: 'root', providerTurnId: null, nativeRequestRef: null,
      kind: 'command', status: 'pending', responseCapability: { type: 'live', providerSessionId: 'session' },
      createdAt: timestamp, resolvedAt: null }],
    'turn-item': [fileItem('reason', 'root', { type: 'approval_request', requestId: 'approval',
      requestKind: 'command', reason: 'Needs permission' })],
  };
  for (const [kind, change, check] of [
    ['subagent', { threadId: 'other' }, summary => assert.equal(summary.actors.length, 1)],
    ['node', { runId: 'other' }, summary => assert.ok(!summary.operations.some(row => row.kind === 'tool_call'))],
    ['runtime-request', { id: 'other' }, summary => assert.deepEqual(summary.requests, [])],
    ['turn-item', { threadId: 'other' }, summary => assert.equal(summary.requests[0]!.reason, null)],
  ] as [string, Fields, (summary: ThreadSummary) => void][]) {
    const source = sourceFor('lead', records, false, false, {
      replaceRecord: (type, row) => type === kind ? { ...row, ...change } : row,
    });
    const summary = await Effect.runPromise(readThread(source, 'lead'));
    check(summary);
    assert.match(summary.gaps.join(' '), /source identity/);
  }
});

test('a broken delegation continuation leaves a gap and preserves live work', async () => {
  const source = sourceFor('lead', {
    thread: [appThread('lead')], node: [executionNode('root', 'root_turn', null)],
    subagent: [subagentRecord(1, 'running', null)],
  }, false, false, { queryPage: ({ kind }, page) => kind === 'subagent' ? { ...page, completeness: 'more' } : page });
  const result = await Effect.runPromise(readThread(source, 'lead'));
  assert.equal(result.actors.length, 2);
  assert.match(result.gaps.join(' '), /continuation/);
});

test('overlapping delegation pages keep one actor and one operation per source', async () => {
  const source = sourceFor('lead', {
    thread: [appThread('lead')], node: [executionNode('root', 'root_turn', null)],
    subagent: [subagentRecord(1, 'running', null), subagentRecord(2, 'running', null)],
  }, false, false, {
    queryPage: ({ kind, cursor }, page) => kind !== 'subagent' || cursor ? page :
      { ...page, nextCursor: '1', completeness: 'more' },
  });
  const result = await Effect.runPromise(readThread(source, 'lead'));
  assert.equal(result.actors.length, 3);
  assert.equal(result.operations.length, 2);
});

test('a thread read on two pages keeps both copies of its request, each with its owner and the agent that asked', async () => {
  const lead = await Effect.runPromise(readThread(sourceFor('lead'), 'lead'));
  const owner = { environmentId: 'env', projectId: 'project', threadId: 'lead', requestId: 'approval-1' };
  const asked = JSON.stringify(['thread', 'grandchild']);
  lead.requests = [{ owner, implicated: { actorId: asked, precision: 'exact' },
    kind: 'Nested approval', reason: 'Approve nested work', response: { type: 'live' } }];
  // The dashboard merges them, because only it knows every page.
  const { requests } = squadForProject('project', [lead, structuredClone(lead)], false);
  assert.deepEqual(requests.map(request => [request.owner, request.implicated?.actorId]), [[owner, asked], [owner, asked]]);
});

test('joining a delegate and child thread is independent of page order', async () => {
  const [lead, child] = await Promise.all(['lead', 'child'].map((id) =>
    Effect.runPromise(readThread(sourceFor(id), id))));
  const parentId = lead!.actors[0]!.id;
  const delegate = { ...child!.actors[0]!, parentId, name: 'Relay', link: 'linked' as const, status: 'running' as const };
  child!.actors[0] = { ...child!.actors[0]!, parentId, link: 'linked' as const };
  lead!.actors.push(delegate);
  lead!.compaction = { status: 'completed', updatedAt: timestamp, provider: 'codex' };
  child!.compaction = { status: 'interrupted', updatedAt: timestamp };
  const partial = squadForProject('project', [lead!], true);
  assert.equal(partial.actors.find(a => a.id === parentId)!.threadId, 'lead');
  assert.equal(partial.actors.find(a => a.id === delegate.id)!.threadId, undefined);
  assert.equal(partial.actors.find(a => a.id === delegate.id)!.compaction, undefined);
  const unread = { ...child!, gaps: [unreadGap] };
  assert.equal(squadForProject('project', [unread], false).actors[0]!.compaction, undefined);
  assert.equal(squadForProject('project', [child!], false, undefined, undefined, true).actors[0]!.compaction, undefined);
  for (const pages of [[lead!, child!], [child!, lead!]]) {
    const squad = squadForProject('project', pages, false);
    assert.equal(squad.actors.length, 2);
    assert.deepEqual(squad.actors.find(actor => actor.id === parentId)!.compaction, lead!.compaction);
    assert.deepEqual(squad.actors.find(actor => actor.id === delegate.id), { ...delegate, threadId: 'child', compaction: child!.compaction });
  }
});

test('persisted turn-item files reach the exact actor through the Squads operation and project projection', async () => {
  const store = workerStore();
  const childPath = '/fixtures/private-worktree/child';
  const later = '2026-12-11T01:00:00.000Z';
  const thread = [appThread('lead'), appThread('child', { worktreePath: childPath,
    lineage: { parentThreadId: 'lead', relationshipToParent: 'subagent', rootThreadId: 'lead' },
  })];
  const node = [
    executionNode('root', 'root_turn', null),
    { ...executionNode('edit', 'tool_call', 'root'), status: 'completed' },
    executionNode('delegate-edit', 'tool_call', 'child-0'),
    executionNode('missing-delegate', 'subagent', 'root'),
    executionNode('ambiguous-edit', 'tool_call', 'missing-delegate'),
    { ...executionNode('other-run', 'tool_call', 'root'), runId: 'other' },
    { ...executionNode('other-root', 'tool_call', 'root'), rootNodeId: 'unknown-root' },
    { ...executionNode('child-root', 'root_turn', null), rootNodeId: 'child-root', threadId: 'child', runId: null },
    { ...executionNode('child-edit', 'tool_call', 'child-root'), rootNodeId: 'child-root', threadId: 'child', runId: null },
  ];
  const items = [
    fileItem('first-id-is-later', 'root', { type: 'checkpoint', checkpointId: 'internal-checkpoint',
      scopeId: 'internal-scope', completedAt: later, updatedAt: later, files: [
        { path: 'src/index.ts', kind: 'modified', additions: 1, deletions: 0 },
        { path: ' src with spaces.ts ', kind: 'modified', additions: 2, deletions: 0 },
      ] }),
    fileItem('second-id-is-earlier', 'edit', { updatedAt: later, additions: 32, deletions: 12, diffStr: 'private edit body', changes: [
      { operation: 'update', path: workspaceRoot + '/src/./index.ts' },
      { operation: 'update', path: './src/index.ts' },
      { operation: 'update', path: 'src/renamed.ts', oldPath: 'src/old.ts' },
      { operation: 'delete', path: 'src/deleted.ts' },
      { operation: 'unknown command payload', path: 'docs/example.md' },
      { operation: 'update', path: '../private-traversal' },
      { operation: 'update', path: '/etc/private-absolute' },
      { operation: 'update', path: workspaceRoot + '-other/private-sibling' },
      { operation: 'update', path: 'file:///private-url' },
      { operation: 'update', path: './file:///private-url' },
      { operation: 'update', path: 'C:' + String.fromCharCode(92) + 'private-drive' },
      { operation: 'update', path: 'src/private' + String.fromCharCode(92) + 'escape' },
      { operation: 'update', path: 'src/private' + String.fromCharCode(1) + 'path' },
    ] }),
    fileItem('running', 'edit', { fileName: 'pending.ts', status: 'running', completedAt: null, updatedAt: later }),
    fileItem('failed', 'edit', { fileName: 'failed.ts', status: 'failed' }),
    fileItem('repeat-path', 'edit', { completedAt: later, updatedAt: later, additions: 18, deletions: 0 }),
    fileItem('native-delegate', 'delegate-edit', { fileName: 'delegate.ts' }),
    fileItem('unknown-delegate', 'ambiguous-edit', { fileName: 'never-lead.ts' }),
    fileItem('no-node', null, { fileName: 'never-lead.ts' }),
    fileItem('mismatched-run', 'other-run', { fileName: 'never-lead.ts' }),
    fileItem('mismatched-root', 'other-root', { fileName: 'never-lead.ts' }),
    fileItem('child-edit-record', 'child-edit', { threadId: 'child', runId: null, fileName: childPath + '/src/child.ts' }),
    fileItem('placeholder', 'edit', { fileName: 'Write result',
      nativeItemRef: { driver: 'claudeAgent', nativeId: 'internal-native-id', strength: 'strong' } }),
    fileItem('command', 'edit', { type: 'command_execution', input: 'private command', output: 'x'.repeat(150000) }),
  ];
  await store.run(['lead', 'child'], undefined, {
    records: { thread, node, subagent: [subagentRecord(0, 'completed', 'child')], 'turn-item': items },
    onReady: async () => {
      const { threads } = await readSquadPage(store);
      assert.ok(threads.every(summary => summary.requests.length === 0));
      for (const pages of [threads, [...threads].reverse()]) {
        const { actors, coverage } = squadForProject('project', pages, false);
        const lead = actors.find(actor => actor.id === '["thread","lead"]');
        const child = actors.find(actor => actor.id === '["thread","child"]');
        const completedEdits = lead!.files!.filter(file => file.kind === 'file_change' && file.status === 'completed');
        const original = completedEdits.find(file => file.path === 'src/index.ts' && file.at === timestamp);
        assert.deepEqual(original, {
          id: original!.id, kind: 'file_change', path: 'src/index.ts', status: 'completed',
          at: timestamp, checkoutId: lead!.checkout!.id, action: 'update',
        });
        assert.match(original.id, /^[0-9a-f]{64}$/);
        assert.equal(completedEdits.find(file => file.path === 'src/renamed.ts')!.previousPath, 'src/old.ts');
        const repeat = completedEdits.find(file => file.path === 'src/index.ts' && file.at === later);
        assert.deepEqual([repeat!.additions, repeat!.deletions], [18, 0]);
        assert.equal(lead!.files!.find(file => file.kind === 'checkpoint' && file.path === 'src/index.ts')!.additions, 1);
        assert.deepEqual(completedEdits.filter(file => file.id === original.id).map(file => [file.path, file.action]), [
          ['docs/example.md', undefined], ['src/deleted.ts', 'delete'], ['src/index.ts', 'update'], ['src/renamed.ts', 'rename'],
        ]);
        assert.equal(completedEdits.filter(file => file.path === 'src/index.ts').length, 2);
        assert.equal(lead!.files!.find(file => file.path === 'pending.ts')!.at, later);
        assert.equal(lead!.files!.find(file => file.path === 'failed.ts')!.status, 'failed');
        assert.deepEqual(lead!.files!.filter(file => file.kind === 'checkpoint').map(file => [file.path, file.action, file.at]), [
          [' src with spaces.ts ', 'modified', later], ['src/index.ts', 'modified', later],
        ]);
        assert.deepEqual(lead!.files!.map(file => file.at), lead!.files!.map(file => file.at).sort());
        assert.equal(child!.parentId, lead!.id);
        assert.deepEqual(child!.files!.map(file => [file.path, file.checkoutId]).sort(), [
          ['delegate.ts', null], ['src/child.ts', child!.checkout!.id],
        ]);
        assert.match(coverage.reasons.join(' '), /no known actor/);
        assert.match(coverage.reasons.join(' '), /no safe workspace-relative path/);
        assert.doesNotMatch(JSON.stringify(actors), /private|never-lead|internal-|Write result|"revision"/);
        assert.equal(squadForProject('project', [...pages, ...pages], false).actors
          .find(actor => actor.id === child!.id)!.files!.length, 2);
      }
    },
  });
});

test('pending request details are read without the body of an unrelated tool', async () => {
  const records = {
    node: [executionNode('root', 'root_turn', null)],
    'runtime-request': [{ id: 'approval', nodeId: 'root', providerTurnId: null, nativeRequestRef: null,
      kind: 'command', status: 'pending', responseCapability: { type: 'live', providerSessionId: 'session' },
      createdAt: timestamp, resolvedAt: null }],
    'turn-item': [
      fileItem('command', 'root', { type: 'command_execution', input: 'private command', output: 'x'.repeat(120000),
        status: 'running', completedAt: null }),
      fileItem('request', 'root', { type: 'approval_request', requestId: 'approval', requestKind: 'command',
        reason: 'Needs permission', prompt: 'y'.repeat(5000) }),
      fileItem('edit', 'root'),
    ],
  };
  const reads: Read[] = [];
  const queries: Asked[] = [];
  const summary = await Effect.runPromise(readThreadOnce(sourceFor('lead', records, false, false, { reads, queries }), ThreadId.make('lead')));
  assert.equal(summary.requests[0]!.reason, 'Needs permission');
  assert.deepEqual(summary.actors[0]!.files?.map(item => item.path), ['src/index.ts']);
  assert.equal(queries.filter(query => query.kind === 'turn-item' && query.turnItemFilter === 'file-changes').length, 1);
  assert.equal(queries.filter(query => query.kind === 'turn-item' && query.turnItemFilter === undefined).length, 1);
  assert.deepEqual(reads.filter(read => read.id === 'command').map(({ offset, limit }) => [offset, limit]), [[0, 2048]]);
});

type Query = { prefix?: string; cursor?: { afterKey: string }; limit?: number };
type Stored = Mutable & Fields;
function listRecords(store: { records: Map<string, Stored>; commits: unknown[] }, { prefix = '', cursor, limit = 32 }: Query) {
  const rows = [...store.records].filter(([key]) => key.startsWith(prefix) && key > (cursor?.afterKey ?? ''))
    .sort(([a], [b]) => a < b ? -1 : 1);
  const records = rows.slice(0, limit).map(([key, value]) => ({ key, schemaVersion: 1, value }));
  const revision = store.commits.length;
  return { revision, complete: rows.length <= limit, records,
    ...(rows.length > limit && { nextCursor: { pluginId: 'tracedecay/workspace', collectionId: 'execution',
      environmentId: 'environment', projectId: 'project', prefix, afterKey: records.at(-1)!.key, revision } }) };
}

// Time moves only when a test moves it, so a slow machine cannot make a retry due.
function manualClock({ restsMoveTime = true } = {}) {
  let ms = 0, driven = 0;
  const sleepers = new Set<{ at: number; wake: () => void }>();
  const millis = () => ms, nanos = () => BigInt(Math.round(ms * 1e6));
  return {
    now: millis,
    /** Move time without waking anything. The next pass sees it. */
    advance(by: number) { ms += by; },
    /** Move time from one wait to the next until the caller itself is woken. */
    async run(signal: AbortSignal) {
      driven++;
      signal.addEventListener('abort', () => driven--);
      while (!signal.aborted) {
        await new Promise(setImmediate);
        if (signal.aborted || !sleepers.size) continue;
        const next = [...sleepers].reduce((a, b) => a.at <= b.at ? a : b);
        ms = Math.max(ms, next.at);
        next.wake();
      }
    },
    service: {
      currentTimeMillisUnsafe: millis, currentTimeMillis: Effect.sync(millis),
      currentTimeNanosUnsafe: nanos, currentTimeNanos: Effect.sync(nanos),
      monotonicTimeNanosUnsafe: nanos, monotonicTimeNanos: Effect.sync(nanos),
      sleep: (duration: Duration.Duration) => Effect.callback<void>(resume => {
        const sleeper = { at: ms + Duration.toMillis(duration), wake() { sleepers.delete(sleeper); resume(Effect.void); } };
        sleepers.add(sleeper);
        // Nothing else happens while the worker itself rests.
        setTimeout(() => {
          if (driven || !sleepers.has(sleeper)) return;
          if (restsMoveTime) ms = Math.max(ms, sleeper.at);
          sleeper.wake();
        }, 5);
        return Effect.sync(() => sleepers.delete(sleeper));
      }),
    },
  };
}

type Live = { unavailable?: boolean; deleted?: boolean; archived?: boolean };
type Window = { cursor?: string | undefined; completeness: string; items: object[]; watermark?: number };
type RunOptions = {
  archived?: string[]; live?: (id: string) => Live; failures?: { readChanges?: (ErrorReason | undefined)[] };
  wakes?: (ErrorReason | null | undefined | false)[]; projectId?: string; unread?: boolean; records?: Records; source?: SourceOptions;
  threadSource?: (id: string, archived: boolean) => Evidence; onWindow?: (cursor: string | undefined) => Promise<unknown>;
  window?: (cursor: string | undefined) => Window; changes?: object[]; onReady?: () => Promise<unknown>;
  awaitWake?: () => boolean; clock?: ReturnType<typeof manualClock> | undefined; idle?: () => Promise<never>;
};
function workerStore() {
  const records = new Map<string, Stored>();
  const commits: (typeof FeatureProjectStorageCommit.Type)[] = [];
  const cursors: (string | undefined)[] = [];
  const stop = new Error('worker idle');
  const interrupted = new Error('publication interrupted');
  const run = async (ids: string[], failAt?: number, options: RunOptions = {}) => {
    const archived = new Set(options.archived ?? []);
    const live: (id: string) => Live = options.live ?? (() => ({}));
    const failures = options.failures ?? {};
    const wakes = options.wakes ?? [];
    // A reader that stays, unless the test says otherwise.
    const project = { environmentId: 'environment', projectId: options.projectId ?? 'project' };
    const task = (options.unread ? Effect.void : askRoster(projectKey(project), Infinity)).pipe(Effect.andThen(synchronize),
      Effect.provideService(FeatureProjectWorker, {
        project,
        generation: 'generation', cache: { revision: 'workspace-' + worker.version },
        worktrees: ({ afterThreadId, limit }: { afterThreadId?: string; limit: number }) => {
          if (ids.some(id => live(id).unavailable)) return Effect.fail(new FeatureProjectWorkerError({ reason: 'unavailable' }));
          const rows = ids.filter(id => !live(id).deleted && (afterThreadId === undefined || id > afterThreadId)).sort();
          const items = rows.slice(0, limit).map((threadId) => ({ threadId,
            archived: live(threadId).archived ?? archived.has(threadId) }));
          return Effect.succeed({ items, complete: rows.length <= limit!, nextThreadId: items.at(-1)?.threadId });
        },
      } as unknown as FeatureProjectWorker['Service']),
      Effect.provideService(FeatureProjectStorage, {
        // Land, maps and review cleanup use separate collections.
        scan: () => Effect.fail(new FeatureProjectStorageError({ reason: 'undeclared' })),
        read: (local: string, key: string) => local !== 'execution' ? Effect.fail(new FeatureProjectStorageError({ reason: 'invalid-record' })) : Effect.sync(() => ({
          revision: commits.length, record: records.has(key) ? { value: records.get(key) } : null,
        })),
        list: (local: string, query: Query) => local !== 'execution' ? Effect.fail(new FeatureProjectStorageError({ reason: 'invalid-record' }))
          : Effect.sync(() => listRecords({ records, commits }, query)),
      } as unknown as FeatureProjectStorage['Service']),
      Effect.provideService(FeatureProjectStorageWriter, {
        commit: (_: string, input: unknown) => Effect.suspend(() => {
          if (commits.length === failAt) return Effect.fail(interrupted);
          const commit = Schema.decodeUnknownSync(FeatureProjectStorageCommit)(input);
          assert.equal(commit.expectedRevision, commits.length);
          for (const change of commit.changes) {
            if (change.type === 'clear') records.clear();
            else if (change.type === 'delete') records.delete(change.key);
            else records.set(change.key, change.value as unknown as Stored);
          }
          commits.push(commit);
          return Effect.succeed({ revision: commits.length });
        }),
      } as unknown as FeatureProjectStorageWriter['Service']),
      Effect.provideService(FeatureProjectEvidence, {
        thread: (id: string) => Effect.succeed(options.threadSource
          ? options.threadSource(id, archived.has(id))
          : sourceFor(id, options.records ?? {}, archived.has(id), false, options.source)),
        readChanges: Effect.fn('readChanges')(function* ({ cursor }) {
          if (options.onWindow) yield* Effect.promise(() => options.onWindow!(cursor));
          cursors.push(cursor);
          if (cursor === 'broken') yield* new FeatureEvidenceError({ reason: 'invalid-input' });
          const failure = failures.readChanges?.shift();
          if (failure) yield* new FeatureEvidenceError({ reason: failure });
          if (options.window) return { watermark: 1, ...options.window(cursor) };
          return {
            watermark: 1,
            cursor: 'checkpoint-1', completeness: cursor ? 'complete' : 'resync-required',
            items: options.changes ?? [],
          };
        }),
        awaitChange: () => Effect.gen(function* () {
          // A retry that falls due does not cut the test's own reads short.
          if (options.onReady) yield* Effect.uninterruptible(Effect.promise(options.onReady));
          if (options.awaitWake?.()) return yield* Effect.promise(signal => options.clock ? options.clock.run(signal) : options.idle!());
          const next = wakes.shift();
          if (next === undefined) return yield* Effect.fail(stop);
          if (next) return yield* new FeatureEvidenceError({ reason: next });
        }),
      } as unknown as FeatureProjectEvidence['Service']),
    );
    const observed = await Effect.runPromise(Effect.flip(options.clock
      ? Effect.provideService(task, Clock.Clock, options.clock.service) : task) as Effect.Effect<unknown>);
    assert.equal(observed, failAt === undefined ? stop : interrupted);
  };
  return { records, commits, cursors, run };
}

/** Counts whole reads of a thread. Each asks for the thread itself once, unlike the question whether it is running. */
const countingReads = (reads: string[], projectId = 'project') => (id: string): Evidence => {
  const source = sourceFor(id, {}, false, false, { scope: { projectId } });
  return { ...source, query: query => { if (query.kind === 'thread') reads.push(id); return source.query(query); } };
};
type Store = ReturnType<typeof workerStore>;
type Checkpoint = {
  type: string; cache: string; rowFormat: number; cursor: string | null; watermark: number; rebuiltAt?: number;
  scan: { after: string | null; cursor: string };
};
const checkpointOf = (store: Store) => store.records.get('checkpoint') as (Stored & Checkpoint) | undefined;
const threadKeys = (store: Store) => [...store.records.keys()].filter((key) => key.startsWith('thread/')).sort();

test('small refreshes publish a single checkpoint and an idle restart is a no-op', async () => {
  const store = workerStore();
  await store.run(['one', 'two']);
  assert.equal(store.commits.length, 1);
  assert.equal(store.records.size, 3);
  await store.run(['one', 'two']);
  assert.equal(store.commits.length, 1);
  assert.deepEqual(store.cursors, [undefined, 'checkpoint-1']);
  store.records.set('checkpoint', { ...store.records.get('checkpoint')!, cursor: 'broken' });
  await store.run(['two']);
  assert.deepEqual(store.cursors.slice(-2), ['broken', undefined]);
  assert.equal(store.records.has('thread/one'), false);
});

test('an empty project window advances only the checkpoint and resumes from its final cursor', async () => {
  const store = workerStore();
  await store.run(['one']);
  const original = store.records.get('thread/one');
  const window = (cursor: string | undefined) => cursor === 'checkpoint-1'
    ? { cursor: 'intermediate', completeness: 'more', items: [] }
    : { cursor: 'checkpoint-2', completeness: 'complete', items: [] };
  await store.run(['one'], undefined, { window });
  assert.deepEqual(store.commits[1]?.changes.map(change => 'key' in change ? change.key : undefined), ['checkpoint']);
  assert.equal(store.records.get('thread/one'), original);
  await store.run(['one'], undefined, { window });
  assert.deepEqual(store.cursors, [undefined, 'checkpoint-1', 'intermediate', 'checkpoint-2']);
  assert.equal(store.commits.length, 2);
});

test('a repeated continuation discards the partial window and resynchronizes membership', async () => {
  const store = workerStore();
  await store.run(['one']);
  let pages = 0;
  const window = (cursor: string | undefined) => {
    assert.ok(++pages <= 3, 'The worker must not loop on a repeated cursor');
    return cursor === undefined ? { cursor: 'new', completeness: 'resync-required', items: [] } :
      { cursor: 'stuck', completeness: 'more', items: [{ threadId: 'wrong', membership: 'present' }] };
  };
  await store.run(['two'], undefined, { window });
  assert.deepEqual(store.cursors, [undefined, 'checkpoint-1', 'stuck', undefined]);
  assert.deepEqual(threadKeys(store), ['thread/two']);
  assert.equal(checkpointOf(store)!.cursor, 'new');
});

test('an interrupted scan withholds the cursor and continues after the last saved thread', async () => {
  const store = workerStore();
  const ids = Array.from({ length: 130 }, (_, i) => 'thread-' + i).sort();
  const reads: string[] = [];
  const threadSource = countingReads(reads);
  await store.run(ids, 1, { threadSource });
  assert.equal(checkpointOf(store)!.cursor, null);
  const done = threadKeys(store).map(key => key.slice('thread/'.length));
  assert.equal(checkpointOf(store)!.scan.after, done.at(-1));
  assert.deepEqual(done, ids.slice(0, done.length));
  assert.ok(done.length > 50);
  reads.length = 0;
  // One saved thread changed after the scan began, and one left the project.
  const [changed, gone] = done;
  const change = (threadId: string, membership: string) => ({ sequence: 2, subject: 'thread', eventType: 'thread.updated', threadId, membership });
  const window = (cursor: string | undefined) => ({ cursor: cursor ? 'checkpoint-2' : 'checkpoint-1',
    completeness: cursor ? 'complete' : 'resync-required',
    items: cursor === 'checkpoint-1' ? [change(changed!, 'present'), change(gone!, 'removed')] : [] });
  await store.run(ids.filter(id => id !== gone), undefined, { threadSource, window });
  assert.deepEqual(reads, [...ids.slice(done.length), changed], 'no other saved thread is read again');
  assert.equal(checkpointOf(store)!.cursor, 'checkpoint-2');
  assert.equal(checkpointOf(store)!.scan, undefined);
  assert.deepEqual(threadKeys(store), ids.filter(id => id !== gone).map(id => 'thread/' + id).sort());
});

test('nobody reads the roster, so 100 changes read no thread, and the next reader gets current rows', { timeout: 30_000 }, async () => {
  const ids = ['one', 'two', 'three'].sort();
  const store = workerStore(), reads: string[] = [];
  await store.run(ids);
  const saved = JSON.stringify([...store.records]);
  store.cursors.length = 0;
  const window = (cursor: string | undefined) => ({ cursor: 'checkpoint-2', completeness: 'complete', items: cursor === 'checkpoint-1' ? [changed('two')] : [] });
  const scope = projectKey({ environmentId: 'environment', projectId: 'project' });
  demandFor(scope).until = -Infinity;
  const states: SquadPage['state'][] = [];
  const done = store.run(ids, undefined, { unread: true, threadSource: countingReads(reads), window, wakes: Array(100).fill(false),
    onReady: async () => { states.push((await readSquadPage(store)).state); } });
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual(reads, []);
  assert.deepEqual(store.cursors, [], 'nor does it ask for changes');
  assert.equal(JSON.stringify([...store.records]), saved);
  // The fake host answers at once, so the worker can be done before the first answer. It is never called current before that.
  const first = await readSquadPage(store);
  assert.equal(first.state, reads.length ? 'ready' : 'updating');
  assert.deepEqual(first.threads.map(thread => thread.threadId), ids);
  const asked = Effect.runPromise(awaitRoster(scope, ['two'], 10_000));
  assert.equal(await asked, true);
  assert.deepEqual(reads, ['two'], 'only what changed');
  Effect.runSync(askRoster(scope, Infinity));
  // Each further change pauses for the refresh interval, so end the run instead of waiting for all of them.
  demandFor(scope).until = -Infinity;
  assert.equal(states[0], 'ready');
  void done.catch(() => {});
});

test('rows saved by version 42 stay, and only what changed since is read again', { timeout: 30_000 }, async () => {
  const ids = Array.from({ length: 70 }, (_, i) => 'thread-' + String(i).padStart(3, '0'));
  const store = workerStore();
  await store.run(ids);
  // Version 42 saved these fields and no scan position.
  const { type, cache, rowFormat: format, cursor, watermark, rebuiltAt } = checkpointOf(store)!;
  const v42 = { type, cache, rowFormat: format, cursor, watermark };
  assert.deepEqual(checkpointOf(store), { ...v42, rebuiltAt }, 'a finished checkpoint adds only when it was rebuilt');
  store.records.set('checkpoint', v42 as unknown as Stored);
  const reads: string[] = [], window = (at: string | undefined) => ({ cursor: 'checkpoint-2', completeness: 'complete', items: at === 'checkpoint-1' ? [changed(ids[3]!)] : [] });
  await store.run(ids, undefined, { threadSource: countingReads(reads), window });
  assert.deepEqual(reads, [ids[3]]);
  // It stopped in its first scan. The rows stay readable, and the scan starts over because nothing says how far it got.
  reads.length = 0;
  store.records.set('checkpoint', { ...v42, cursor: null } as unknown as Stored);
  let first;
  await store.run(ids, undefined, { threadSource: countingReads(reads), onWindow: async () => { first ??= await readSquadPage(store); } });
  assert.notEqual(first!.state, 'ready');
  assert.ok(first!.threads.length > 0);
  assert.deepEqual(reads, ids);
});

test('a reader who leaves during a scan stops it, and the next one continues it', { timeout: 30_000 }, async () => {
  const ids = Array.from({ length: 130 }, (_, i) => 'thread-' + String(i).padStart(3, '0'));
  const scope = projectKey({ environmentId: 'environment', projectId: 'leaves' });
  const store = workerStore(), reads: string[] = [];
  let paused;
  const threadSource = (id: string): Evidence => {
    // The last reader leaves while the 40th thread is read, and the next one comes back a little later.
    if (reads.length === 40 && demandFor(scope).until === Infinity) {
      demandFor(scope).until = -Infinity;
      setTimeout(() => {
        paused = { reads: reads.length, cursor: checkpointOf(store)!.cursor, rows: threadKeys(store).length };
        Effect.runSync(askRoster(scope, Infinity));
      }, 200);
    }
    return countingReads(reads, 'leaves')(id);
  };
  await store.run(ids, undefined, { projectId: 'leaves', threadSource });
  assert.deepEqual(paused, { reads: 41, cursor: null, rows: 41 }, 'nothing is read while nobody asks');
  assert.deepEqual(reads, ids, 'every thread once');
  assert.equal(checkpointOf(store)!.cursor, 'checkpoint-1');
  const whole = workerStore();
  await whole.run(ids, undefined, { projectId: 'leaves', threadSource: countingReads([], 'leaves') });
  assert.deepEqual([...store.records].filter(([key]) => key !== 'checkpoint').sort(), [...whole.records].filter(([key]) => key !== 'checkpoint').sort());
});

test('two readers wait for their own threads, which come before the rest of a scan', { timeout: 30_000 }, async () => {
  const ids = Array.from({ length: 130 }, (_, i) => 'thread-' + String(i).padStart(3, '0'));
  const scope = projectKey({ environmentId: 'environment', projectId: 'two-readers' });
  const store = workerStore(), reads: string[] = [], answers: [string, boolean, boolean, number][] = [];
  const ask = (id: string) => Effect.runPromise(awaitRoster(scope, [id], 10_000)).then(current => answers.push([id, current, store.records.has('thread/' + id), reads.length]));
  const asked = [ask('thread-120'), ask('thread-100')];
  await store.run(ids, undefined, { projectId: 'two-readers', threadSource: countingReads(reads, 'two-readers') });
  await Promise.all(asked);
  assert.deepEqual(reads.slice(0, 2).sort(), ['thread-100', 'thread-120']);
  assert.deepEqual([...reads].sort(), ids, 'and each is still read once');
  assert.deepEqual(answers.map(row => row.slice(0, 3)).sort(), [['thread-100', true, true], ['thread-120', true, true]]);
  assert.ok(answers.every(row => row[3] < 10), 'saved before the scan goes on');
});

test('a reader who waits for an unreadable thread does not keep the worker busy', { timeout: 30_000 }, async () => {
  const scope = projectKey({ environmentId: 'environment', projectId: 'unreadable' });
  const store = workerStore(), reads: string[] = [];
  const threadSource = (id: string): Evidence => ({ ...sourceFor(id, {}, false, false, { scope: { projectId: 'unreadable' } }),
    readWorkspace: Effect.suspend(() => { reads.push(id); return Effect.fail(new FeatureEvidenceError({ reason: 'internal' })); }) });
  let answer: boolean | null | undefined;
  await store.run(['one'], undefined, { projectId: 'unreadable', threadSource, onReady: async () => {
    if (answer !== undefined) return;
    answer = null;
    void Effect.runPromise(awaitRoster(scope, ['one'], 1000)).then(current => { answer = current; });
    await new Promise(resolve => setTimeout(resolve, 0));
  }, awaitWake: () => answer === null, clock: undefined, idle: () => new Promise(resolve => setTimeout(resolve, 1200)) });
  assert.equal(answer, false);
  // Retries at 100, 200, 400 and 800 ms, and one pass for the request itself.
  assert.ok(reads.length <= 7 && store.cursors.length <= 9, `${reads.length} reads, ${store.cursors.length} passes`);
});

test('running threads are read before the others', async () => {
  const ids = ['a', 'b', 'c', 'd'], store = workerStore(), reads: string[] = [];
  const threadSource = (id: string): Evidence => {
    const source = countingReads(reads)(id);
    return id !== 'c' ? source : { ...source, query: (query: Parameters<Evidence['query']>[0]) => query.kind === 'run' && query.activeOnly && query.revision === undefined
      ? Effect.succeed({ items: [{ id: 'run', runId: 'run', characters: 2 }], revision: 'core:2:1', watermark: 1, nextCursor: null, completeness: 'complete' } as unknown as Page) : source.query(query) };
  };
  await store.run(ids, undefined, { threadSource });
  assert.deepEqual(reads, ['c', 'a', 'b', 'd']);
  assert.deepEqual(store.commits[0]!.changes.filter(row => row.type === 'put').map(row => row.key), ['checkpoint', 'thread/c'], 'and shown at once');

  // After a long absence, the search for running threads begins with new ones and those that changed last.
  const asked: string[] = [], back = workerStore();
  await back.run(ids);
  for (const [id, sequence] of [['a', 5], ['b', 9], ['c', 1]]) back.records.set('thread/' + id, { ...back.records.get('thread/' + id)!, revision: 'core:2:' + sequence });
  back.records.delete('thread/d');
  await back.run(ids, undefined, { window: () => ({ cursor: 'later', completeness: 'resync-required', items: [] }),
    threadSource: id => { const source = sourceFor(id); return { ...source, query: query => { if (query.kind === 'run' && query.revision === undefined) asked.push(id); return source.query(query); } }; } });
  assert.deepEqual(asked, ['d', 'b', 'a', 'c']);
});

test('a scan starts over when T3 deleted the changes it still owed', async () => {
  for (const lost of ['resync-required', 'stale']) {
    const store = workerStore();
    const ids = Array.from({ length: 130 }, (_, i) => 'thread-' + i).sort();
    await store.run(ids, 1);
    const reads: string[] = [];
    // The worker asks for the present first, and then whether the unfinished scan can go on.
    const window = (cursor: string | undefined) => ({ cursor: 'checkpoint-9', completeness: cursor === 'checkpoint-9' ? 'complete' : 'resync-required', items: [] });
    await store.run(ids, undefined, { window, threadSource: countingReads(reads),
      ...(lost === 'stale' && { failures: { readChanges: [undefined, 'stale'] } }) });
    assert.deepEqual(reads, ids);
    assert.equal(checkpointOf(store)!.cursor, 'checkpoint-9');
    assert.equal(store.records.size, ids.length + 1);
  }
});

test('an interrupted catch-up of many threads keeps the cursor it began at', async () => {
  const store = workerStore();
  const ids = Array.from({ length: 130 }, (_, i) => 'thread-' + i).sort();
  await store.run(ids);
  const before = store.commits.length;
  const window = (cursor: string | undefined) => ({ cursor: 'checkpoint-2',
    completeness: cursor ? 'complete' : 'resync-required',
    items: cursor === 'checkpoint-1' ? ids.map(threadId => ({ sequence: 2, subject: 'thread', eventType: 'thread.updated', threadId, membership: 'present' })) : [] });
  await store.run(ids, before + 1, { window });
  assert.equal(checkpointOf(store)!.cursor, null);
  assert.deepEqual([checkpointOf(store)!.scan.cursor, checkpointOf(store)!.scan.after], ['checkpoint-1', null]);
  store.cursors.length = 0;
  await store.run(ids, undefined, { window });
  assert.deepEqual(store.cursors, ['checkpoint-1'], 'no new scan');
  assert.equal(checkpointOf(store)!.cursor, 'checkpoint-2');
});

test('a stale awaitChange cursor is caught up from the start instead of failing the worker', async () => {
  const store = workerStore();
  await store.run(['one'], undefined, { wakes: ['stale', 'stale'] });
  assert.deepEqual(store.cursors, [undefined, undefined, undefined]);
  assert.equal(checkpointOf(store)!.cursor, 'checkpoint-1');
});

test('a transient read failure is retried with backoff and never publishes partial evidence', async () => {
  const store = workerStore();
  await store.run(['one'], undefined, { failures: { readChanges: ['unavailable', 'internal'] } });
  assert.equal(store.commits.length, 1);
  assert.deepEqual(threadKeys(store), ['thread/one']);
});

test('one unreadable thread leaves its siblings current and is read again after a restart', async () => {
  const store = workerStore();
  const ids = ['one', 'pi', 'two'];
  const records = { thread: [appThread('pi')], 'turn-item': [
    { id: 'compact', type: 'compaction', threadId: 'pi', runId: 'run', status: 'completed', updatedAt: timestamp },
  ] };
  const expectedCompaction = { status: 'completed', updatedAt: timestamp };
  await store.run(ids, undefined, { records, onReady: async () => {
    const compacted = (await readSquadPage(store)).threads.filter(row => row.compaction);
    assert.deepEqual(compacted.map(row => row.threadId), ['pi']);
    assert.deepEqual(compacted[0]!.compaction, expectedCompaction);
  } });
  const change = (threadId: string) => ({ sequence: 1, subject: 'thread', eventType: 'message.updated', threadId, membership: 'present' });
  let reason: ErrorReason | undefined = 'internal';
  const reads: string[] = [];
  const threadSource = (id: string, archived: boolean): Evidence => {
    reads.push(id);
    const source = sourceFor(id, records, archived, false, undefined);
    return id === 'pi' && reason ? { ...source, readWorkspace: Effect.fail(new FeatureEvidenceError({ reason })) } : source;
  };
  const window = (cursor: string | undefined) => ({ cursor: 'checkpoint-2', completeness: 'complete',
    items: cursor === 'checkpoint-1' ? ids.map(change) : [] });
  let publications;
  await store.run(ids, undefined, { threadSource, window, onReady: async () => {
    publications ??= store.commits.length;
    const page = await readSquadPage(store);
    assert.equal(page.state, 'ready');
    assert.deepEqual(page.threads.map(row => row.threadId), ids);
    const [one, pi, two] = page.threads;
    assert.doesNotMatch(two!.gaps.join(' '), /could not be read/);
    assert.equal(pi!.actors.length, 1, 'the last known evidence stays visible');
    assert.match(pi!.gaps.join(' '), /could not be read/);
    assert.equal(pi!.compaction, undefined);
    assert.doesNotMatch(one!.gaps.join(' '), /could not be read/);
    const { coverage } = squadForProject('project', page.threads, false);
    assert.equal(coverage.actors, 'partial');
    assert.match(coverage.reasons.join(' '), /could not be read/);
    // Outlast two retries. A repeated failure must not publish anything.
    if (reads.filter(id => id === 'pi').length < 3) await new Promise(done => setTimeout(done, 2_000));
  } });
  assert.deepEqual(reads, ['one', 'pi', 'two', 'pi', 'pi'], 'only the failed thread is retried');
  assert.equal(store.commits.length, publications);
  assert.deepEqual(checkpointOf(store)!.unread, ['pi']);
  assert.equal(checkpointOf(store)!.cursor, 'checkpoint-2');

  // A restart still owes the read although its change is behind the cursor.
  reads.length = 0;
  await store.run(ids, undefined, { threadSource, window });
  assert.deepEqual(reads, ['pi']);
  assert.deepEqual(checkpointOf(store)!.unread, ['pi']);
  reason = undefined;
  reads.length = 0;
  await store.run(ids, undefined, { threadSource, window, onReady: async () => {
    const { threads } = await readSquadPage(store);
    assert.doesNotMatch(JSON.stringify(threads), /could not be read/);
    assert.deepEqual(threads.find(row => row.threadId === 'pi')!.compaction, expectedCompaction);
  } });
  assert.deepEqual(reads, ['pi']);
  assert.equal(checkpointOf(store)!.unread, undefined);
});

test('an unreadable new thread is named as incomplete, and a removed one is forgotten', async () => {
  const store = workerStore();
  const threadSource = (id: string, archived: boolean): Evidence => {
    const source = sourceFor(id, {}, archived, false, undefined);
    return id === 'pi' && !archived ? { ...source, readWorkspace: Effect.fail(new Error('undecodable') as FeatureEvidenceError) } : source;
  };
  await store.run(['one', 'pi'], undefined, { threadSource, onReady: async () => {
    const { threads } = await readSquadPage(store);
    assert.deepEqual(threads.map(row => [row.threadId, row.actors.length]), [['one', 1], ['pi', 0]]);
    assert.equal(squadForProject('project', threads, false).coverage.actors, 'partial');
  } });
  await store.run(['one', 'pi'], undefined, { threadSource, archived: ['pi'] });
  assert.deepEqual(threadKeys(store), ['thread/one']);
  assert.equal(checkpointOf(store)!.unread, undefined);
});

test('failures across many threads stop publication instead of hiding a failed source', async () => {
  const store = workerStore();
  const ids = Array.from({ length: 65 }, (_, i) => 'thread-' + i);
  let failing = true;
  let passes = 0;
  await store.run(ids, undefined, {
    onWindow: async () => { if (++passes === 2) failing = false; },
    threadSource: (id, archived) => {
      const source = sourceFor(id, {}, archived, false, undefined);
      return failing ? { ...source, readWorkspace: Effect.fail(new FeatureEvidenceError({ reason: 'unavailable' })) } : source;
    },
  });
  assert.equal(checkpointOf(store)!.cursor, 'checkpoint-1');
  assert.equal(checkpointOf(store)!.unread, undefined);
  assert.doesNotMatch(JSON.stringify([...store.records.values()]), /could not be read/);
});

test('an archived thread is removed on catch-up and on rebuild, and restored when unarchived', async () => {
  const store = workerStore();
  await store.run(['one', 'two']);
  assert.deepEqual(threadKeys(store), ['thread/one', 'thread/two']);
  const change = { sequence: 1, subject: 'thread', eventType: 'thread.metadata-updated', threadId: 'two', membership: 'present' };
  await store.run(['one', 'two'], undefined, { archived: ['two'], changes: [change] });
  assert.deepEqual(threadKeys(store), ['thread/one']);
  store.records.set('checkpoint', { ...checkpointOf(store)!, cursor: 'broken' });
  await store.run(['one', 'two'], undefined, { archived: ['two'] });
  assert.deepEqual(threadKeys(store), ['thread/one']);
  await store.run(['one', 'two'], undefined, { changes: [change] });
  assert.deepEqual(threadKeys(store), ['thread/one', 'thread/two']);
});

const rosterProject = { type: 'project', environmentId: 'environment', projectId: 'project' };
async function invokeRoster<Input, Output, Failure>(store: Store, operation: FeatureOperation<Input, Output, Failure>, input: Input,
  scope: object, readRevision: (key: string) => number = () => store.commits.length, beforeRead?: (key: string) => Promise<void>,
  clock?: ReturnType<typeof manualClock>) {
  const handler = (await Effect.runPromise(featurePlugin.activate)).find(row => row.definition.localId === operation.localId);
  assert.ok(handler);
  return Effect.runPromise((handler.handle(input) as Effect.Effect<Output, Failure, FeatureProjectStorage | FeatureServiceInvocation>).pipe(
    Effect.provideService(FeatureProjectStorage, {
      read: (_: string, key: string) => Effect.promise(async () => {
        await beforeRead?.(key);
        return { revision: readRevision(key), record: store.records.has(key) ? { value: store.records.get(key) } : null };
      }),
      // T3 refuses to continue a list that a commit has overtaken.
      list: (_: string, query: Query & { cursor?: { revision?: number } }) => query.cursor?.revision !== undefined && query.cursor.revision !== store.commits.length
        ? Effect.fail(new FeatureProjectStorageError({ reason: 'conflict' })) : Effect.sync(() => listRecords(store, query)),
    } as unknown as FeatureProjectStorage['Service']),
    Effect.provideService(FeatureServiceInvocation, {
      scope,
      principal: { sessionId: 'session' }, pluginId: 'tracedecay/workspace', consumerPluginId: 'tracedecay/workspace',
    } as unknown as FeatureServiceInvocation['Service']),
    effect => clock ? Effect.provideService(effect, Clock.Clock, clock.service) : effect,
  ));
}

function readSquadPage(store: Store, input: typeof readSquad.input.Type = {}, readRevision?: (key: string) => number,
  beforeRead?: (key: string) => Promise<void>) {
  return invokeRoster(store, readSquad, input, rosterProject, readRevision, beforeRead);
}

async function openList(store: Store, parameters: PluginScreenParameters = {}, scope: object = rosterProject, screenId = 'bramblewick') {
  const clock = manualClock();
  const result = await invokeRoster(store, readBramblewickScreen, { screenId, parameters }, scope, undefined, undefined, clock);
  const encoded = Schema.decodeUnknownSync(PluginOperationJson)(result);
  assert.ok(Buffer.byteLength(JSON.stringify(encoded)) < 64 * 1024);
  const view = Schema.decodeUnknownSync(readBramblewickScreen.output)(encoded);
  assert.deepEqual(view, result, 'the host keeps every item and all of its presentation');
  const items = view.sections.flatMap(section => section.items);
  assert.ok(items.every(item => item.kind === 'text' || item.kind === 'link' || item.kind === 'submit'));
  const links = items.filter(item => item.kind === 'link');
  const submit = (label: string) => items.find(item => item.kind === 'submit' && item.label === label);
  return {
    view, links, waitedMs: clock.now(),
    text: items.flatMap(item => item.kind === 'text' ? [item.text] : item.kind === 'link' ? [`${item.label} · ${item.detail}`] : []).join('\n'),
    metrics: Object.fromEntries(items.flatMap(item => item.kind === 'text' ? item.presentation?.metrics ?? [] : [])
      .map(({ label, value }) => [label, value])),
    follow: (label: RegExp) => links.find(link => label.test(link.label))?.parameters,
    next: submit('Next page'), refresh: submit('Refresh') ?? submit('Refresh agent'),
  };
}
const listedRecords = (ids: string[]) => ({
  thread: ids.map(id => appThread(id)),
  node: [executionNode('root', 'root_turn', null)],
  subagent: [subagentRecord(0, 'running', null)],
  'runtime-request': [{ id: 'approval', nodeId: 'child-0', providerTurnId: null, nativeRequestRef: null,
    kind: 'command', status: 'pending', responseCapability: { type: 'live', providerSessionId: 'session' },
    createdAt: timestamp, resolvedAt: null }],
});

test('the native list pages the project roster and refuses foreign or stale continuations', async () => {
  const store = workerStore();
  const open = (...input: [PluginScreenParameters?, object?, string?]) => openList(store, ...input);
  const refused = Schema.is(readBramblewickScreen.error);
  await assert.rejects(open({}, { type: 'environment', environmentId: 'environment' }), refused);
  await assert.rejects(open({}, rosterProject, 'summaries'), refused);
  await assert.rejects(open({ cursor: 'not a cursor' }), refused);
  await assert.rejects(open({ projectId: 'other' }), refused);
  await assert.rejects(open({ agent: threadKey('lead'), projectId: 'other' }), refused);
  await assert.rejects(open({ after: 'lead' }), refused);
  for (const parameters of [
    { list: 'requests' }, { offset: '1' }, { list: 'delegates', offset: '1' }, { list: 'constructor', offset: '1' },
    { agent: threadKey('lead'), list: 'working', offset: '1' }, { list: 'requests', offset: true },
    ...['', '-1', '1.5', '01', '1e3', '9'.repeat(400)].map(offset => ({ list: 'requests', offset })),
  ] as PluginScreenParameters[]) await assert.rejects(open(parameters), refused);
  const ids = ['lead', ...Array.from({ length: 31 }, (_, i) => 'other-' + i), 'reviewer', 'archived'];
  const records = listedRecords(ids);
  let next: PluginScreenParameters | undefined, reviewer: PluginScreenParameters | undefined;
  await store.run(ids, undefined, { records, archived: ['archived'], onReady: async () => {
    const first = await open();
    assert.equal(first.waitedMs, 0, 'a current roster answers at once');
    // An agent that is stopped on a request needs you, whatever its run says.
    assert.match(first.text, /32 agents need you · 1 of 33 agents working/);
    // The fixture gives each of the 32 threads the same request.
    assert.deepEqual(first.metrics, {});
    assert.match(first.text, /Review 0 x+ · Wants to run a command/);
    assert.match(first.text, /Review 0 .*Needs you · Wants to run a command · codex/);
    assert.match(first.text, /lead · Working/);
    assert.match(first.text, /other-9 ·/);
    assert.doesNotMatch(first.text, /archived|reviewer|providerSessionId|session/);
    const tail = await open({ list: 'requests', offset: '30' });
    assert.equal(tail.links.length, 2);
    assert.deepEqual((await open(tail.refresh?.kind === 'submit' ? tail.refresh.parameters : {})).view, tail.view);
    // An offset past the end shows the list again instead of an empty page.
    assert.equal((await open({ list: 'requests', offset: '999' })).links.length, 32);
    assert.ok(first.next?.kind === 'submit' && first.next.parameters);
    next = first.next.parameters;
    const last = await open(next);
    assert.match(last.text, /reviewer/);
    assert.doesNotMatch(last.text, /lead|archived/);
    assert.equal(last.next, undefined);
    reviewer = last.follow(/reviewer/);
    await assert.rejects(open(next, { ...rosterProject, environmentId: 'another' }), refused);
    await assert.rejects(open(next, { ...rosterProject, projectId: 'another' }), refused);
  } });
  assert.ok(next && reviewer);
  await store.run(ids, undefined, { records, archived: ['archived'], changes: [changed('reviewer')], onReady: async () => {
    assert.equal((await open(reviewer)).view.title, 'reviewer', 'a link still opens after the roster changed');
    assert.match((await open(next)).text, /roster changed/);
  } });
  await store.run(ids, undefined, { records, archived: ['archived', 'reviewer'], changes: [changed('reviewer')], onReady: async () => {
    const stale = await open(next);
    assert.match(stale.text, /roster changed/);
    assert.doesNotMatch(stale.text, /reviewer/);
    assert.ok(stale.refresh?.kind === 'submit');
    assert.match((await open(stale.refresh.parameters)).text, /lead/);
    const gone = await open(reviewer);
    assert.match(gone.text, /no longer on this page/);
    assert.equal(gone.view.title, undefined);
  } });
});

test('an agent opens from the native list with its requests, team and activity', async () => {
  const store = workerStore();
  // The screen's clock starts at the epoch.
  const records = { ...listedRecords(['lead']),
    subagent: [{ ...subagentRecord(0, 'running', null), startedAt: '1969-12-31T23:55:00.000Z' }],
    'turn-item': [fileItem('edit', 'child-0', { fileName: 'src/a.ts' })] };
  await store.run(['lead'], undefined, { records, onReady: async () => {
    const all = await openList(store);
    const child = await openList(store, all.follow(/^Review 0/));
    assert.match(child.view.title!, /^Review 0/);
    assert.match(child.text, /Needs you · codex · started 5 min ago/);
    assert.equal(child.metrics.Requests, '1');
    assert.match(child.text, /It waits in the thread “lead”/);
    // Both pages open the same request. A client that cannot open it stays where the row says what waits.
    for (const row of [all, child].map(({ links }) => links.find(link => 'request' in link)))
      assert.deepEqual(row && 'request' in row && row.request, { threadId: 'lead', requestId: 'approval', projectId: 'project' });
    assert.ok(child.refresh?.kind === 'submit');
    assert.deepEqual((await openList(store, child.refresh.parameters)).view, child.view);
    const lead = await openList(store, child.follow(/^lead$/));
    assert.equal(lead.view.title, 'lead');
    assert.equal(lead.metrics.Delegates, '1');
    assert.match(lead.text, /Working · codex/);
    assert.ok(lead.follow(/^Review 0/));
  } });
});

test('a cold list waits once for the roster and then says that it is still being read', async () => {
  const store = workerStore();
  const cold = await openList(store);
  assert.match(cold.text, /still reading/);
  assert.doesNotMatch(cold.text, /only part/);
  assert.ok(cold.refresh);
  assert.equal(cold.waitedMs, 6000);

  let opened: ReturnType<typeof openList> | undefined;
  await store.run(['lead'], undefined, { onWindow: async () => { opened ??= openList(store); await opened.catch(() => {}); } });
  assert.match((await opened!).text, /still reading/);

  const none = workerStore();
  await none.run([], undefined, { onReady: async () => {
    const empty = await openList(none);
    assert.match(empty.text, /No agents in this project yet/);
    assert.equal(empty.waitedMs, 0);
  } });
});

test('a large list page stays inside one answer and says what it left out', () => {
  const actors = Array.from({ length: 600 }, (_, i) => ({
    id: JSON.stringify(['thread', 'agent-' + i]), name: `Agent ${i} ` + '漢'.repeat(100), provider: 'codex', parentId: null,
    link: 'root' as const, status: i % 2 ? 'running' : 'completed', startedAt: timestamp, endedAt: null,
  }));
  const requests = Array.from({ length: 300 }, (_, i) => ({ kind: 'command', reason: '漢'.repeat(500), implicated: null, response: { type: 'live' as const },
    owner: { environmentId: 'environment', projectId: 'project', threadId: 'agent-' + i * 2, requestId: 'request-' + i } }));
  const next = { pluginId: 'tracedecay/workspace', collectionId: 'execution', environmentId: 'environment', projectId: 'project',
    revision: 1, prefix: 'thread/', afterKey: 'thread/agent-599' };
  const page = { revision: 1, state: 'ready', next,
    threads: [{ type: 'thread', threadId: 'agent-0', revision: '1', watermark: 1, actors, operations: [], requests, gaps: [] }],
  } as unknown as Parameters<typeof screenView>[1];
  const view = screenView(squadPageModel('scope', page), page, { now: 0 });
  Schema.decodeUnknownSync(readBramblewickScreen.output)(view);
  assert.ok(Buffer.byteLength(JSON.stringify(view)) < 64 * 1024);
  const footers = view.sections.flatMap(({ title, footer }) => footer ? [[title, footer] as const] : []);
  assert.deepEqual(footers.map(([title]) => title), ['Needs you', 'Working', 'Other agents']);
  for (const [, footer] of footers) assert.match(footer, /^Showing (0|1–\d+) of \d+ on this page\.$/);
  assert.ok(view.sections.at(-1)!.items.some(item => item.kind === 'submit' && item.label === 'Next page'));
});

test('every request and agent that one list answer cannot hold is reachable from it', () => {
  const name = '漢'.repeat(200);
  const actors = ['lead', ...Array.from({ length: 299 }, (_, i) => 'agent-' + i)].map(id => ({
    id: threadKey(id), name, provider: 'codex', parentId: id === 'lead' ? null : threadKey('lead'),
    link: 'root' as const, status: 'completed', startedAt: timestamp, endedAt: null,
  }));
  const requests = Array.from({ length: 14 }, (_, i) => ({ kind: 'command', reason: `Request ${i}. ` + '漢'.repeat(700), implicated: null,
    response: { type: 'live' as const },
    owner: { environmentId: 'environment', projectId: 'project', threadId: 'lead', requestId: 'request-' + i } }));
  const page = { revision: 1, state: 'ready', next: null,
    threads: [{ type: 'thread', threadId: 'lead', revision: '1', watermark: 1, actors, operations: [], requests, gaps: [] }],
  } as unknown as Parameters<typeof screenView>[1];
  const show = ({ agent, after, list, offset }: PluginScreenParameters) => {
    const view = screenView(squadPageModel('scope', page, after as string | undefined), page, { now: 0, after: after as string | undefined, agent: agent as string | undefined,
      only: list === undefined ? undefined : { list: list as 'requests', offset: Number(offset) } });
    Schema.decodeUnknownSync(readBramblewickScreen.output)(view);
    assert.ok(Buffer.byteLength(JSON.stringify(view)) < 64 * 1024);
    return view;
  };
  const readAll = (place: PluginScreenParameters, title: string) => {
    const rows: { text: string; parameters: PluginScreenParameters | undefined; request: unknown }[] = [];
    let at: PluginScreenParameters | undefined = place, reads = 0;
    while (at) {
      assert.ok(++reads < 50, 'each continuation goes further');
      const items: readonly PluginScreenItem[] = show(at).sections.find(section => section.title === title)!.items;
      at = undefined;
      for (const item of items) {
        if (item.kind === 'link' && item.label.startsWith('Show more ') && item.parameters) {
          assert.match(item.label, /^Show more (requests|agents|delegates)$/);
          assert.equal(item.parameters.after, place.after);
          assert.equal(item.parameters.agent, place.agent);
          at = item.parameters;
        } else rows.push({ text: item.kind === 'text' ? item.text : item.kind === 'link' ? `${item.label} ${item.detail}` : '',
          parameters: item.kind === 'link' ? item.parameters : undefined, request: 'request' in item ? item.request : undefined });
      }
    }
    return { rows, reads };
  };
  const expected = requests.map((_, i) => i);
  for (const place of [{}, { agent: threadKey('lead'), after: 'earlier' }]) {
    const { rows, reads } = readAll(place, 'Needs you');
    assert.ok(reads > 1);
    assert.deepEqual(rows.map(row => Number(/Request (\d+)\./.exec(row.text)?.[1])), expected);
    assert.deepEqual(rows.map(row => row.request), requests.map(({ owner: { environmentId: _, ...request } }) => request), 'each row opens its own request');
  }
  for (const [place, title, ids] of [
    [{}, 'Agents', actors.map(actor => actor.id)],
    [{ agent: threadKey('lead') }, 'Delegates', actors.slice(1).map(actor => actor.id)],
  ] as const) {
    const { rows } = readAll(place, title);
    assert.deepEqual(rows.map(row => row.parameters?.agent).sort(), [...ids].sort());
    assert.equal(new Set(rows.map(row => row.text.split(' Done')[0])).size, ids.length, 'clipped names stay distinct');
  }
});

const changed = (threadId: string) => ({ sequence: 1, subject: 'thread', eventType: 'message.updated', threadId, membership: 'present' });
// Read the roster each time the worker is about to read a thread. `live` is T3's answer about
// one thread, given how many rosters were read.
async function readWhileCatchingUp(store: Store, ids: string[],
  { live = () => ({}), options = {} }: { live?: (id: string, pages: number) => Live; options?: RunOptions } = {}) {
  const pages: { state: string; threads: string[] }[] = [];
  let busy = true;
  const threadSource = (id: string, archived: boolean): Evidence => {
    const source = sourceFor(id, {}, archived, false, undefined);
    let asked = false;
    const readWorkspace = Effect.suspend(() => {
      if (!busy || asked) return source.readWorkspace;
      asked = true;
      return Effect.andThen(Effect.promise(async () => {
        let next: SquadPage['next'] | undefined, threads: string[] = [], state: string;
        do {
          const page = await readSquadPage(store, next ? { cursor: next } : {});
          ({ next, state } = page);
          threads = threads.concat(page.threads.map(row => row.threadId));
        } while (next);
        pages.push({ state, threads });
      }), source.readWorkspace);
    });
    return { ...source, readWorkspace };
  };
  await store.run(ids, undefined, { threadSource, live: id => live(id, pages.length), ...options, onReady: async () => { busy = false; } });
  return pages;
}

test('saved threads stay readable while a restarted worker catches up', async () => {
  const store = workerStore();
  const ids = ['one', 'two', 'three'];
  await store.run(ids);
  const window = (cursor: string | undefined) => ({ cursor: 'checkpoint-2', completeness: 'complete', items: cursor === 'checkpoint-1' ? ids.map(changed) : [] });
  const pages = await readWhileCatchingUp(store, ids, { options: { window } });
  assert.ok(pages.length >= ids.length);
  for (const page of pages) {
    assert.equal(page.state, 'updating', 'a saved roster is never called current');
    assert.deepEqual(page.threads.sort(), [...ids].sort());
  }
});

test('an archived, deleted or moved-out thread leaves the saved roster before the worker saves that', async () => {
  for (const gone of [{ archived: true }, { deleted: true }]) {
    const store = workerStore();
    const ids = ['one', 'two', 'three'];
    await store.run(ids);
    const window = (cursor: string | undefined) => ({ cursor: 'checkpoint-2', completeness: 'complete', items: cursor === 'checkpoint-1' ? ids.map(changed) : [] });
    const pages = await readWhileCatchingUp(store, ids, { live: (id, reads) => id === 'two' && reads > 0 ? gone : {}, options: { window } });
    assert.ok(store.records.has('thread/two'), 'its row is still saved');
    assert.deepEqual(pages[0]!.threads.sort(), ['one', 'three', 'two']);
    for (const { threads } of pages.slice(1)) assert.deepEqual(threads.sort(), ['one', 'three']);
  }
});

test('a saved thread is withheld when T3 cannot confirm it', async () => {
  const store = workerStore();
  await store.run(['one']);
  const window = (cursor: string | undefined) => ({ cursor: 'checkpoint-2', completeness: 'complete', items: cursor === 'checkpoint-1' ? [changed('one')] : [] });
  await assert.rejects(readWhileCatchingUp(store, ['one'], { live: () => ({ unavailable: true }), options: { window } }),
    { reason: 'unavailable' });
});

test('a rebuild over several commits keeps saved threads and drops the departed first', async () => {
  const store = workerStore();
  const ids = Array.from({ length: 130 }, (_, i) => 'thread-' + String(i).padStart(3, '0'));
  await store.run(ids);
  store.records.set('checkpoint', { ...checkpointOf(store)!, cursor: 'broken' });
  const before = store.commits.length;
  const present = ids.slice(1);
  const pages = await readWhileCatchingUp(store, present, { live: id => id === ids[0] ? { archived: true } : {} });
  assert.ok(store.commits.length > before + 1, 'the rebuild takes several commits');
  assert.ok(pages.some(page => page.state === 'retrying'), 'a read lands between commits');
  for (const { state, threads } of pages) {
    assert.notEqual(state, 'ready');
    assert.deepEqual(threads, present);
  }
  assert.ok(store.commits.slice(before).every(commit => commit.changes.every(change => change.type !== 'clear')));
  assert.deepEqual(store.commits[before]!.changes[1], { type: 'delete', key: 'thread/' + ids[0] });
  assert.deepEqual(threadKeys(store), present.map(id => 'thread/' + id));
});

test('rows of another format are never shown, and are cleared first', async () => {
  const store = workerStore();
  await store.run(['one', 'two']);
  store.records.set('checkpoint', { ...checkpointOf(store)!, cache: 'older-worker' });
  const before = store.commits.length;
  const pages = await readWhileCatchingUp(store, ['one', 'two']);
  for (const { state, threads } of pages) assert.deepEqual([state, threads], ['updating', []]);
  assert.equal(store.commits[before]!.changes[0].type, 'clear');
});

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

test('a partial refresh preserves the retry for a row it has yet to replace', async () => {
  const store = workerStore();
  const edited = Array.from({ length: 63 }, (_, i) => 'edited-' + i);
  const ids = ['owed', ...edited];
  await store.run(ids, undefined, {
    threadSource: id => id === 'owed' ? {
      ...sourceFor(id), readWorkspace: Effect.fail(new FeatureEvidenceError({ reason: 'unavailable' })),
    } : sourceFor(id),
  });
  assert.deepEqual(checkpointOf(store)!.unread, ['owed']);
  const original = store.records.get('thread/owed')!;
  assert.ok(original.gaps.includes(unreadGap));

  const reads: string[] = [];
  const window = (cursor: string | undefined) => ({
    cursor: 'checkpoint-2', completeness: 'complete', watermark: 2,
    items: cursor === 'checkpoint-2' ? [] : edited.map(changed),
  });
  const before = store.commits.length;
  await store.run(ids, before + 1, { window, threadSource: countingReads(reads) });
  assert.equal(store.commits.length, before + 1);
  assert.deepEqual(reads, [...edited, 'owed']);
  assert.equal(store.records.get('thread/owed'), original);
  assert.deepEqual(checkpointOf(store)!.unread, ['owed']);

  reads.length = 0;
  await store.run(ids, undefined, { window, threadSource: countingReads(reads) });
  assert.deepEqual(reads, [...edited, 'owed']);
  assert.ok(!store.records.get('thread/owed')!.gaps.includes(unreadGap));
  assert.equal(checkpointOf(store)!.unread, undefined);
});

test('a matching revision cannot attest to catch-up after the roster worker stops', async () => {
  const store = workerStore();
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const worker = store.run(['one'], undefined, {
    onReady: () => { ready.resolve(); return release.promise; },
  });
  await Promise.race([ready.promise, worker]);
  try {
    const knownRevision = store.commits.length;
    assert.equal((await readSquadPage(store, { knownRevision })).state, 'unchanged');
    await assert.rejects(readSquadPage(store, { knownRevision }, undefined, async key => {
      if (key === 'checkpoint') {
        release.resolve();
        await worker;
      }
    }), { reason: 'conflict' });
    await assert.rejects(readSquadPage(store, { knownRevision }), { reason: 'unavailable' });
  } finally {
    release.resolve();
    await worker;
  }
});

test('only an unreplayed window is reported after snapshot recovery, including on the next restart', async () => {
  const store = workerStore();
  async function observe(cursor: string | undefined, watermark: number, completeness: string, expected: unknown) {
    await store.run(['one'], undefined, {
      window: () => ({ cursor, watermark, completeness, items: [] }),
      onReady: async () => {
        const page = await readSquadPage(store);
        assert.deepEqual(page.lastReplayGap, expected);
        const { coverage } = squadForProject('project', page.threads, false, undefined, page.lastReplayGap);
        assert.equal(coverage.reasons.some(reason => reason.includes('events 13–17')), Boolean(expected));
      },
    });
  }
  await observe('initial', 9, 'resync-required', undefined);
  await observe('advanced', 12, 'complete', undefined);
  const gap = { afterSequence: 12, throughSequence: 17 };
  await observe('rebuilt', 17, 'resync-required', gap);
  await observe('current', 20, 'complete', gap);
  await observe('again', 20, 'resync-required', gap);
  await observe('new-history', 3, 'resync-required', undefined);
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
  lead!.revision = 'opaque-z';
  child!.revision = 'opaque-a';
  child!.watermark = 9;
  lead!.actors.push({ ...child!.actors[0]!, name: 'Relay', link: 'linked',
    parentId: lead!.actors[0]!.id, status: 'running' });
  child!.actors[0]!.status = 'completed';
  child!.actors[0]!.endedAt = timestamp;
  for (const pages of [[child!, lead!], [lead!, child!]]) {
    const actor = squadForProject('project', pages, false).actors.find(row => row.id === child!.actors[0]!.id);
    assert.equal(actor!.name, 'Relay');
    assert.equal(actor!.link, 'linked');
    assert.equal(actor!.status, 'completed');
    assert.equal(actor!.endedAt, timestamp);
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
    appThread('lead', { branch: 'main', pullRequests: [prLink(123, { snapshot: { ...snapshot, additions: 931, deletions: 80 } })], issues: [issueLink()] }),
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
      assert.equal(leadThread!.actors.filter(actor => actor.work || actor.checkout).length, 1);
      for (const pages of [threads, [...threads].reverse()]) {
        const { actors } = squadForProject('project', pages, false);
        const actor = (id: string) => actors.find(row => row.id === JSON.stringify(['thread', id]));
        const lead = actor('lead');
        const child = actor('child');
        const same = actor('same-checkout');
        assert.equal(child!.name, 'Review 0 ' + 'x'.repeat(105));
        assert.equal(child!.status, 'running');
        assert.equal(child!.parentId, lead!.id);
        assert.match(lead!.checkout!.id, /^[0-9a-f]{64}$/);
        assert.deepEqual(lead!.checkout, { id: same!.checkout!.id, name: 'trace', branch: 'main' });
        assert.equal(same!.checkout!.branch, 'other-observed-branch');
        assert.equal(child!.checkout!.name, 'trace');
        assert.equal(child!.checkout!.branch, 'child-branch');
        assert.notEqual(lead!.checkout.id, child!.checkout!.id);
        assert.equal(actor('title-only')!.checkout!.branch, null);
        assert.equal(actor('title-only')!.work, undefined);
        assert.deepEqual(lead!.work!.map(({ id, ...work }) => work), [
          { kind: 'pr', scope: 'Team/Repo', key: '#123', linkKey: { host: 'github.com', repository: 'Team/Repo', number: 123 }, title: 'Project search update',
            snapshot: { state: 'open', draft: true, review: 'changes-requested', checks: 'pending', syncedAt: timestamp, updatedAt: timestamp,
              headBranch: 'search', baseBranch: 'main', linesChanged: 1011 } },
          { kind: 'issue', scope: 'ENG', key: 'ENG-123', title: 'Improve discovery' },
        ]);
        assert.deepEqual(child!.work!.map(({ id, ...work }) => work), [
          { kind: 'pr', scope: 'Team/Repo', key: '#124', linkKey: { host: 'github.com', repository: 'Team/Repo', number: 124 }, title: 'Delegate work',
            snapshot: { state: 'open', draft: false, review: null, checks: null, syncedAt: timestamp, updatedAt: timestamp,
              headBranch: 'search', baseBranch: 'main' } },
        ]);
        const native = actors.find(row => row.id === JSON.stringify(['node', 'lead', 'child-1']));
        assert.equal(native!.work, undefined);
        assert.equal(native!.checkout, undefined);
      }
      assert.doesNotMatch(JSON.stringify(threads), /secret-project-parent|secret-worktree-parent/);
    },
  });
});

function nativeStack(...numbers: number[]) {
  return {
    kind: 'native', id: 'private-stack-id', number: 19, url: 'https://github.com/Team/Repo/stacks/19', base: 'main',
    layers: numbers.map(number => ({ number, headBranch: 'layer-' + number, state: 'open' })),
  };
}

function prSnapshot(headBranch: string, baseBranch: string) {
  return { title: 'Saved change', state: 'open', isDraft: false, headBranch, baseBranch, updatedAt: null, syncedAt: timestamp };
}

test('native stack layers reach the squad by visible repository work id, in bottom-up order', async () => {
  const store = workerStore();
  const stack = nativeStack(91, 7, 35);
  const thread = [appThread('lead', { pullRequests: [
    prLink(7, { stack, snapshot: prSnapshot('layer-7', 'layer-91') }),
    prLink(91, { repository: 'other/repo', url: 'https://github.com/other/repo/pull/91' }),
    prLink(35, { host: 'forge.test', url: 'https://forge.test/Team/Repo/pull/35' }),
    prLink(35, { source: 'stack' }),
    prLink(91, { host: 'GITHUB.COM', repository: 'team/repo', snapshot: prSnapshot('layer-91', 'main') }),
    prLink(11, { snapshot: prSnapshot('topic', 'layer-7') }),
    prLink(12, { stack }),
    prLink(13, { stack: nativeStack(13, 13) }),
  ] })];
  await store.run(['lead'], undefined, { records: { thread }, onReady: async () => {
    const { threads } = await readSquadPage(store);
    const { work } = squadForProject('project', threads, false).actors[0]!;
    assert.deepEqual((work![0] as Pr).stack, { base: 'main', partial: false, layers: [
      { id: work![4]!.id, position: 1 }, { id: work![0]!.id, position: 2 }, { id: work![3]!.id, position: 3 },
    ] });
    assert.equal((work![0] as Pr).snapshot!.baseBranch, 'layer-91');
    assert.equal((work![0] as Pr).snapshot!.headBranch, 'layer-7');
    assert.ok(work!.slice(1).every(item => !('stack' in item)));
    assert.doesNotMatch(JSON.stringify(threads), /private-stack-id|stacks\/19|layer-35/);
  } });
});

test('dismissed, missing, ambiguous and other-thread layers leave gaps without disclosing names or ids', async () => {
  const store = workerStore();
  const stack = nativeStack(1, 2, 3, 4, 4, 5, 8);
  const thread = [
    appThread('lead', { pullRequests: [
      prLink(1), prLink(2, { source: 'stack-dismissed' }), prLink(2, { snapshot: prSnapshot('hidden-head', 'main') }),
      prLink(3, { repository: 'other/repo', url: 'https://github.com/other/repo/pull/3' }),
      prLink(4), prLink(5, { stack, snapshot: prSnapshot('layer-5', 'layer-2') }),
      prLink(6, { snapshot: prSnapshot('topic', 'hidden-head') }),
      prLink(8, { stack: { ...nativeStack(8), id: 'different-stack' } }),
      prLink(9, { source: 'stack-dismissed', stack: nativeStack(9) }),
      prLink(10, { snapshot: prSnapshot('another-topic', 'layer-9') }),
    ] }),
    appThread('other', { pullRequests: [prLink(2), prLink(3)] }),
  ];
  await store.run(['lead', 'other'], undefined, { records: { thread }, onReady: async () => {
    const { threads } = await readSquadPage(store);
    const [lead, other] = threads.map(row => row.actors[0]!.work);
    assert.deepEqual(lead!.map(item => item.key), ['#1', '#3', '#4', '#5', '#6', '#8', '#10']);
    assert.deepEqual((lead![3] as Pr).stack, { base: 'main', partial: true, layers: [
      { id: lead![0]!.id, position: 1 }, { id: lead![3]!.id, position: 6 },
    ], gaps: [
      { first: 2, last: 2, reason: 'dismissed' }, { first: 3, last: 3, reason: 'unlinked' },
      { first: 4, last: 5, reason: 'unverified' }, { first: 7, last: 7, reason: 'unverified' },
    ] });
    assert.equal((lead![3] as Pr).snapshot!.headBranch, 'layer-5');
    assert.doesNotMatch(JSON.stringify(lead), /hidden-head|layer-[23489]|private-stack-id|different-stack|baseBranch/);
    for (const { id } of other!) assert.ok(!JSON.stringify(lead).includes(id));
  } });
});

test('an unknown host cannot authorize stack travel or disclose unavailable branches', async () => {
  const thread = appThread('lead', { pullRequests: [
    prLink(7, { host: 'unknown', stack: nativeStack(1, 2, 7), snapshot: prSnapshot('saved', 'layer-2') }),
    prLink(1, { host: 'unknown' }),
    prLink(2, { host: 'unknown', source: 'stack-dismissed' }),
  ] });
  const { actors } = await Effect.runPromise(readThread(sourceFor('lead', { thread: [thread] }), 'lead'));
  const { work } = actors[0]!;
  assert.deepEqual(work!.map(item => item.key), ['#7', '#1']);
  assert.equal((work![0] as Pr).snapshot!.headBranch, 'saved');
  assert.equal((work![0] as Pr).snapshot!.syncedAt, timestamp);
  assert.equal((work![0] as Pr).linkKey, undefined);
  assert.equal((work![0] as Pr).stack, undefined);
  assert.equal((work![0] as Pr).snapshot!.baseBranch, undefined);
});

test('large repeated stacks stay bounded, retain the owner and drop references trimmed by storage', async () => {
  const numbers = Array.from({ length: 32 }, (_, index) => index + 1);
  const stack = nativeStack(...numbers);
  const pullRequests = numbers.map(number => prLink(number, { stack }));
  const store = workerStore();
  await store.run(['lead'], undefined, { records: { thread: [appThread('lead', { pullRequests })] } });
  const summary = store.records.get('thread/lead');
  const work = summary!.actors[0]!.work;
  assert.equal(work!.length, numbers.length);
  assert.ok(Buffer.byteLength(JSON.stringify(summary)) < 48000);
  for (const item of work as Pr[]) {
    assert.ok(item.stack);
    assert.ok(item.stack.partial);
    assert.ok(item.stack.layers.length > 1);
    assert.equal(item.stack.layers.find(layer => layer.id === item.id)!.position, item.linkKey!.number);
    const open = item.stack.layers.map(layer => layer.position);
    const closed = item.stack.gaps!.flatMap(({ first, last, reason }) => {
      assert.equal(reason, 'omitted');
      return Array.from({ length: last - first + 1 }, (_, i) => first + i);
    });
    assert.deepEqual([...open, ...closed].sort((a, b) => a - b), numbers);
  }

  const crowded = workerStore();
  const many = [prLink(1, { stack: nativeStack(1, 260) }),
    ...Array.from({ length: 259 }, (_, i) => prLink(i + 2))];
  await crowded.run(['lead'], undefined, { records: { thread: [appThread('lead', { pullRequests: many })] } });
  const retained = crowded.records.get('thread/lead')!.actors[0]!.work;
  assert.ok(retained!.length < many.length);
  assert.deepEqual((retained![0] as Pr).stack, {
    base: 'main', partial: true, layers: [{ id: retained![0]!.id, position: 1 }],
    gaps: [{ first: 2, last: 2, reason: 'trimmed' }],
  });
});

test('stack gaps keep every position and give up only their reasons when there are too many', () => {
  const gaps = [[6, 'omitted'], [2, 'dismissed'], [3, 'unlinked'], [4, 'unlinked'], [8, 'dismissed']]
    .map(([position, reason]) => ({ first: position, last: position, reason }) as Parameters<typeof stackGaps>[0][number]);
  assert.deepEqual(stackGaps(gaps, 3), [
    { first: 2, last: 2, reason: 'dismissed' }, { first: 3, last: 4, reason: 'unlinked' },
    { first: 6, last: 6, reason: 'omitted' }, { first: 8, last: 8, reason: 'dismissed' },
  ]);
  assert.deepEqual(stackGaps(gaps, 2), [
    { first: 2, last: 4, reason: 'mixed' }, { first: 6, last: 6, reason: 'omitted' }, { first: 8, last: 8, reason: 'dismissed' },
  ]);
});

test('thread work uses canonical PR links and honors saved dismissals', async () => {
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
        url: 'https://github.com/Team/Repo/issues/123' }),
      issueLink({ tracker: 'github', scope: 'crew/mill', host: 'github.com', key: '7', displayKey: '#7',
        title: 'Mill issue', url: 'https://github.com/crew/mill/issues/7' }),
      issueLink({ tracker: 'gitlab', scope: 'crew/mill', host: 'gitlab.com', key: '7', displayKey: '#7',
        title: 'Mill issue', url: 'https://gitlab.com/crew/mill/issues/7' })],
  });
  const workOf = async (row: ReturnType<typeof appThread>) => (await Effect.runPromise(
    readThread(sourceFor(row.id, { thread: [row] }), row.id))).actors[0]!.work;
  const work = await workOf(meta);
  assert.equal(new Set(work!.map(item => item.id)).size, 8);
  assert.deepEqual(work!.map(({ scope, key }) => [scope, key]), [
    ['team/repo', '#123'], ['git.example.test:8443/Team/Repo', '#123'],
    ['source.tanstack.com/team/repo', '#8'], ['ENG', 'ENG-123'],
    ['jira.example.test/ENG', 'ENG-123'], ['github.com/Team/Repo', '#123'],
    ['github.com/crew/mill', '#7'], ['gitlab.com/crew/mill', '#7'],
  ]);
  const repositoryIssues = work!.filter(item => item.kind === 'issue' && item.key === '#7');
  assert.equal(repositoryIssues.length, 2);
  assert.notEqual(repositoryIssues[0]!.id, repositoryIssues[1]!.id);
  assert.deepEqual(repositoryIssues.map(item => item.scope), ['github.com/crew/mill', 'gitlab.com/crew/mill']);
  assert.equal((work![0] as Pr).snapshot!.state, 'merged');
  assert.equal((work![0] as Pr).snapshot!.review, 'approved');
  assert.equal((work![0] as Pr).snapshot!.checks, 'passing');
  assert.equal(work![2]!.title, 'Synced title');
  const manual = await workOf(appThread('manual', { pullRequests: [prLink(123, { repository: 'team/repo', source: 'manual' })] }));
  assert.deepEqual(manual, [{ ...work![0], linkKey: { ...(work![0] as Pr).linkKey, repository: 'team/repo' }, title: null, snapshot: null }]);
  assert.equal(await workOf(appThread('legacy', { linkedPullRequest: legacyPr(123) })), undefined);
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
  assert.deepEqual(summary.actors[0]!.work!.map(entry => entry.key), ['#12', '#13', '#14']);
});

test('one answer never calls a page current that was read before the worker caught up', { timeout: 30_000 }, async () => {
  const store = workerStore();
  const ids = Array.from({ length: 40 }, (_, i) => 'thread-' + (100 + i));
  // A reader that already holds these threads can get both pages in one answer.
  let name = '';
  await store.run(ids, undefined, { onReady: async () => {
    for (let next: SquadPage['next'] | undefined; next !== null;) {
      const page = await readSquadPage(store, { held: name, pages: 32, ...(next && { cursor: next }) });
      name = page.held!.name;
      next = page.next;
    }
    assert.equal((await readSquadPage(store, { held: name, pages: 32 })).held!.pages, 2);
  } });
  let answer: Promise<SquadPage> | undefined, ready!: () => void;
  const caughtUp = new Promise<void>(resolve => { ready = resolve; });
  await store.run(ids, undefined, {
    window: cursor => ({ cursor, completeness: 'complete', items: [] }),
    onWindow: async () => {
      let pages = 0;
      const second = new Promise<void>(resolve => {
        answer ??= readSquadPage(store, { held: name, pages: 32 }, undefined, async key => {
          if (key !== 'checkpoint' || ++pages !== 2) return;
          resolve();
          await caughtUp;
        });
      });
      await second;
    },
    onReady: async () => {
      assert.equal((await readSquadPage(store)).state, 'ready');
      ready();
      const { state, next, threads, held } = await answer!;
      assert.deepEqual([state, threads.length, held!.pages], ['updating', 0, 1]);
      assert.ok(next, 'the reader asks for the second page itself, and learns that it is current');
    },
  });
});

test('a capped roster counts a shared actor once and withholds an incomplete total', async () => {
  const store = workerStore();
  const ids = Array.from({ length: 34 }, (_, i) => 'worker-' + (100 + i));
  await store.run(ids, undefined, { records: { thread: ids.map(id => appThread(id)) }, onReady: async () => {
    const last = store.records.get('thread/' + ids.at(-1));
    const first = store.records.get('thread/' + ids[0]);
    store.records.set('thread/' + ids.at(-1), { ...last!, actors: [...last!.actors, first!.actors[0]!] });
    const page = await readSquadPage(store, { countActors: true });
    assert.ok(page.next);
    assert.equal(page.actorCount, 34);
    const squad = squadForProject('project', page.threads, true, page.actorCount);
    assert.equal(squad.coverage.omittedActors, 34 - squad.actors.length);
    store.records.set('thread/' + ids.at(-1), { ...last!, gaps: ['Incomplete evidence'] });
    assert.equal((await readSquadPage(store, { countActors: true })).actorCount, undefined);
  } });
});

/** The same numbers in every run, so a failure repeats. */
function seeded(seed: number) {
  return (below: number) => {
    seed = seed + 0x6d2b79f5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) % below;
  };
}

type Outcome = Awaited<ReturnType<typeof readPages>>;
const decodePage = Schema.decodeUnknownSync(readSquad.output);
for (const seed of [1, 2, 3, 4]) test(`a reader that gets only differences shows what a whole read shows, seed ${seed}`, { timeout: 60_000 }, async () => {
  const random = seeded(seed);
  const store = workerStore();
  type Member = { version: number; listed: boolean; children: string[]; senders: string[] };
  const world = new Map<string, Member>();
  const names = Array.from({ length: 76 }, (_, i) => 'thread-' + (100 + i));
  const some = (count: number) => Array.from({ length: count }, () => names[random(names.length)]!);
  const member = (id: string): Member => ({ version: 0, listed: true, senders: [...new Set(some(random(3)))].filter(name => name !== id),
    // One row names more threads than a page may verify.
    children: id === names[40] ? names.filter(name => name !== id) : [...new Set(some(random(4)))].filter(name => name !== id) });
  for (const id of names) if (random(5)) world.set(id, member(id));
  const ids = [...world.keys()];
  const events: { threadId: string; membership: string }[] = [];
  function change() {
    for (let i = random(4); i > 0; i--) {
      const id = names[random(names.length)]!;
      const known = world.get(id);
      if (!known) { world.set(id, member(id)); ids.push(id); }
      else if (random(3)) world.set(id, { ...member(id), version: known.version + 1, listed: known.listed });
      else known.listed = !known.listed;
      events.push({ threadId: id, membership: world.get(id)!.listed ? 'present' : 'removed' });
    }
  }
  const recordsFor = (id: string): Records => {
    const { version, children, senders } = world.get(id)!;
    return { thread: [appThread(id, { title: `${id} ${version}` })], node: [{ ...executionNode('root', 'root_turn', null), threadId: id }],
      subagent: children.map((child, i) => ({ ...subagentRecord(i, 'running', child), threadId: id })),
      message: senders.map(sender => messageReceipt(`${id} from ${sender}`, id, { senderThreadId: sender })) };
  };

  const seen = { differences: 0, removed: 0, restarted: 0, joined: 0, capped: 0, saved: 0, conflicts: 0 };
  let dropped = false;
  // A reader takes anything thrown for a lost connection.
  let broken: unknown;
  const readPage: Parameters<typeof readPages>[0]['readPage'] = async input => {
    if (dropped) return { ok: false, code: 'unavailable', retryable: true };
    try {
      // Undeclared fields do not cross the wire.
      const value = decodePage(JSON.parse(JSON.stringify(await readSquadPage(store, input))));
      if (input.held && value.held && !value.held.restarted) seen.differences++;
      if (value.held?.removed.length) seen.removed++;
      if (value.held?.restarted) seen.restarted++;
      if ((value.held?.pages ?? 0) > 1) seen.joined++;
      return { ok: true, value };
    } catch (pluginError) {
      if (!(pluginError instanceof FeatureProjectStorageError)) broken ??= pluginError;
      assert.ok(pluginError instanceof FeatureProjectStorageError);
      if (input.held) seen.conflicts++;

      return { ok: false, code: 'plugin-error', retryable: false, pluginError };
    }
  };
  const common = { signal: new AbortController().signal, wait: async () => true, maxTransientRetries: 0 };
  const cap = (maxPages: number | undefined) => maxPages !== undefined && { maxPages };
  const whole = (pages: number | undefined) => readPages({ ...common, ...cap(pages), readPage });
  const roster = (outcome: Outcome) => {
    if (outcome.status !== 'complete' && outcome.status !== 'saved') return outcome;
    const { pages: _pages, attempts: _attempts, ...shown } = { pages: 0, attempts: 0, ...outcome };
    return shown;
  };
  // Panels that read at different times, with and without a page limit. Each keeps its threads between worker runs.
  const readers = [undefined, undefined, 1, 2].map(pages => ({ pages, held: heldRoster(), shown: undefined as Outcome | undefined }));
  async function look(reader: typeof readers[number]) {
    const known = reader.shown?.status === 'complete' ? { knownRevision: reader.shown.revision } : {};
    const outcome = await readPages({ ...common, ...cap(reader.pages), ...known, held: reader.held, readPage });
    if (broken) throw broken;
    if (outcome.status !== 'unchanged') reader.shown = outcome;
    assert.deepEqual(roster(reader.shown!), roster(await whole(reader.pages)));
    if (outcome.status === 'saved') seen.saved++;
    if ((outcome.status === 'saved' || outcome.status === 'complete') && outcome.truncated) seen.capped++;
  }
  // A slow link gets one page at a time while the worker goes on committing.
  let release: (() => void) | undefined, paused: (() => void) | undefined, slow: Promise<Outcome> | undefined;
  const slowHeld = heldRoster();
  async function crawl() {
    slow ??= readPages({ ...common, held: slowHeld, readPage: async (input, signal) => {
      await new Promise<void>(resolve => { release = resolve; paused?.(); });
      return readPage(input, signal);
    } });
    const stopped = new Promise<void>(resolve => { paused = resolve; });
    release?.();
    const outcome = await Promise.race([slow, stopped]);
    if (!outcome) return;
    slow = undefined;
    const now = await whole(undefined);
    // Until the worker catches up, pages can disagree about a thread that leaves while they are read. The next read settles it.
    if (outcome.status === 'complete') assert.deepEqual(roster(outcome), roster(now));
    assert.deepEqual(roster(await readPages({ ...common, held: slowHeld, readPage })), roster(now));
  }
  async function check() {
    const outcome = await whole(undefined);
    if (outcome.status === 'complete' || outcome.status === 'saved') {
      const current = new Set(threadKeys(store).map(key => key.slice('thread/'.length))
        .filter(id => outcome.status === 'complete' || world.get(id)!.listed));
      assert.deepEqual(outcome.threads.map(row => row.threadId), [...current]);
      for (const { operations, deliveries } of outcome.threads) {
        for (const { childThreadId } of operations) assert.ok(childThreadId === undefined || current.has(childThreadId));
        for (const { senderThreadId } of deliveries ?? []) assert.ok(current.has(senderThreadId));
      }
    }
    dropped = random(6) === 0;
    if (dropped) {
      const outcome = await readPages({ ...common, held: readers[0]!.held, readPage });
      assert.equal(outcome.status, 'failed');
    }
    dropped = false;
    for (const reader of readers) if (random(3)) {
      // As after a restart of T3, which remembers no answer.
      if (random(8) === 0) reader.held.name = 'forgotten';
      await look(reader);
    }
    if (random(8) === 0) slowHeld.name = 'forgotten';
    await crawl();
  }
  for (let run = 0; run < 4; run++) {
    // The last run finds rows that an older worker saved, and clears them.
    if (run === 3) store.records.set('checkpoint', { ...checkpointOf(store)!, cache: 'older-worker' });
    let quiet = false;
    const clock = manualClock();
    const { sleep } = clock.service;
    // The checks below run inside the worker's reads, so a read deadline must not pass meanwhile.
    clock.service.sleep = duration => Duration.toMillis(duration) >= 10_000 ? Effect.never : sleep(duration);
    await store.run(ids, undefined, {
      clock, wakes: Array.from({ length: 6 }, () => null), live: id => ({ archived: !world.get(id)!.listed }),
      threadSource: id => {
        const source = sourceFor(id, recordsFor(id), !world.get(id)!.listed);
        return { ...source, readWorkspace: Effect.andThen(Effect.promise(async () => { if (!quiet && !random(25)) await check(); }), source.readWorkspace) };
      },
      window: cursor => {
        const from = cursor === undefined || (run === 2 && !random(6)) ? undefined : Number(cursor.slice(1));
        return { cursor: 'c' + events.length, watermark: events.length, completeness: from === undefined ? 'resync-required' : 'complete',
          items: from === undefined ? [] : events.slice(from).map(event => ({ ...changed(event.threadId), membership: event.membership })) };
      },
      onWindow: async () => {
        await check();
        // Some threads return before the worker has saved that they left.
        for (const { threadId } of events.slice(-3)) if (!world.get(threadId)!.listed && random(2)) {
          world.get(threadId)!.listed = true;
          events.push({ threadId, membership: 'present' });
        }
      },
      onReady: async () => { await check(); change(); if (random(2)) await check(); },
    });
    quiet = true;
    change();
  }
  for (const [what, count] of Object.entries(seen)) assert.ok(count > 0, `${what} was never exercised`);
});

test('delegations follow off-page membership without hiding native tasks or the actual request owner', async () => {
  const store = workerStore();
  const ids = ['lead', ...Array.from({ length: 31 }, (_, i) => 'other-' + i), 'reviewer', 'retired'];
  const records = {
    thread: ids.map(id => appThread(id)),
    node: [executionNode('root', 'root_turn', null)],
    subagent: [
      { ...subagentRecord(0, 'running', 'reviewer'), origin: 'app_owned' },
      subagentRecord(1, 'completed', 'retired'), subagentRecord(2, 'running', null),
    ],
    'runtime-request': [{ id: 'approval', nodeId: 'child-0', providerTurnId: null, nativeRequestRef: null,
      kind: 'command', status: 'pending', responseCapability: { type: 'live', providerSessionId: 'session' },
      createdAt: timestamp, resolvedAt: null }],
  };
  await store.run(ids, undefined, { records, onReady: async () => {
    const page = await readSquadPage(store, { countActors: true });
    assert.ok(page.next);
    assert.equal(page.threads.some(row => row.threadId === 'reviewer'), false);
    const lead = page.threads[0];
    assert.equal(lead!.actors.length, 4);
    assert.equal(lead!.operations.length, 2);
    assert.equal(lead!.requests[0]!.implicated!.actorId, '["thread","reviewer"]');
    assert.equal(page.actorCount, ids.length + 1);
    await assert.rejects(readSquadPage(store, {}, key =>
      key === 'thread/reviewer' ? page.revision + 1 : page.revision), { reason: 'conflict' });
    const reviewer = store.records.get('thread/reviewer');
    store.records.delete('thread/reviewer');
    store.records.delete('thread/retired');
    const after = await readSquadPage(store);
    const remaining = after.threads[0];
    assert.deepEqual(remaining!.actors.map(actor => actor.id), ['["thread","lead"]', '["node","lead","child-2"]']);
    assert.deepEqual(remaining!.operations.map(op => op.id), ['["lead","delegate","child-2"]']);
    assert.equal(remaining!.requests[0]!.implicated, null);
    assert.deepEqual(remaining!.requests[0]!.owner, lead!.requests[0]!.owner);
    assert.ok(!remaining!.gaps.some(gap => gap.includes('project membership')));
    store.records.set('thread/reviewer', reviewer!);
    assert.deepEqual((await readSquadPage(store)).threads[0]!.operations, lead!.operations);
  } });
});

/** `lead` delegates to `reviewer` and `writer`. `reviewer` delegates to `worker`, which delegates to `helper`. */
function nestedApproval(initiatorThreadId?: unknown) {
  const child = (id: string, parent: string, taskId: string) => appThread(id, { forkedFrom: { type: 'node', nodeId: taskId },
    lineage: { parentThreadId: parent, relationshipToParent: 'subagent', rootThreadId: 'lead' } });
  return {
    thread: [appThread('lead'), child('reviewer', 'lead', 'child-0'), child('writer', 'lead', 'child-1'),
      child('worker', 'reviewer', 'child-2'), child('helper', 'worker', 'child-3')],
    node: [executionNode('root', 'root_turn', null)],
    subagent: [subagentRecord(0, 'running', 'reviewer'), subagentRecord(1, 'running', 'writer'),
      { ...subagentRecord(2, 'running', 'worker'), threadId: 'reviewer' }, { ...subagentRecord(3, 'running', 'helper'), threadId: 'worker' }],
    'runtime-request': [{ id: 'approval', threadId: 'lead', nodeId: 'child-0', providerTurnId: null, nativeRequestRef: null,
      kind: 'command', status: 'pending', responseCapability: { type: 'live', providerSessionId: 'session' },
      createdAt: timestamp, resolvedAt: null, ...(initiatorThreadId !== undefined && { initiatorThreadId }) }],
  };
}

test('a nested request names the grandchild that asked, even off-page, and keeps its T3 owner', async () => {
  const store = workerStore();
  const others = Array.from({ length: 31 }, (_, i) => 'other-' + i);
  const records = nestedApproval('worker');
  await store.run(['lead', ...others, 'reviewer', 'worker'], undefined, {
    records: { ...records, thread: [...records.thread, ...others.map(id => appThread(id))] }, onReady: async () => {
      const page = await readSquadPage(store);
      assert.equal(page.threads.some(row => row.threadId === 'worker'), false);
      const owner = { environmentId: 'environment', projectId: 'project', threadId: 'lead', requestId: 'approval' };
      const shown = async () => {
        const [request] = (await readSquadPage(store)).threads[0]!.requests;
        assert.deepEqual(request!.owner, owner);
        return request!.implicated;
      };
      assert.deepEqual(await shown(), { actorId: '["thread","worker"]', precision: 'exact' });
      const rest = await readSquadPage(store, { cursor: page.next! });
      const squad = squadForProject('project', [...page.threads, ...rest.threads], false);
      assert.equal(squad.actors.filter(actor => actor.id === squad.requests[0]!.implicated!.actorId).length, 1);
      // The lead's row is older than these departures.
      store.records.delete('thread/worker');
      assert.deepEqual(await shown(), { actorId: '["thread","reviewer"]', precision: 'ancestor' });
      store.records.delete('thread/reviewer');
      assert.equal(await shown(), null);
    } });
});

test('a request names its initiator only when every delegation below its own node is confirmed', async () => {
  const lineage = { parentThreadId: 'reviewer', relationshipToParent: 'subagent', rootThreadId: 'lead' };
  const read = async (initiator: unknown, change: { thread?: Fields; task?: Fields; nodeId?: string; scope?: object; archived?: boolean;
    refuse?: ErrorReason } = {}) => {
    const records = nestedApproval(initiator);
    Object.assign(records.thread.find(({ id }) => id === 'worker')!, change.thread);
    Object.assign(records.subagent[2]!, change.task);
    if (change.nodeId) records['runtime-request'][0]!.nodeId = change.nodeId;
    const sibling = (id: string) => change.refuse && id === 'worker' ? Effect.fail(new FeatureEvidenceError({ reason: change.refuse }))
      : Effect.succeed(sourceFor(id, records, id === 'worker' && change.archived, false, id === 'worker' && change.scope ? { scope: change.scope } : {}));
    const { requests: [request] } = await Effect.runPromise(readThread(sourceFor('lead', records), 'lead', undefined, undefined, sibling));
    assert.equal(request!.owner.threadId, 'lead');
    return request!.implicated;
  };
  const nested = (id: string) => ({ actorId: threadKey(id), precision: 'exact', childThreadId: id, ancestorId: threadKey('reviewer') });
  assert.deepEqual(await read('worker'), nested('worker'));
  assert.deepEqual(await read('helper'), nested('helper'));
  assert.deepEqual(await read('reviewer'), { actorId: threadKey('reviewer'), precision: 'exact' });

  const ancestor = { actorId: threadKey('reviewer'), precision: 'ancestor' };
  for (const [why, initiator, change] of [
    ['older host', undefined], ['null', null], ['malformed', 7], ['blank', ''], ['unknown thread', 'missing'],
    ['the owner itself', 'lead'], ['another branch', 'writer'],
    ['another project', 'worker', { scope: { projectId: 'other' } }], ['another machine', 'worker', { scope: { environmentId: 'other' } }],
    ['refused by T3', 'worker', { refuse: 'invalid-scope' }], ['archived', 'worker', { archived: true }],
    ['moved record', 'worker', { thread: { projectId: 'other' } }],
    ['ordinary fork', 'worker', { thread: { lineage: { ...lineage, relationshipToParent: 'fork' } } }],
    ['no delegation', 'worker', { thread: { forkedFrom: null } }],
    ['parent names another child', 'worker', { task: { childThreadId: 'other' } }],
    ['cycle', 'worker', { thread: { forkedFrom: { type: 'node', nodeId: 'child-3' }, lineage: { ...lineage, parentThreadId: 'helper' } } }],
    ['cycle below', 'helper', { thread: { forkedFrom: { type: 'node', nodeId: 'child-3' }, lineage: { ...lineage, parentThreadId: 'helper' } } }],
  ] as [string, unknown, Parameters<typeof read>[1]?][])
    assert.deepEqual(await read(initiator, change), ancestor, why);
  assert.equal(await read('worker', { nodeId: 'unrecorded' }), null);
  // A failed read is not an answer. The worker keeps the thread as unread and tries again.
  await assert.rejects(read('worker', { refuse: 'unavailable' }), { reason: 'unavailable' });
});

test('an oversized delegation list keeps active children and reports unverified history', async () => {
  const store = workerStore();
  const children = Array.from({ length: 70 }, (_, i) => 'worker-' + (100 + i));
  const ids = ['lead', ...children];
  const records = {
    thread: ids.map(id => appThread(id)),
    node: [executionNode('root', 'root_turn', null)],
    subagent: children.map((id, i) => subagentRecord(i, i === 69 ? 'running' : 'completed', id)),
  };
  await store.run(ids, undefined, { records, onReady: async () => {
    let reads = 0;
    const page = await readSquadPage(store, {}, key => {
      if (key.startsWith('thread/')) reads++;
      return store.commits.length;
    });
    const [lead] = page.threads;
    assert.equal(reads, 64);
    assert.equal(lead!.actors.length, 65);
    assert.equal(lead!.operations[0]!.childThreadId, children.at(-1));
    assert.ok(lead!.actors.some(actor => actor.childThreadId === children.at(-1)));
    assert.match(lead!.gaps.join(' '), /project membership/);
    assert.equal((await readSquadPage(store, { cursor: page.next! })).threads[0]!.threadId, children[0]);
  } });
});

test('a sender read on a newer revision invalidates the entire squad page', async () => {
  const store = workerStore();
  const ids = ['lead', ...Array.from({ length: 31 }, (_, i) => 'other-' + i), 'reviewer'];
  await store.run(ids, undefined, {
    records: { message: [messageReceipt('one'), messageReceipt('two')] },
    onReady: async () => {
      const page = await readSquadPage(store);
      assert.equal(page.threads.some(row => row.threadId === 'reviewer'), false);
      assert.deepEqual(page.threads[0]!.deliveries!.map(row => row.messageId), ['one', 'two']);
      await assert.rejects(readSquadPage(store, {}, key =>
        key === 'thread/reviewer' ? page.revision + 1 : page.revision), { reason: 'conflict' });
    },
  });
});

test('recorded local messages reach the squad only when both owning threads are loaded', async () => {
  const store = workerStore();
  await store.run(['lead', 'reviewer', 'other'], undefined, {
    records: {
      thread: ['lead', 'reviewer', 'other'].map(id => appThread(id)),
      node: [executionNode('root', 'root_turn', null)],
      subagent: [subagentRecord(1, 'running', 'reviewer'), subagentRecord(2, 'running', 'placeholder')],
      message: [
        messageReceipt('mcp-receipt'), messageReceipt('mcp-receipt'),
        messageReceipt('server-receipt', 'lead', { creationSource: 'server' }),
        messageReceipt('other-recipient', 'other'),
        messageReceipt('cross-project', 'lead', { senderThreadId: 'placeholder' }),
        messageReceipt('linked', 'lead', { senderThreadId: undefined, linkedSender: { environmentId: 'peer', threadId: 'reviewer' } }),
        messageReceipt('both-senders', 'lead', { linkedSender: { environmentId: 'environment', threadId: 'reviewer' } }),
        messageReceipt('unknown-sender', 'lead', { senderThreadId: undefined }),
        messageReceipt('self', 'lead', { senderThreadId: 'lead' }),
        messageReceipt('human', 'lead', { createdBy: 'user', creationSource: 'web' }),
        messageReceipt('provider', 'lead', { creationSource: 'provider' }),
        messageReceipt('system', 'lead', { role: 'system', createdBy: 'system', creationSource: 'server' }),
        messageReceipt('assistant', 'lead', { role: 'assistant' }),
        messageReceipt('wrong-recipient', 'lead', { threadId: 'other' }),
        messageReceipt('invalid-time', 'lead', { createdAt: 'not a date' }),
        messageReceipt('collision', 'lead'), messageReceipt('collision', 'lead', { senderThreadId: 'other' }),
        messageReceipt('cross-recipient-collision', 'lead'), messageReceipt('cross-recipient-collision', 'other'),
      ],
    },
    onReady: async () => {
      const { threads } = await readSquadPage(store);
      const lead = threads.find(thread => thread.threadId === 'lead');
      assert.deepEqual(lead!.deliveries!.map(row => row.messageId), [
        'cross-recipient-collision', 'mcp-receipt', 'server-receipt',
      ]);
      assert.match(lead!.gaps.join(' '), /ambiguous senders/);
      assert.match(lead!.gaps.join(' '), /mismatched recipients/);
      assert.match(lead!.gaps.join(' '), /conflicting source identities/);
      assert.match(lead!.gaps.join(' '), /invalid timestamps/);
      assert.match(lead!.gaps.join(' '), /outside the project/);
      const { deliveries, coverage } = squadForProject('project', [...threads, lead!], false);
      assert.deepEqual(deliveries, [
        { messageId: 'mcp-receipt', senderThreadId: 'reviewer', recipientThreadId: 'lead', at: timestamp },
        { messageId: 'other-recipient', senderThreadId: 'reviewer', recipientThreadId: 'other', at: timestamp },
        { messageId: 'server-receipt', senderThreadId: 'reviewer', recipientThreadId: 'lead', at: timestamp },
      ]);
      assert.equal(coverage.actors, 'complete');
      assert.equal(coverage.requests, 'complete');
      const subset = squadForProject('project', [lead!], false);
      assert.ok(subset.actors.some(actor => actor.id === JSON.stringify(['thread', 'reviewer'])));
      assert.equal(subset.deliveries, undefined);
      assert.match(subset.coverage.reasons.join(' '), /both owning threads/);
      assert.ok(!JSON.stringify({ threads, deliveries }).includes('private-message-body'));
      assert.ok(!JSON.stringify([...store.records]).includes('private-message-body'));
    },
  });
});

// T3 lists messages by ID, and gives them random ones. Age and position are unrelated.
function shuffledReceipts(count: number, sender = (index: number) => index % 3 === 0) {
  return Array.from({ length: count }, (_, index) => {
    const row = messageReceipt(createHash('sha256').update('message-' + index).digest('hex').slice(0, 32), 'lead',
      { createdAt: new Date(Date.parse(timestamp) + index * 1000).toISOString() });
    return { index, row: sender(index) ? row : { ...row, message: { ...row.message, role: 'assistant' } } };
  }).sort((a, b) => a.row.id < b.row.id ? -1 : 1);
}
const newestReceipts = (rows: ReturnType<typeof shuffledReceipts>, count: number) => rows.filter(({ row }) => row.message.role === 'user')
  .sort((a, b) => a.index - b.index).slice(-count).map(({ row }) => row.id);
const receiptsOf = (summary: Pick<ThreadSummary, 'deliveries'>) => (summary.deliveries ?? []).map(row => row.messageId);

test('the newest deliveries stay listed however long the thread is', async () => {
  for (const count of [150, 230, 1500]) {
    const rows = shuffledReceipts(count);
    const summary = await Effect.runPromise(readThread(sourceFor('lead',
      { thread: [appThread('lead')], message: rows.map(({ row }) => row) }), 'lead'));
    const listed = receiptsOf(summary);
    assert.ok(listed.length >= 20);
    assert.deepEqual(listed, newestReceipts(rows, listed.length), count + ' messages');
    assert.doesNotMatch(summary.gaps.join(' '), /source history limit/);
  }
});

test('message metadata reads and retained receipts stay bounded by count and UTF-8 bytes', async () => {
  for (const longIds of [false, true]) {
    const queries: Asked[] = [];
    const message = Array.from({ length: longIds ? 250 : 10_050 }, (_, i) => messageReceipt(
      longIds ? '🧪'.repeat(120) + i : String(i), 'lead',
      { createdAt: new Date(Date.parse(timestamp) + i * 1000).toISOString() },
    ));
    const history: ThreadHistory = {};
    const read = () => Effect.runPromise(readThreadOnce(sourceFor('lead', { thread: [appThread('lead')], message },
      false, false, { queries }), ThreadId.make('lead'), undefined, history));
    const summary = await read();
    const pages = queries.filter(query => query.kind === 'message');
    assert.ok(pages.every(query => query.limit === 100));
    assert.equal(pages.length, longIds ? 3 : 100);
    assert.ok(Buffer.byteLength(JSON.stringify({ deliveries: summary.deliveries })) <= 4096);
    if (longIds) {
      assert.equal(summary.deliveries!.at(-1)!.messageId, message.at(-1)!.id);
      assert.ok(summary.deliveries!.length > 0 && summary.deliveries!.length < 32);
    } else {
      assert.equal(summary.deliveries!.length, 32);
      assert.match(summary.gaps.join(' '), /source history limit/);
    }
    assert.match(summary.gaps.join(' '), /thread metadata limit/);
    const again = await read();
    assert.deepEqual([again.deliveries, again.gaps], [summary.deliveries, summary.gaps]);
    assert.equal(queries.filter(query => query.kind === 'message').length, pages.length, 'a scan is reused, even one at the limit');
  }
});

test('a thread reads its messages again only after one arrives', async () => {
  const history: ThreadHistory = {};
  const rows = shuffledReceipts(230).map(({ row }) => row);
  const quiet = rows.find(({ message }) => message.role === 'assistant'), sent = rows.find(({ message }) => message.role === 'user');
  let changes: Change[] = [];
  const event = (entityId: string, eventType = 'message.updated') => { changes = [...changes, { subject: 'thread', eventType, entityId }]; };
  const read = async (message = rows, options = {}) => {
    const queries: Asked[] = [];
    const summary = await Effect.runPromise(readThreadOnce(sourceFor('lead', { thread: [appThread('lead')], message }, false, false,
      { queries, changes, ...options }), ThreadId.make('lead'), undefined, history));
    return { summary, pages: queries.filter(query => query.kind === 'message').length };
  };
  event('lead', 'thread.created');
  const first = await read();
  assert.equal(first.pages, 3);
  event('item', 'turn-item.updated');
  event(quiet!.id);
  const streamed = await read();
  assert.equal(streamed.pages, 0, 'text streaming into a known message cannot change a delivery');
  assert.deepEqual(streamed.summary.deliveries, first.summary.deliveries);
  assert.deepEqual(streamed.summary.gaps, first.summary.gaps);
  event(sent!.id);
  assert.equal((await read()).pages, 3, 'a delivery itself was updated');
  const arrived = messageReceipt('00-arrived', 'lead', { createdAt: '2027-01-01T00:00:00.000Z' });
  event(arrived.id);
  const next = await read([arrived, ...rows]);
  assert.equal(next.pages, 3);
  assert.equal(receiptsOf(next.summary).at(-1), arrived.id);
  // Without a continuous change history, nothing proves that no message arrived.
  event('item', 'turn-item.updated');
  assert.equal((await read([arrived, ...rows], { prunedThroughSequence: changes.length })).pages, 3);
});

test('a message arriving during the scan keeps the thread and the known deliveries, and says so', async () => {
  const rows = shuffledReceipts(230).map(({ row }) => row);
  const records = { thread: [appThread('lead')], message: rows, 'turn-item': [
    { id: 'compaction', type: 'compaction', status: 'completed', updatedAt: timestamp },
  ] };
  const history: ThreadHistory = {};
  const changes = [{ subject: 'thread', eventType: 'thread.created', entityId: 'lead' }];
  const first = await Effect.runPromise(readThread(sourceFor('lead', records, false, false, { changes }), ThreadId.make('lead'), undefined, history));
  assert.deepEqual(first.compaction, { status: 'completed', updatedAt: timestamp });
  changes.push({ subject: 'thread', eventType: 'message.updated', entityId: 'new' });
  for (const options of [{ messageRevision: (cursor: string | undefined) => cursor && 'core:2:2' }, { messageMetadata: 'stale' }] as SourceOptions[]) {
    const summary = await Effect.runPromise(readThread(sourceFor('lead', records, false, false, { changes, ...options }), ThreadId.make('lead'), undefined, history));
    assert.equal(summary.actors.length, 1);
    assert.deepEqual(summary.deliveries, first.deliveries);
    assert.equal(summary.compaction, undefined);
    assert.ok(summary.gaps.includes('The latest compaction status could not be established.'));
    assert.match(summary.gaps.join(' '), /Message receipts changed while they were being read/);
  }
  const settled = await Effect.runPromise(readThread(sourceFor('lead', records, false, false, { changes }), ThreadId.make('lead'), undefined, history));
  assert.deepEqual(settled.compaction, first.compaction);
  assert.doesNotMatch(settled.gaps.join(' '), /changed while/);
  // The interruption can be the archive itself.
  const source = sourceFor('lead', records, false, false, { changes, messageMetadata: 'stale' });
  let reads = 0;
  const readWorkspace = Effect.suspend(() => Effect.map(source.readWorkspace, workspace => ({ ...workspace, threadArchived: ++reads > 2 })));
  await assert.rejects(Effect.runPromise(readThread({ ...source, readWorkspace }, 'lead')), { reason: 'invalid-scope' });
});

test('a scan is repeated whenever nothing proves that no message arrived', async () => {
  const rows = shuffledReceipts(120).map(({ row }) => row);
  const created = { subject: 'thread', eventType: 'thread.created', entityId: 'lead' };
  const quiet = { subject: 'thread', eventType: 'turn-item.updated', entityId: 'item' };
  const pages = async (changes: Change[], options: SourceOptions = {}, through?: number) => {
    const history: ThreadHistory = {}, queries: Asked[] = [];
    const read = (extra: SourceOptions) => Effect.runPromise(readThreadOnce(sourceFor('lead', { thread: [appThread('lead')], message: rows }, false, false, extra),
      ThreadId.make('lead'), undefined, history));
    await read({ changes: [created] });
    if (through !== undefined) history.messages = { ...history.messages!, through };
    await read({ changes: [created, ...changes], queries, ...options });
    return queries.filter(query => query.kind === 'message').length;
  };
  assert.equal(await pages([quiet]), 0);
  assert.equal(await pages([quiet], { changesError: 'unavailable' }), 2, 'the changes could not be read');
  assert.equal(await pages([{ ...quiet, eventType: 'thread.invalidated' }]), 2);
  assert.equal(await pages([{ ...quiet, eventType: 'execution-evidence.invalidated' }]), 2);
  assert.equal(await pages([{ ...quiet, eventType: 'message.updated', entityId: null }]), 2, 'an unnamed message');
  assert.equal(await pages([quiet], {}, 99), 2, 'a scan from a later history than this one');
});

test('a held scan keeps its deliveries and gap without reading messages', async () => {
  const rows = shuffledReceipts(230).map(({ row }) => row);
  const queries: Asked[] = [], history: ThreadHistory = {};
  const read = (options: SourceOptions) => Effect.runPromise(readThread(sourceFor('lead', { thread: [appThread('lead')], message: rows }, false, false,
    { queries, ...options }), ThreadId.make('lead'), undefined, history));
  const cut = await read({ messageRevision: (cursor: string | undefined) => cursor && 'core:2:2' });
  assert.ok(cut.deliveries!.length > 0);
  queries.length = 0;
  history.holdScan = true;
  const held = await read({});
  assert.equal(queries.filter(query => query.kind === 'message').length, 0);
  assert.deepEqual([held.deliveries, held.gaps], [cut.deliveries, cut.gaps]);
  history.holdScan = false;
  assert.doesNotMatch((await read({})).gaps.join(' '), /changed while/);
});

const present = (threadId: string) => ({ sequence: 1, subject: 'thread', eventType: 'turn-item.updated', threadId, membership: 'present' });
const isScan = (query: { kind: string; cursor?: string | undefined }) => query.kind === 'message' && query.cursor === undefined;

test('a cut-short scan is finished later without another event in its thread', async () => {
  const store = workerStore();
  const rows = shuffledReceipts(230).map(({ row }) => row);
  let interrupt = true;
  const threadSource = (id: string, archived: boolean) => sourceFor(id, { message: rows }, archived, false,
    { messageRevision: cursor => { if (!cursor || !interrupt) return undefined; interrupt = false; return 'core:2:2'; } });
  const seen: boolean[] = [];
  let settled = false;
  await store.run(['lead'], undefined, { clock: manualClock(), threadSource, awaitWake: () => !settled, onReady: async () => {
    const { threads: [lead] } = await readSquadPage(store);
    seen.push(/changed while/.test(lead!.gaps.join(' ')));
    settled = !seen.at(-1);
  } });
  assert.deepEqual(seen, [true, false]);
});

// Every thread has a scan of several pages. `cut` decides whether a change interrupts one.
function longThreads(count: number, cut: (id: string) => boolean) {
  const rows = shuffledReceipts(230).map(({ row }) => row);
  const ids = Array.from({ length: count }, (_, index) => 'thread-' + String(index).padStart(3, '0'));
  const scans: string[] = [];
  return { ids, scans, threadSource: (id: string, archived: boolean) => sourceFor(id, { message: rows.map(row => ({ ...row, threadId: id,
    message: { ...row.message, threadId: id } })) }, archived, false, { messageRevision: cursor => {
    if (!cursor) scans.push(id);
    return cursor === '100' && cut(id) ? 'core:2:2' : undefined;
  } }) };
}
const interrupted = (store: Store) => threadKeys(store).filter(key => /changed while/.test(store.records.get(key)!.gaps.join(' ')));

test('no number of cut-short scans stops the worker, and every one is finished', { timeout: 60_000 }, async () => {
  const cut = new Set();
  const { ids, scans, threadSource } = longThreads(150, id => !cut.has(id) && !!cut.add(id));
  const store = workerStore();
  let first, restarts = -1;
  await store.run(ids, undefined, { clock: manualClock(), threadSource,
    onWindow: async cursor => { if (cursor === undefined) restarts++; },
    awaitWake: () => interrupted(store).length > 0,
    onReady: async () => {
      first ??= { rows: threadKeys(store).length, interrupted: interrupted(store).length, scans: scans.length, cursor: checkpointOf(store)!.cursor };
      assert.equal(checkpointOf(store)!.unread, undefined, 'the checkpoint does not grow with cut-short scans');
      assert.equal((await readSquadPage(store)).state, 'ready');
    } });
  assert.deepEqual(first, { rows: 150, interrupted: 150, scans: 150, cursor: 'checkpoint-1' });
  assert.equal(restarts, 0);
  assert.deepEqual(interrupted(store), []);
  assert.equal(scans.length, 300, 'each thread is scanned once more');
});

test('a restart finishes the scans that were cut short, and only those', { timeout: 30_000 }, async () => {
  let cutting = true;
  const { ids, scans, threadSource } = longThreads(100, id => cutting && id < 'thread-070');
  const store = workerStore();
  await store.run(ids, undefined, { threadSource });
  assert.equal(interrupted(store).length, 70);
  cutting = false;
  scans.length = 0;
  await store.run(ids, undefined, { clock: manualClock(), threadSource, awaitWake: () => interrupted(store).length > 0 });
  assert.deepEqual(interrupted(store), []);
  assert.deepEqual([...scans].sort(), ids.slice(0, 70));
});

test('events do not repeat scans early, however many threads are waiting', { timeout: 60_000 }, async () => {
  const { ids, scans, threadSource } = longThreads(150, () => true);
  const store = workerStore();
  let turn = 0;
  await store.run(ids, undefined, { clock: manualClock({ restsMoveTime: false }), threadSource, wakes: [null, null],
    window: cursor => ({ cursor: 'at-' + turn++, completeness: cursor ? 'complete' : 'resync-required', items: ids.map(present) }) });
  assert.equal(turn, 3);
  assert.equal(scans.length, 150);
});

test('an archived or failing thread that owes a scan does not keep the worker busy', async () => {
  for (const gone of [true, false]) {
    const clock = manualClock({ restsMoveTime: false });
    let cutting = true, turn = 0;
    const { ids, threadSource: source } = longThreads(3, () => cutting);
    const reads: string[][] = [];
    const threadSource = (id: string, archived: boolean): Evidence => {
      reads[turn - 1]!.push(id);
      if (cutting) return source(id, archived);
      return gone ? source(id, true)
        : { ...source(id, archived), readWorkspace: Effect.fail(new FeatureEvidenceError({ reason: 'internal' })) };
    };
    const store = workerStore();
    await store.run(ids, undefined, { clock, threadSource, wakes: [null, null, null, null],
      onReady: async () => {
        cutting = false;
        // The scans fall due after the first pass, and the failed reads after the fourth.
        if (turn === 1 || turn === 4) clock.advance(100);
      },
      window: cursor => {
        reads.push([]);
        return { cursor: 'at-' + turn++, completeness: cursor ? 'complete' : 'resync-required', items: [] };
      } });
    // A first scan also asks which threads are running.
    assert.deepEqual(reads, [[...ids, ...ids], ids, [], [], gone ? [] : ids], gone ? 'archived' : 'failing');
    assert.equal(threadKeys(store).length, gone ? 0 : 3);
  }
});

test('retried scans take turns with new activity', { timeout: 60_000 }, async () => {
  const { ids, scans, threadSource } = longThreads(150, () => true);
  const store = workerStore();
  const clock = manualClock();
  const passes: string[][] = [];
  let turn = 0;
  await store.run(ids, undefined, { clock, threadSource, wakes: Array(20).fill(null),
    onReady: async () => {
      passes.push(scans.splice(0));
      // After four passes the first threads fall due again. The others have waited longer.
      if (passes.length === 1) clock.advance(100);
      if (passes.length === 5) clock.advance(200);
    },
    window: cursor => ({ cursor: 'at-' + turn++, completeness: cursor ? 'complete' : 'resync-required', items: [] }) });
  assert.deepEqual(passes.shift(), ids);
  assert.ok(passes.every(pass => pass.length === 8), 'a pass repeats only a few scans');
  assert.deepEqual(passes.flat().slice(0, 150), ids, 'the longest overdue go first');
});

test('events in a busy project do not repeat a cut-short scan before it is due', async () => {
  for (const active of ['lead', 'other']) {
    const store = workerStore();
    const clock = manualClock({ restsMoveTime: false });
    const rows = shuffledReceipts(230).map(({ row }) => row);
    const scannedAt: number[] = [], readAt: number[] = [];
    const threadSource = (id: string, archived: boolean): Evidence => {
      if (id !== 'lead') return sourceFor(id, { message: rows }, archived);
      readAt.push(clock.now());
      return sourceFor(id, { message: rows }, archived, false,
        { messageRevision: cursor => { if (cursor) return 'core:2:2'; scannedAt.push(clock.now()); } });
    };
    let turn = 0;
    await store.run(['lead', 'other'], undefined, { clock, threadSource, wakes: Array(40).fill(null),
      onReady: async () => clock.advance(10),
      window: cursor => ({ cursor: 'at-' + turn++, completeness: cursor ? 'complete' : 'resync-required', items: [present(active)] }) });
    assert.equal(turn, 41);
    assert.deepEqual(scannedAt, [0, 100, 300], 'the wait doubles from 100 ms');
    // A first scan also asks whether the thread is running.
    if (active === 'other') assert.deepEqual(readAt, [0, ...scannedAt], 'events of another thread do not repeat the read');
    else assert.equal(readAt.length, 42, 'its own events still refresh the thread');
  }
});

test('a thread that fails again after recovering is marked again', async () => {
  const store = workerStore();
  const rows = shuffledReceipts(230).map(({ row }) => row);
  const steps = ['interrupted', 'failed', 'held', 'failed'];
  let turn = 0;
  const threadSource = (id: string, archived: boolean): Evidence => {
    const source = sourceFor(id, { message: rows }, archived, false, { messageRevision: cursor => cursor && 'core:2:2' });
    return steps[turn - 1] === 'failed' ? { ...source, readWorkspace: Effect.fail(new FeatureEvidenceError({ reason: 'internal' })) } : source;
  };
  const marked: boolean[] = [];
  await store.run(['lead'], undefined, { clock: manualClock(), threadSource, wakes: [null, null, null],
    window: cursor => ({ cursor: 'at-' + turn++, completeness: cursor ? 'complete' : 'resync-required', items: [present('lead')] }),
    onReady: async () => { marked.push(/could not be read/.test(JSON.stringify(store.records.get('thread/lead')))); } });
  assert.deepEqual(marked, [false, true, false, true]);
});

test('scans of many active threads are all reused', async () => {
  const store = workerStore();
  const rows = shuffledReceipts(20).map(({ row }) => row);
  const ids = Array.from({ length: 20 }, (_, index) => 'thread-' + index);
  const queries: Asked[] = [];
  const threadSource = (id: string, archived: boolean) => sourceFor(id, { message: rows.map(row => ({ ...row, threadId: id,
    message: { ...row.message, threadId: id } })) }, archived, false, { queries });
  await store.run(ids, undefined, { threadSource, wakes: [null, null],
    window: cursor => ({ cursor: (cursor ?? '') + '+', completeness: cursor ? 'complete' : 'resync-required', items: ids.map(present) }) });
  assert.equal(queries.filter(isScan).length, ids.length);
});

test('missing receipts make only the deliveries partial', async () => {
  const read = (message: object[]) => Effect.runPromise(readThread(sourceFor('lead', { thread: [appThread('lead')], message }), 'lead'));
  const complete = squadForProject('project', [await read([])], false).coverage;
  assert.equal(complete.deliveries, 'complete');
  const { coverage } = squadForProject('project', [await read(shuffledReceipts(230).map(({ row }) => row))], false);
  assert.deepEqual([coverage.actors, coverage.requests, coverage.deliveries], ['complete', 'complete', 'partial']);
  assert.equal(squadForProject('project', [], false, undefined, undefined, true).coverage.deliveries, 'partial');
});

test('message receipts yield the storage budget to active delegates and pending requests', async () => {
  const store = workerStore();
  const records = {
    thread: ['lead', 'reviewer'].map(id => appThread(id)),
    subagent: Array.from({ length: 30 }, (_, i) => subagentRecord(i, 'running', null)),
    node: [executionNode('root', 'root_turn', null)],
    message: Array.from({ length: 40 }, (_, i) => messageReceipt('receipt-' + i)),
    'turn-item': Array.from({ length: 120 }, (_, i) => fileItem('edit-' + i, 'root', {
      fileName: 'src/' + '🧪'.repeat(120) + i + '.ts',
    })),
    'runtime-request': [{ id: 'approval', nodeId: 'child-29', providerTurnId: null, nativeRequestRef: null,
      kind: 'command', status: 'pending', responseCapability: { type: 'live', providerSessionId: 'session' },
      createdAt: timestamp, resolvedAt: null }],
  };
  await store.run(['lead', 'reviewer'], undefined, {
    records,
    onReady: async () => {
      const { threads } = await readSquadPage(store);
      const summary = threads.find(thread => thread.threadId === 'lead');
      assert.ok(Buffer.byteLength(JSON.stringify(store.records.get('thread/lead'))) <= 48000);
      assert.match(summary!.gaps.join(' '), /Message receipts exceeded the thread display budget/);
      assert.equal(summary!.deliveries, undefined);
      assert.equal(summary!.actors.filter(actor => actor.status === 'running').length, 30);
      assert.equal(summary!.operations.filter(op => op.kind === 'subagent').length, 30);
      assert.equal(summary!.requests[0]!.owner.requestId, 'approval');
      assert.ok(summary!.actors.some(actor => actor.id === summary!.requests[0]!.implicated!.actorId));
      assert.ok(summary!.actors[0]!.files!.length > 0);
    },
  });
});

test('a request keeps its T3 owner when the display budget removes its implicated actor', async () => {
  const store = workerStore();
  const children = Array.from({ length: 190 }, (_, i) => subagentRecord(i, 'running', null));
  const records = {
    thread: [appThread('lead')],
    node: [executionNode('root', 'root_turn', null)],
    subagent: children,
    'runtime-request': [children[0]!, children.at(-1)!].map(({ id }) => ({
      id: 'approval-' + id, nodeId: id, providerTurnId: null, nativeRequestRef: null,
      kind: 'command', status: 'pending', responseCapability: { type: 'live', providerSessionId: 'session' },
      createdAt: timestamp, resolvedAt: null,
    })),
  };
  await store.run(['lead'], undefined, { records, onReady: async () => {
    const [lead] = (await readSquadPage(store)).threads;
    assert.match(lead!.gaps.join(' '), /display budget/);
    assert.ok(lead!.actors.some(actor => actor.id === lead!.requests[0]!.implicated!.actorId));
    assert.equal(lead!.requests[1]!.implicated, null);
    assert.deepEqual(lead!.requests[1]!.owner, {
      environmentId: 'environment', projectId: 'project', threadId: 'lead', requestId: 'approval-child-189',
    });
  } });
});

test('rebuilds pre-attestation rosters with one checkout read per admitted thread', async () => {
  const store = workerStore();
  const admitted = Array.from({ length: 65 }, (_, index) => 'thread-' + index);
  const ids = [...admitted, 'archived', 'foreign', 'no-checkout'];
  const digest = 'a'.repeat(64);
  const attestations: string[] = [];
  store.records.set('checkpoint', { type: 'checkpoint', cache: 'workspace-16', cursor: 'old-cursor' } as unknown as Stored);
  store.records.set('thread/retired', { type: 'thread', threadId: 'retired', revision: 'old',
    actors: [], operations: [], requests: [], gaps: [] });
  await store.run(ids, undefined, {
    archived: ['archived'],
    threadSource: (id, archived) => {
      const source = sourceFor(id, {}, archived, false, {
        scope: id === 'foreign' ? { projectId: 'other' } : {},
      });
      return {
        ...source,
        readWorkspace: id === 'no-checkout'
          ? source.readWorkspace.pipe(Effect.map(workspace => ({ ...workspace, cwd: '' })))
          : source.readWorkspace,
        readCheckoutIdentity: (revision) => Effect.sync(() => {
          assert.equal(revision, 'core:2:1');
          attestations.push(id);
          return { digest, binding: 'b'.repeat(64) };
        }),
      };
    },
  });
  assert.deepEqual(store.cursors, [undefined]);
  assert.deepEqual(attestations.sort(), admitted.sort());
  for (const id of admitted) {
    const actor = store.records.get('thread/' + id)!.actors[0];
    assert.equal(actor!.checkout!.digest, digest);
    assert.equal(actor!.files, undefined);
  }
  for (const id of ['retired', 'archived', 'foreign']) assert.equal(store.records.has('thread/' + id), false);
  assert.equal(store.records.get('thread/no-checkout')!.actors[0]!.checkout, undefined);
});

test('a changed worker cache refreshes version 8 summaries with recorded message receipts', async () => {
  const store = workerStore();
  const old = {
    type: 'thread', threadId: 'lead', revision: 'before', actors: [{ id: 'old', name: 'Old', provider: 'codex',
      parentId: null, link: 'root', status: null, startedAt: null, endedAt: null }],
    operations: [], requests: [], gaps: ['Some tool observations had no known actor.'],
  };
  assert.deepEqual(Schema.decodeUnknownSync(ThreadSummary)(old), old);
  store.records.set('thread/lead', old! as unknown as Stored);
  store.records.set('checkpoint', { type: 'checkpoint', cache: 'workspace-8', cursor: 'old-cursor' } as unknown as Stored);
  const thread = [appThread('lead', { issues: [issueLink()] })];
  const node = [executionNode('root', 'root_turn', null), executionNode('exact', 'tool_call', 'root')]
    .map(row => ({ ...row, status: 'completed' }));
  const command = { type: 'command_execution', exitCode: 0 };
  await store.run(['lead'], undefined, { records: { thread, node, message: [messageReceipt('mcp-receipt')], 'turn-item': [
    fileItem('preparation', 'root', { ...command, input: 'Preparing workspace' }),
    fileItem('agent-command', 'exact', { ...command, input: 'node -e 1' }),
  ] } });
  assert.deepEqual(store.cursors, [undefined]);
  const rebuilt = store.records.get('thread/lead');
  assert.equal(rebuilt!.actors[0]!.work![0]!.key, 'ENG-123');
  assert.deepEqual(rebuilt!.gaps, []);
  assert.deepEqual(rebuilt!.actors[0]!.tools!.map(tool => tool.kind), ['command']);
  assert.deepEqual(rebuilt!.deliveries, [
    { messageId: 'mcp-receipt', senderThreadId: 'reviewer', recipientThreadId: 'lead', at: timestamp },
  ]);
  assert.equal(store.records.get('checkpoint')!.cache, `workspace-${worker.version}`);
});

test('a thread change replaces saved work and checkout metadata', async () => {
  const store = workerStore();
  const thread = [appThread('lead', { branch: 'main', pullRequests: [prLink(123)], issues: [issueLink()] })];
  await store.run(['lead'], undefined, { records: { thread } });
  const initial = store.records.get('thread/lead')!.actors[0];
  assert.equal(initial!.work!.length, 2);
  const changed = [appThread('lead', {
    branch: 'next', worktreePath: '/fixtures/secret-next-parent/next', pullRequests: [], issues: [],
  })];
  await store.run(['lead'], undefined, {
    records: { thread: changed },
    changes: [{ sequence: 1, subject: 'thread', eventType: 'thread.metadata-updated', threadId: 'lead', membership: 'present' }],
    onReady: async () => {
      const { threads } = await readSquadPage(store);
      const changedActor = squadForProject('project', threads, false).actors[0]!;
      assert.equal(changedActor!.work, undefined);
      assert.equal(changedActor!.checkout!.name, 'next');
      assert.equal(changedActor!.checkout!.branch, 'next');
      assert.notEqual(changedActor!.checkout!.id, initial!.checkout!.id);
    },
  });
});

test('published replay retains historical observations without assigning them to a moved checkout', async () => {
  const store = workerStore();
  const change = (eventType: string, entityId: string | null) => ({ subject: 'thread', eventType, entityId });
  const oldItems = [fileItem('old-file', 'old-root'), fileItem('old-test', 'old-tool', {
    type: 'command_execution', input: 'pnpm test', exitCode: 0,
  })];
  const oldRun = oldItems[0]!.runId!;
  const original = [executionNode('old-root', 'root_turn', null), executionNode('old-tool', 'tool_call', 'old-root')]
    .map(row => ({ ...row, rootNodeId: 'old-root', status: 'completed' }));
  const before = [change('thread.created', 'lead'), change('run.created', oldRun),
    ...oldItems.map(({ id }) => change('turn-item.updated', id))];
  const project = async () => {
    const { threads } = await readSquadPage(store);
    return squadForProject('project', threads, false);
  };
  let first;
  await store.run(['lead'], undefined, {
    records: { thread: [appThread('lead')], node: original, 'turn-item': oldItems },
    source: { checkoutChanges: before },
    onReady: async () => { [first] = (await project()).actors; },
  });
  assert.equal(first!.files[0].checkoutId, first!.checkout.id);
  assert.equal(first!.tools[0].checkoutId, first!.checkout.id);

  const current = [executionNode('new-root', 'root_turn', null), executionNode('new-tool', 'tool_call', 'new-root')]
    .map(row => ({ ...row, rootNodeId: 'new-root', runId: 'new-run', status: 'completed' }));
  const newItems = [fileItem('new-file', 'new-root', { runId: 'new-run' }),
    fileItem('new-test', 'new-tool', { type: 'command_execution', input: 'pnpm test', runId: 'new-run' })];
  const checkoutChanges = [...before, change('thread.metadata-updated', 'lead'), change('run.created', 'new-run'),
    ...newItems.map(({ id }) => change('turn-item.updated', id))];
  const records = { thread: [appThread('lead', { worktreePath: '/fixtures/second' })],
    node: [...original, ...current], 'turn-item': [...oldItems, ...newItems] };
  let moved: Awaited<ReturnType<typeof project>> | undefined;
  await store.run(['lead'], undefined, { records, source: { checkoutChanges },
    changes: [{ ...checkoutChanges.at(-1), sequence: 8, threadId: 'lead', membership: 'present' }],
    onReady: async () => { moved = await project(); },
  });
  const { actors: [second], coverage } = moved!;
    assert.ok(second?.checkout);
  assert.notEqual(second.checkout.id, first!.checkout.id);
  for (const [prior, observed] of [[first!.files, second.files], [first!.tools, second.tools]] as unknown as [Placed[], Placed[]][]) {
    assert.deepEqual(observed.find(row => row.id === prior[0]!.id), { ...prior[0]!, checkoutId: null });
    assert.equal(observed.find(row => row.id !== prior[0]!.id)!.checkoutId, second.checkout!.id);
  }
  assert.match(coverage.reasons.join(' '), /checkout.*could not be verified/i);

  const pruned = await Effect.runPromise(readThread(sourceFor('lead', records, false, false,
    { checkoutChanges, prunedThroughSequence: 2 }), 'lead'));
  assert.ok([...pruned.actors[0]!.files!, ...pruned.actors[0]!.tools!].every(row => row.checkoutId === null));
});

test('earlier work names another provider only from a run record that still owns its root', async () => {
  const change = (eventType: string, entityId: string | null) => ({ subject: 'thread', eventType, entityId });
  const run = (id: string, providerInstanceId: string, rootNodeId: string, fields = {}) => ({
    id, threadId: 'lead', ordinal: 1, providerInstanceId, modelSelection: { instanceId: providerInstanceId, model: 'fixture' },
    providerThreadId: null, userMessageId: 'message-' + id, rootNodeId, activeAttemptId: null, status: 'completed',
    requestedAt: timestamp, startedAt: timestamp, completedAt: timestamp, checkpointId: null, contextHandoffId: null, ...fields,
  });
  const work = ['old', 'replaced', 'missing', 'foreign', 'late', 'new'];
  const node = work.flatMap(name => [executionNode(name + '-root', 'root_turn', null),
    executionNode(name + '-tool', 'tool_call', name + '-root')]
    .map(row => ({ ...row, rootNodeId: name + '-root', runId: name, status: 'completed' })));
  const items = work.flatMap(name => [
    fileItem(name + '-file', name + '-root', { runId: name, fileName: `src/${name}.ts` }),
    fileItem(name + '-test', name + '-tool', { runId: name, type: 'command_execution', input: 'pnpm test', exitCode: 0 }),
  ]);
  const checkpoint = fileItem('checkpoint', 'old-root', { runId: 'old', type: 'checkpoint', checkpointId: 'checkpoint',
    scopeId: 'scope', files: [{ path: 'src/checkpoint.ts', kind: 'modified', additions: 1, deletions: 0 }] });
  const records = { thread: [appThread('lead', { providerInstanceId: 'claude' })], node, 'turn-item': [...items, checkpoint],
    run: [run('old', 'codex', 'old-root'), run('replaced', 'cursor', 'next-root'),
      run('foreign', 'codex', 'foreign-root'), run('late', 'codex', 'late-root'), run('new', 'claude', 'new-root')] };
  const updated = (name: string) => [change('turn-item.updated', name + '-file'), change('turn-item.updated', name + '-test')];
  const recorded = (name: string) => [change('run.created', name), ...updated(name)];
  // The user can pick another provider while a run continues, and T3 can update an earlier edit after the switch.
  const history = [change('thread.created', 'lead'), ...work.slice(0, -2).flatMap(recorded),
    change('turn-item.updated', 'checkpoint'), change('run.created', 'late'), change('thread.provider-switched', 'lead'),
    ...updated('late'), ...updated('old'), ...recorded('new')];
  const read = async (options: SourceOptions, state = records) => {
    const summary = await Effect.runPromise(readThread(sourceFor('lead', state, false, false, {
      replaceRecord: (kind, row) => kind === 'run' && row.id === 'foreign' ? { ...row, threadId: 'other' } : row, ...options,
    }), 'lead'));
    // The provider must survive the saved row and the merged roster.
    const saved = Schema.decodeUnknownSync(ThreadSummary)(JSON.parse(JSON.stringify(Schema.encodeSync(ThreadSummary)(summary))));
    const [actor] = squadForProject('project', [saved], false).actors;
    assert.equal(actor!.tools!.length, work.length);
    const named = (row: { provider?: string | null }) => Object.hasOwn(row, 'provider') ? row.provider : 'current';
    const files = Object.fromEntries(actor!.files!.map(row => [row.path.slice(4, -3), named(row)]));
    assert.equal(files.checkpoint, 'current', 'A checkpoint names no writer');
    delete files.checkpoint;
    assert.deepEqual(actor!.tools!.map(named).map(String).sort(), Object.values(files).map(String).sort());
    return files;
  };

  const expected = { old: 'codex', replaced: null, missing: null, foreign: null, late: 'codex', new: 'current' };
  assert.deepEqual(await read({ checkoutChanges: history }), expected);
  // T3 keeps run records after it prunes their events, so recovery loses no attribution.
  assert.deepEqual(await read({ changes: history, prunedThroughSequence: history.length - 1 }), expected);
  assert.deepEqual(await read({ changesError: 'unavailable' }), expected);
  // A coalesced change can hide a switch.
  assert.deepEqual(await read({ checkoutChanges: history.map(row => row.eventType === 'thread.provider-switched'
    ? change('execution-evidence.invalidated', null) : row) }), expected);

  // With no switch in a complete history, no run record is read.
  const reads: Read[] = [];
  const unchanged = history.filter(row => row.eventType !== 'thread.provider-switched');
  const files = await read({ checkoutChanges: unchanged, reads }, { ...records, run: [] });
  assert.deepEqual(new Set(Object.values(files)), new Set(['current']));
  assert.ok(!reads.some(row => row.kind === 'run'));
});

test('a delegated thread that changed provider keeps its new work apart from the work it was delegated', async () => {
  const change = (eventType: string, entityId: string | null) => ({ subject: 'thread', eventType, entityId });
  const root = (name: string) => ({ ...executionNode(name + '-root', 'root_turn', null), rootNodeId: name + '-root',
    runId: name, threadId: 'child' });
  const edit = (name: string) => fileItem(name, name + '-root', { threadId: 'child', runId: name, fileName: `src/${name}.ts` });
  const child = await Effect.runPromise(readThread(sourceFor('child', {
    thread: [appThread('child', { providerInstanceId: 'claude' })],
    node: ['before', 'after'].map(root), 'turn-item': ['before', 'after'].map(edit),
    run: [{ id: 'before', threadId: 'child', ordinal: 1, providerInstanceId: 'codex',
      modelSelection: { instanceId: 'codex', model: 'fixture' }, providerThreadId: null, userMessageId: 'message',
      rootNodeId: 'before-root', activeAttemptId: null, status: 'completed', requestedAt: timestamp, startedAt: timestamp,
      completedAt: timestamp, checkpointId: null, contextHandoffId: null }],
  }, false, false, { checkoutChanges: [change('thread.created', 'child'),
    change('run.created', 'before'), change('turn-item.updated', 'before'), change('thread.provider-switched', 'child'),
    change('run.created', 'after'), change('turn-item.updated', 'after')] }), 'child'));
  // T3 leaves the delegation's own record on the provider that first took it.
  const parent = await Effect.runPromise(readThread(sourceFor('lead', {
    thread: [appThread('lead')], subagent: [subagentRecord(1, 'completed', 'child')],
    node: [executionNode('root', 'root_turn', null)],
    'turn-item': [fileItem('delegated', 'child-1', { fileName: 'src/delegated.ts' })],
  }), 'lead'));
  const shown = (threads: ThreadSummary[]) => squadForProject('project', threads, false).actors.find(row => row.id === child.actors[0]!.id)!;
  for (const threads of [[parent, child], [child, parent]]) {
    const { provider, files } = shown(threads);
    assert.equal(provider, 'claude');
    assert.deepEqual(Object.fromEntries(files!.map(row => [row.path, Object.hasOwn(row, 'provider') ? row.provider : 'current'])),
      { 'src/after.ts': 'current', 'src/before.ts': 'codex', 'src/delegated.ts': 'codex' });
  }
  const alone = shown([parent]);
  assert.equal(alone!.provider, 'codex');
  assert.ok(!Object.hasOwn(alone!.files![0]!, 'provider'));
});

test('an upgrade rebuilds rows that credited earlier work to the current provider', async () => {
  const store = workerStore();
  const records = { thread: [appThread('lead', { providerInstanceId: 'claude' })],
    node: [{ ...executionNode('root', 'root_turn', null), status: 'completed' }], 'turn-item': [fileItem('edit', 'root')],
    run: [{ id: 'run', threadId: 'lead', ordinal: 1, providerInstanceId: 'codex',
      modelSelection: { instanceId: 'codex', model: 'fixture' }, providerThreadId: null, userMessageId: 'message',
      rootNodeId: 'root', activeAttemptId: null, status: 'completed', requestedAt: timestamp, startedAt: timestamp,
      completedAt: timestamp, checkpointId: null, contextHandoffId: null }] };
  const change = (eventType: string, entityId: string | null) => ({ subject: 'thread', eventType, entityId });
  const source = { checkoutChanges: [change('thread.created', 'lead'), change('run.created', 'run'),
    change('turn-item.updated', 'edit'), change('thread.provider-switched', 'lead')] };
  await store.run(['lead'], undefined, { records, source });
  const rebuilt = store.records.get('thread/lead');
  assert.equal(rebuilt!.actors[0]!.files![0]!.provider, 'codex');

  const { provider: _provider, ...unattributed } = rebuilt!.actors[0]!.files![0]!;
  store.records.set('thread/lead', { ...rebuilt, actors: [{ ...rebuilt!.actors[0], files: [unattributed] }] } as unknown as Stored);
  const { rowFormat: _format, ...checkpoint } = checkpointOf(store)!;
  store.records.set('checkpoint', checkpoint);
  await store.run(['lead'], undefined, { records, source });
  assert.equal(store.cursors.at(-1), undefined, 'The saved cursor would skip the unchanged thread');
  assert.deepEqual(store.records.get('thread/lead'), rebuilt);
  assert.equal(checkpointOf(store)!.lastReplayGap, undefined);
});

test('a restart on the same account credits only work that a record can still place', async () => {
  const change = (eventType: string, entityId: string | null) => ({ subject: 'thread', eventType, entityId });
  const records = { thread: [appThread('lead')],
    node: ['old', 'new'].map(name => ({ ...executionNode(name + '-root', 'root_turn', null), rootNodeId: name + '-root' })),
    'turn-item': ['old', 'new'].map(name => fileItem(name, name + '-root', { fileName: `src/${name}.ts` })),
    run: [{ id: 'run', threadId: 'lead', ordinal: 1, providerInstanceId: 'codex',
      modelSelection: { instanceId: 'codex', model: 'fixture' }, providerThreadId: null, userMessageId: 'message',
      rootNodeId: 'new-root', activeAttemptId: null, status: 'completed', requestedAt: timestamp, startedAt: timestamp,
      completedAt: timestamp, checkpointId: null, contextHandoffId: null }] };
  const changes = [change('thread.created', 'lead'), change('run.created', 'run'),
    change('turn-item.updated', 'old'), change('turn-item.updated', 'new')];
  const read = async (options: SourceOptions) => {
    const { actors: [actor] } = await Effect.runPromise(readThread(sourceFor('lead', records, false, false, options), 'lead'));
    const files = actor!.files!;
    return Object.fromEntries(files.map(row => [row.path, row.provider]));
  };
  assert.deepEqual(await read({ changes }), { 'src/old.ts': undefined, 'src/new.ts': undefined });
  // The run no longer names the replaced attempt, so nothing shows that both attempts used one account.
  assert.deepEqual(await read({ changes, prunedThroughSequence: changes.length - 1 }),
    { 'src/old.ts': null, 'src/new.ts': undefined });
});

test('a native subagent without runs takes its provider only from the delegation that created it', async () => {
  const later = '2026-12-11T01:00:00.000Z';
  const change = (eventType: string, entityId: string | null) => ({ subject: 'thread', eventType, entityId });
  const child = appThread('child', { forkedFrom: { type: 'node', nodeId: 'child-1' },
    lineage: { parentThreadId: 'lead', relationshipToParent: 'subagent', rootThreadId: 'lead' } });
  const own = { threadId: 'child', runId: null };
  const node = [{ ...executionNode('child-root', 'root_turn', null), ...own, rootNodeId: 'child-root' },
    { ...executionNode('child-tool', 'tool_call', 'child-root'), ...own, rootNodeId: 'child-root', status: 'completed' }];
  const items = [fileItem('early', 'child-root', { ...own, fileName: 'src/early.ts' }),
    fileItem('late', 'child-root', { ...own, fileName: 'src/late.ts', startedAt: later, completedAt: later, updatedAt: later }),
    fileItem('check', 'child-tool', { ...own, type: 'command_execution', input: 'pnpm test', exitCode: 0,
      startedAt: later, completedAt: later, updatedAt: later })];
  const changes = [change('thread.created', 'child'), ...items.map(({ id }) => change('turn-item.updated', id))];
  const pruned = { changes, prunedThroughSequence: changes.length - 1 };
  const read = async (task: object | null | undefined, options: SourceOptions = pruned, thread: object = child, reader?: () => Effect.Effect<Evidence, FeatureEvidenceError>) => {
    const parent = (id: string) => {
      assert.equal(id, 'lead');
      return Effect.succeed(sourceFor(id, { thread: [appThread('lead')], subagent: task ? [task] : [] }));
    };
    const { actors: [actor] } = await Effect.runPromise(readThread(
      sourceFor('child', { thread: [thread], node, 'turn-item': items }, false, false, options),
      'child', undefined, undefined, reader ?? parent));
    const files = Object.fromEntries(actor!.files!.map(row => [row.path, row.provider]));
    assert.equal(actor!.tools![0]!.provider, files['src/late.ts']);
    return [files['src/early.ts'], files['src/late.ts']];
  };
  const task = subagentRecord(1, 'completed', 'child');

  // A restart of the parent keeps the delegation. Neither record needs a run.
  assert.deepEqual(await read(task), [undefined, undefined]);
  assert.deepEqual(await read({ ...task, runId: null }), [undefined, undefined]);
  assert.deepEqual(await read(task, pruned, { ...child, providerInstanceId: 'claude' }), ['codex', 'codex']);

  // Resuming replaces the start time, and another account also replaces the provider. The child thread records neither.
  const resumed = { ...task, startedAt: later, completedAt: later, updatedAt: later };
  for (const options of [pruned, { changes }]) {
    assert.deepEqual(await read(resumed, options), [null, undefined]);
    assert.deepEqual(await read({ ...resumed, providerInstanceId: 'codex_shadow' }, options), [null, 'codex_shadow']);
  }

  for (const unproven of [undefined, { ...task, childThreadId: 'other' }, { ...task, childThreadId: null },
    { ...task, startedAt: null }, { ...task, origin: 'app_owned' }])
    assert.deepEqual(await read(unproven), [null, null]);
  const refuse = (reason: ErrorReason) => () => Effect.fail(new FeatureEvidenceError({ reason }));
  assert.deepEqual(await read(task, pruned, child, refuse('invalid-scope')), [null, null]);
  // A failed read is not an answer. The worker keeps the thread as unread and tries again.
  await assert.rejects(read(task, pruned, child, refuse('unavailable')), { reason: 'unavailable' });
});

test('an attribution upgrade keeps the replay boundary', async () => {
  const gap = { afterSequence: 3, throughSequence: 7 };
  for (const [watermark, expected] of [[9, gap], [12, { afterSequence: 9, throughSequence: 12 }]] as const) {
    const store = workerStore();
    const window = (through: number) => (): Window => ({ cursor: 'checkpoint-' + through, watermark: through, completeness: 'resync-required', items: [] });
    await store.run(['one'], undefined, { window: window(9) });
    const { rowFormat, rebuiltAt: _before, ...checkpoint } = checkpointOf(store)!;
    store.records.set('checkpoint', { ...checkpoint, lastReplayGap: gap });
    await store.run(['one'], undefined, { window: window(watermark) });
    assert.equal(store.cursors.at(-1), undefined);
    const { rebuiltAt, ...rebuilt } = checkpointOf(store)!;
    assert.deepEqual(rebuilt, { ...checkpoint, rowFormat, cursor: 'checkpoint-' + watermark, watermark, lastReplayGap: expected });
    assert.equal(typeof rebuiltAt, 'number');
  }
});

test('a row that an attribution upgrade cannot read again names no provider for its own work', async () => {
  const store = workerStore();
  const records = { thread: [appThread('lead', { providerInstanceId: 'claude' })],
    node: [executionNode('root', 'root_turn', null), { ...executionNode('tool', 'tool_call', 'root'), status: 'completed' }],
    subagent: [subagentRecord(1, 'completed', null)],
    'turn-item': [fileItem('edit', 'root'), fileItem('declined', 'root', { toolNonExecutionKind: 'declined' }),
      fileItem('test', 'tool', { type: 'command_execution', input: 'pnpm test', exitCode: 0 }),
      fileItem('delegated', 'child-1', { fileName: 'src/delegated.ts' }),
      fileItem('checkpoint', 'root', { type: 'checkpoint', checkpointId: 'checkpoint', scopeId: 'scope',
        files: [{ path: 'src/index.ts', kind: 'modified', additions: 1, deletions: 0 }] })] };
  await store.run(['lead'], undefined, { records });
  const before = store.records.get('thread/lead');
  assert.doesNotMatch(JSON.stringify(before!.actors[0]!.files), /"provider"/);
  const { rowFormat: _format, ...checkpoint } = checkpointOf(store)!;
  store.records.set('checkpoint', checkpoint);
  const threadSource = (id: string): Evidence => ({ ...sourceFor(id, records), readWorkspace: Effect.fail(new FeatureEvidenceError({ reason: 'internal' })) });
  await store.run(['lead'], undefined, { threadSource });
  const [lead, delegate] = store.records.get('thread/lead')!.actors;
  assert.match(store.records.get('thread/lead')!.gaps.join(' '), /could not be read/);
  assert.deepEqual(lead!.files!.map(row => [row.kind, row.provider]).sort(), [['checkpoint', undefined], ['file_change', null]]);
  assert.deepEqual([...lead!.refusals!, ...lead!.tools!].map(row => row.provider), [null, null]);
  // The delegation itself names the provider for this work.
  assert.deepEqual(delegate, before!.actors[1]);
  assert.deepEqual(checkpointOf(store)!.unread, ['lead']);
});

test('an interrupted attribution upgrade starts over instead of trusting its older rows', async () => {
  const store = workerStore();
  const ids = Array.from({ length: 130 }, (_, i) => 'thread-' + i);
  await store.run(ids);
  const { rowFormat, rebuiltAt: _before, ...checkpoint } = checkpointOf(store)!;
  store.records.set('checkpoint', checkpoint);
  await store.run(ids, store.commits.length + 1);
  assert.equal(checkpointOf(store)!.cursor, null);
  assert.equal(checkpointOf(store)!.rowFormat, undefined);
  assert.equal(checkpointOf(store)!.watermark, checkpoint.watermark);
  await store.run(ids);
  const { rebuiltAt, ...rebuilt } = checkpointOf(store)!;
  assert.deepEqual(rebuilt, { ...checkpoint, rowFormat });
  assert.equal(typeof rebuiltAt, 'number');
});

test('turn-item replay deduplicates page overlap and reports a missing continuation', async () => {
  const reads: Read[] = [];
  const records = { thread: [appThread('lead')], node: [executionNode('root', 'root_turn', null)],
    'turn-item': [fileItem('first', 'root', { fileName: 'first.ts' }),
      fileItem('second', 'root', { fileName: 'second.ts' })] };
  let first: Page['items'][number] | undefined;
  const read = (lastPage: (page: Page) => Page) => Effect.runPromise(readThreadOnce(sourceFor('lead', records, false, false, {
    reads,
    queryPage: ({ turnItemFilter, cursor }, page): Page => {
      if (turnItemFilter !== 'file-changes') return page;
      if (cursor === undefined) {
        [first] = page.items;
        return { ...page, items: [first!], nextCursor: '1', completeness: 'more' };
      }
      return lastPage(page);
    },
  }), ThreadId.make('lead')));
  const overlapping = await read((page: Page) => ({ ...page, items: [first!, ...page.items] }));
  assert.deepEqual(overlapping.actors[0]!.files!.map(file => file.path).sort(), ['first.ts', 'second.ts']);
  assert.equal(reads.filter(row => row.kind === 'turn-item' && row.id === first!.id).length, 1);
  const conflicting = await read((page: Page) => ({ ...page, items: [{ ...first!, runId: 'foreign-run' }, ...page.items] }) as Page);
  assert.deepEqual(conflicting.actors[0]!.files!.map(file => file.path), ['second.ts']);
  assert.match(conflicting.gaps.join(' '), /source identity/);
  const interrupted = await read((page: Page) => ({ ...page, completeness: 'more' }));
  assert.deepEqual(interrupted.actors[0]!.files!.map(file => file.path), ['first.ts']);
  assert.match(interrupted.gaps.join(' '), /file history pages were unavailable/);
});

test('explicit non-execution and inconsistent file times do not become replay activity', async () => {
  const records = { thread: [appThread('lead')],
    node: [executionNode('root', 'root_turn', null), executionNode('tool', 'tool_call', 'root')],
    'turn-item': [
      fileItem('declined-write', 'tool', { toolNonExecutionKind: 'declined', status: 'failed' }),
      fileItem('declined-command', 'tool', { toolNonExecutionKind: 'declined', type: 'command_execution',
        input: 'pnpm test', status: 'failed' }),
      fileItem('bad-time', 'root', { completedAt: '2026-12-12T00:00:00.000Z' }),
      fileItem('valid-file', 'root', { fileName: 'valid.ts' }),
    ] };
  const summary = await Effect.runPromise(readThread(sourceFor('lead', records), 'lead'));
  assert.deepEqual(summary.actors[0]!.files!.map(file => file.path), ['valid.ts']);
  assert.equal(summary.actors[0]!.tools, undefined);
  assert.deepEqual(summary.gaps, ['Some file history records had inconsistent timestamps.']);
});

test('an edit that a person declined reaches the change view as rejected, and never as activity', async () => {
  const declined = (id: string, details: Fields = {}) => fileItem(id, 'tool', { toolNonExecutionKind: 'declined', status: 'failed', fileName: 'src/a.ts', ...details });
  const records = { thread: [appThread('lead')],
    node: [executionNode('root', 'root_turn', null), executionNode('tool', 'tool_call', 'root')],
    'turn-item': [declined('codex'), declined('claude', { toolNonExecutionKind: 'user-rejected' }),
      declined('stopped', { toolNonExecutionKind: 'interrupted' }), fileItem('done', 'root', { fileName: 'src/a.ts' })] };
  const store = workerStore();
  await store.run(['lead'], undefined, { records });
  const [actor] = squadForProject('project', [store.records.get('thread/lead')!], false).actors;
  assert.equal(actor!.files!.length, 1);
  assert.equal(actor!.historyIncomplete, undefined);
  assert.deepEqual(actor!.refusals!.map(row => [row.path, row.refused]), [['src/a.ts', true], ['src/a.ts', true]]);
  const checkoutId = actor!.refusals![0]!.checkoutId;
  const witness = changeWitness([{ actor: actor!, active: [] }] as unknown as Parameters<typeof changeWitness>[0], new Map(), checkoutId!, 'src/a.ts', undefined);
  const change = { comparison: 'working' as const, dirty: true, conflict: false, before: null, after: null, commit: null, committed: false, base: null, checkpoint: null };
  const stages = changeStages({ ...witness!, change, outdated: false } as unknown as Parameters<typeof changeStages>[0]);
  assert.deepEqual(stages.slice(0, 2).map(stage => stage.standing), ['yes', 'yes']);
  assert.match(stages[1]!.notes.join(), /2 edits declined before running/);

  // A thread over its display budget keeps only the latest declined edits.
  const busy = { thread: records.thread, node: records.node, 'turn-item': [
    ...Array.from({ length: 12 }, (_, i) => declined('no-' + i)),
    ...Array.from({ length: 180 }, (_, i) => fileItem('yes-' + i, 'root', { fileName: `src/${'long-name'.repeat(20)}-${i}.ts` })),
  ] };
  const full = workerStore();
  await full.run(['lead'], undefined, { records: busy });
  const summary = full.records.get('thread/lead');
  assert.ok(Buffer.byteLength(JSON.stringify(summary)) <= 48000);
  assert.equal(summary!.actors[0]!.refusals!.length, 8);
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
  assert.match(summary!.gaps.join(' '), /Some linked work exceeded/);
  assert.ok(summary!.actors[0]!.work!.length > 0 && summary!.actors[0]!.work!.length < issues.length);
  assert.equal(summary!.omittedWork, issues.length - summary!.actors[0]!.work!.length);
  const { coverage } = squadForProject('project', [summary!], false);
  assert.deepEqual([coverage.links, coverage.omittedLinks], ['partial', summary!.omittedWork]);
  const { omittedWork: _omitted, ...complete } = summary!;
  const linksOf = (gap: string, incomplete = false, saved = false) =>
    squadForProject('project', [{ ...complete, gaps: [gap] }], incomplete, undefined, undefined, saved).coverage;
  const tools = linksOf('Some tool history exceeded the thread display budget.');
  assert.deepEqual([tools.actors, tools.links, tools.omittedLinks], ['partial', 'complete', undefined]);
  assert.equal(linksOf('Thread metadata is unavailable.').links, 'partial');
  assert.equal(linksOf('The latest activity in a thread could not be read. TraceDecay is retrying.').links, 'partial');
  assert.equal(linksOf('Some operations have no known actor.', true).links, 'partial');
  assert.equal(linksOf('Some operations have no known actor.', false, true).links, 'partial');
  assert.equal(summary!.actors.filter(a => a.status === 'running').length, 30);
  assert.equal(summary!.operations.filter(o => o.kind === 'subagent').length, 30);
  assert.equal(summary!.requests[0]!.owner.requestId, 'approval-1');
  assert.ok(summary!.actors.some(actor => actor.id === summary!.requests[0]!.implicated!.actorId));
});

test('a busy lead keeps all 30 live delegates when 200 older delegations fill the history pages', async () => {
  const store = workerStore();
  const subagent = Array.from({ length: 230 }, (_, i) => subagentRecord(i, i < 200 ? 'completed' : 'running'));
  await store.run(['lead'], undefined, {
    records: { node: [executionNode('root', 'root_turn', null)], subagent },
  });
  const summary = store.records.get('thread/lead');
  assert.ok(Buffer.byteLength(JSON.stringify(summary)) <= 48000);
  assert.ok(summary!.gaps.length > 0);
  assert.equal(summary!.actors.filter(a => a.status === 'running').length, 30);
  assert.equal(summary!.operations.filter(o => o.kind === 'subagent').length, 30);
  assert.ok(summary!.operations.every(o => o.actorId === summary!.actors[0]!.id));
});

test('overlapping live and truncated history headers hydrate each delegate once', async () => {
  const reads: Read[] = [];
  const subagent = Array.from({ length: 210 }, (_, i) =>
    subagentRecord(i, i < 2 || i >= 200 ? 'running' : 'completed', null));
  const summary = await Effect.runPromise(readThreadOnce(sourceFor('lead', {
    thread: [appThread('lead')], node: [executionNode('root', 'root_turn', null)], subagent,
  }, false, false, { reads }), ThreadId.make('lead')));
  const ids = reads.filter(read => read.kind === 'subagent').map(read => read.id);
  assert.equal(ids.length, 210);
  assert.equal(new Set(ids).size, 210);
  assert.equal(summary.actors.filter(actor => actor.status === 'running').length, 12);
  assert.match(summary.gaps.join(' '), /additional records beyond the display limit/);
});

test('conflicting headers for a delegate in one revision fail as stale', async () => {
  const subagent = Array.from({ length: 201 }, (_, i) =>
    subagentRecord(i, i === 0 ? 'running' : 'completed', null));
  for (const field of ['runId', 'characters']) {
    const source = sourceFor('lead', { thread: [appThread('lead')], subagent }, false, false, {
      queryPage: ({ kind, activeOnly }, page) => kind === 'subagent' && activeOnly ? {
        ...page, items: page.items.map(item => ({ ...item,
          [field]: field === 'runId' ? 'another-run' : item.characters + 1 })),
      } : page,
    });
    await assert.rejects(Effect.runPromise(readThread(source, 'lead')),
      (error: FeatureEvidenceError) => error._tag === 'FeatureEvidenceError' && error.reason === 'stale', field);
  }
});

test('a delegate body that disagrees with its header is withheld', async () => {
  const subagent = [subagentRecord(0, 'running', null)];
  const source = sourceFor('lead', { thread: [appThread('lead')], subagent }, false, false, {
    replaceRecord: (kind, record) => kind === 'subagent'
      ? { ...record, title: record.title + ' updated' } : record,
  });
  const summary = await Effect.runPromise(readThread(source, 'lead'));
  assert.equal(summary.actors.length, 1);
  assert.match(summary.gaps.join(' '), /source identity/);
});

test('delegate records are read again for a new revision', async () => {
  const reads: Read[] = [];
  const subagent = Array.from({ length: 201 }, (_, i) =>
    subagentRecord(i, i === 0 ? 'running' : 'completed', null));
  const fixture = sourceFor('lead', { thread: [appThread('lead')], subagent }, false, false, { reads });
  let revision = 'core:2:2';
  const source: Evidence = {
    ...fixture,
    readWorkspace: Effect.map(fixture.readWorkspace, workspace => ({ ...workspace, revision })),
    query: (request: Parameters<Evidence['query']>[0]) => {
      assert.equal(request.revision, revision);
      return Effect.map(fixture.query({ ...request, revision: 'core:2:1' }), page => ({ ...page, revision }));
    },
    readRecord: (request: Parameters<Evidence['readRecord']>[0]) => {
      assert.equal(request.revision, revision);
      return Effect.map(fixture.readRecord({ ...request, revision: 'core:2:1' }), record => ({ ...record, revision } as typeof record));
    },
  };
  const first = await Effect.runPromise(readThreadOnce(source, ThreadId.make('lead')));
  assert.equal(first.actors.find(actor => actor.name === subagent[0]!.title)?.status, 'running');
  subagent[0] = { ...subagent[0]!, title: 'Updated delegate' };
  revision = 'core:2:3';
  const second = await Effect.runPromise(readThreadOnce(source, ThreadId.make('lead')));
  assert.equal(second.actors.find(actor => actor.name === 'Updated delegate')?.status, 'running');
  assert.equal(reads.filter(read => read.kind === 'subagent' && read.id === 'child-0').length, 2);
});

test('file history yields the thread budget to active delegates and pending requests', async () => {
  const store = workerStore();
  const subagent = Array.from({ length: 30 }, (_, i) => subagentRecord(i, 'running', null));
  const items = Array.from({ length: 225 }, (_, i) => fileItem('edit-' + i, 'root', {
    fileName: 'src/' + '🔎'.repeat(130) + i + '.ts',
    completedAt: new Date(Date.parse(timestamp) + i * 1000).toISOString(),
    updatedAt: new Date(Date.parse(timestamp) + i * 1000).toISOString(),
  }));
  const oversized = fileItem('oversized', 'root', { diffStr: 'x'.repeat(150000) });
  await store.run(['lead'], undefined, {
    records: { node: [executionNode('root', 'root_turn', null)], subagent,
      'turn-item': [oversized, ...items],
      'runtime-request': [{ id: 'approval', nodeId: 'child-29', providerTurnId: null, nativeRequestRef: null,
        kind: 'command', status: 'pending', responseCapability: { type: 'live', providerSessionId: 'session' },
        createdAt: timestamp, resolvedAt: null }],
    },
    onReady: async () => {
      const { threads: [summary] } = await readSquadPage(store);
      assert.ok(Buffer.byteLength(JSON.stringify(summary)) <= 48000);
      assert.match(summary!.gaps.join(' '), /file records exceeded the source record limit/);
      assert.match(summary!.gaps.join(' '), /additional file history beyond the display limit/);
      assert.match(summary!.gaps.join(' '), /file history exceeded the thread display budget/);
      assert.equal(summary!.actors.filter(a => a.status === 'running').length, 30);
      assert.equal(summary!.operations.filter(o => o.kind === 'subagent').length, 30);
      assert.equal(summary!.requests[0]!.owner.requestId, 'approval');
      assert.ok(summary!.actors.some(actor => actor.id === summary!.requests[0]!.implicated!.actorId));
      const files = summary!.actors[0]!.files;
      assert.ok(files!.length > 0 && files!.length < 199);
      assert.ok(files!.at(-1)!.path.endsWith('198.ts'));
      assert.deepEqual(files!.map(file => file.at), files!.map(file => file.at).sort());
    },
  });
});

test('large file item bodies are omitted after a bounded source read', async () => {
  const reads: Read[] = [];
  const items = Array.from({ length: 7 }, (_, i) => fileItem('large-edit-' + i, 'root', {
    fileName: 'src/' + i + '.ts', diffStr: 'x'.repeat(120000),
  }));
  const summary = await Effect.runPromise(readThreadOnce(sourceFor('lead', {
    node: [executionNode('root', 'root_turn', null)], 'turn-item': items,
  }, false, false, { reads }), ThreadId.make('lead')));
  assert.equal(summary.actors[0]!.files!.length, 4);
  assert.match(summary.gaps.join(' '), /file history exceeded the source read limit/);
  assert.ok(reads.filter(read => read.kind === 'turn-item').reduce((sum, read) => sum + read.limit, 0) < 524288);
  for (const item of items.slice(4))
    assert.deepEqual(reads.filter(read => read.id === item.id).map(read => read.offset), [0]);
});

test('only exact active tool items animate a call and input bodies stay out of the projection', async () => {
  const details = [
    { type: 'command_execution', input: 'pnpm test private-path' },
    { type: 'web_search', patterns: ['private-query'] },
    { type: 'file_search', pattern: 'private-query' },
    { type: 'file_change', fileName: 'src/lib.ts' },
    { type: 'dynamic_tool', toolName: 'send_message', input: { body: 'private-note' } },
    { type: 'command_execution', input: 'echo pnpm test' },
    { type: 'web_search', runId: 'other-run' },
  ];
  const tool = (index: number) => 'tool-' + index;
  const summary = await Effect.runPromise(readThread(sourceFor('lead', {
    thread: [appThread('lead')],
    node: [executionNode('root', 'root_turn', null),
      ...details.map((_,i) => executionNode(tool(i), 'tool_call', 'root'))],
    'turn-item': details.map((entry,i) => fileItem('it-' + i, tool(i), {
      ...entry, status: 'running', completedAt: null,
    })),
  }), 'lead'));
  assert.deepEqual(summary.operations.map(o => o.kind),
    ['test','web_search','file_search','file_change','message','command','tool_call']);
  assert.doesNotMatch(JSON.stringify(summary), /private-|pnpm test/);
});

test('an active tool outside the detail limit leaves a gap in the thread summary', async () => {
  const item = (input: string) => fileItem('command', 'tool', {
    type: 'command_execution', input, status: 'running', completedAt: null,
  });
  const source = (input: string, options?: SourceOptions) => sourceFor('lead', {
    thread: [appThread('lead')],
    node: [executionNode('root', 'root_turn', null), executionNode('tool', 'tool_call', 'root')],
    'turn-item': [item(input)],
  }, false, false, options);
  const command = 'echo ' + 'x'.repeat(8192 - encodeTurnItem(item('echo ')).length);
  const gap = 'Some active tools have no detail.';
  const read = (input: string, options?: SourceOptions) =>
    Effect.runPromise(readThreadOnce(source(input, options), ThreadId.make('lead')));
  const complete = await read(command);
  assert.deepEqual(complete.operations.map(entry => entry.kind), ['command']);
  assert.ok(!complete.gaps.includes(gap));

  const oversized = await read(command + 'x');
  assert.deepEqual(oversized.operations.map(entry => entry.kind), ['tool_call']);
  assert.ok(oversized.gaps.includes(gap));

  const truncated = await read(command + 'x', {
    queryPage: ({ turnItemFilter }, page) => turnItemFilter === 'active-tools'
      ? { ...page, items: page.items.map(row => ({ ...row, characters: 8192 })) } : page,
  });
  assert.deepEqual(truncated.operations.map(entry => entry.kind), ['tool_call']);
  assert.ok(truncated.gaps.includes(gap));
});

test('terminal tool outcomes survive storage with exact actors and leave live operations and private bodies out of Replay', async () => {
  const store = workerStore();
  const later = '2026-12-11T01:00:00.000Z';
  const thread = [appThread('lead'), appThread('child', {
    worktreePath: '/fixtures/child',
    lineage: { parentThreadId: 'lead', relationshipToParent: 'subagent', rootThreadId: 'lead' },
  })];
  const details = [
    { type: 'command_execution', input: '/bin/zsh -lc "pnpm test private-path"', output: 'private-output',
      exitCode: 1, status: 'failed', completedAt: later, updatedAt: later },
    { type: 'command_execution', input: 'pnpm test private-check', output: 'private-results', completedAt: null },
    { type: 'command_execution', input: 'echo pnpm test', exitCode: 0 },
    { type: 'file_search', pattern: 'private-query', status: 'cancelled' },
    { type: 'web_search', patterns: ['private-query'], status: 'interrupted' },
    { type: 'dynamic_tool', toolName: 't3-code.t3_thread_send', input: { message: 'private-body' } },
    { type: 'dynamic_tool', toolName: 'mcp__t3-code__t3_project_code_query', input: { query: 'private-query' } },
    { type: 'dynamic_tool', toolName: 't3-codeXt3_thread_send', input: { message: 'private-body' } },
    { type: 'command_execution', input: 'rg private-live-query', status: 'running', completedAt: null },
  ];
  const node = [executionNode('root', 'root_turn', null),
    ...details.map((detail, index) => ({ ...executionNode('tool-' + index, 'tool_call', 'root'),
      status: detail.status ?? 'completed' })),
    { ...executionNode('delegate-message', 'tool_call', 'child-0'), status: 'completed' },
    { ...executionNode('child-root', 'root_turn', null), rootNodeId: 'child-root', threadId: 'child', runId: null },
    { ...executionNode('child-tool', 'tool_call', 'child-root'), rootNodeId: 'child-root', threadId: 'child', runId: null,
      status: 'completed' },
  ];
  const records = { thread, node, subagent: [subagentRecord(0, 'completed', 'child')], 'turn-item': [
    fileItem('has-file-evidence', 'root'),
    ...details.map((detail, index) => fileItem('record-' + index, 'tool-' + index, detail)),
    fileItem('native-delegate-tool', 'delegate-message', { type: 'dynamic_tool', toolName: 'SendMessage', input: 'private-note' }),
    fileItem('record-2', 'child-tool', { type: 'command_execution', threadId: 'child', runId: null, input: 'echo private-child' }),
  ] };
  const project = async () => {
    const { threads } = await readSquadPage(store);
    const getActors = (pages: Parameters<typeof squadForProject>[1]) => squadForProject('project', pages, false).actors;
    assert.deepEqual(getActors(threads).map(a => a.tools), getActors([...threads, ...threads]).map(a => a.tools));
    const actor = (id: string) => getActors(threads).find(row => row.id === JSON.stringify(['thread', id]));
    assert.deepEqual(actor('child'), getActors([...threads].reverse()).find(a => a.id === '["thread","child"]'));
    assert.doesNotMatch(JSON.stringify([...store.records]), /private-|record-\d|native-delegate-tool|pnpm test|toolName|"patterns"/);
    return { lead: actor('lead'), child: actor('child'), threads };
  };
  let original: string | undefined;
  await store.run(['lead', 'child'], undefined, { records, onReady: async () => {
    const { lead, child, threads } = await project();
    const outcome = ({ kind, status, exitCode }: Tool) => [kind, status, exitCode];
    assert.deepEqual(lead!.tools!.map(outcome).sort(), [
      ['command', 'completed', 0], ['file_search', 'cancelled', undefined], ['file_search', 'completed', undefined],
      ['message', 'completed', undefined], ['test', 'completed', undefined], ['test', 'failed', 1],
      ['web_search', 'interrupted', undefined],
    ]);
    assert.deepEqual(lead!.files!.map(file => file.path), ['src/index.ts']);
    assert.ok(lead!.tools!.every(tool => tool.checkoutId === lead!.checkout!.id));
    assert.ok(lead!.tools!.every(tool => /^[0-9a-f]{64}$/.test(tool.id)));
    assert.equal(new Set(lead!.tools!.map(tool => tool.id)).size, lead!.tools!.length);
    assert.deepEqual(lead!.tools!.map(tool => tool.at), [...Array(6).fill(timestamp), later]);
    original = lead!.tools!.at(-1)!.id;
    assert.equal(child!.parentId, lead!.id);
    assert.deepEqual(child!.tools!.map(({ kind, checkoutId }) => [kind, checkoutId]).sort(), [
      ['command', child!.checkout!.id], ['message', null],
    ]);
    assert.ok(!child!.tools!.some(tool => lead!.tools!.some(rootTool => rootTool.id === tool.id)));
    assert.deepEqual(threads.flatMap(t => t.operations).map(o => o.kind), ['file_search']);
  } });

  await store.run(['lead', 'child'], undefined, { records: { ...records, 'turn-item': [
    fileItem('record-0', 'tool-0', { ...details[0], exitCode: 2 }), records['turn-item'].at(-1)!,
  ] }, changes: [
    { sequence: 1, subject: 'thread', eventType: 'turn-item.updated', threadId: 'lead', membership: 'present' },
  ], onReady: async () => {
    const { lead, child } = await project();
    assert.deepEqual(lead!.tools!.map(tool => [tool.id, tool.exitCode]), [[original, 2]]);
    assert.deepEqual(child!.tools!.map(tool => tool.kind), ['command']);
  } });

  await store.run(['lead'], undefined, { records, archived: ['child'], changes: [
    { sequence: 2, subject: 'thread', eventType: 'thread.metadata-updated', threadId: 'child', membership: 'removed' },
  ], onReady: async () => {
    const { child } = await project();
    assert.equal(child, undefined);
  } });

  await store.run(['lead'], undefined, { records: { ...records, node: node.map(row =>
    row.id === 'root' ? { ...row, status: 'rolled_back' } : row),
  }, changes: [
    { sequence: 3, subject: 'thread', eventType: 'node.updated', threadId: 'lead', membership: 'present' },
  ], onReady: async () => {
    const { lead, child } = await project();
    assert.equal(lead!.tools, undefined);
    assert.equal(child, undefined);
  } });
});

test('auditable search and native Read targets survive retained projection without private tool bodies', async () => {
  const store = workerStore();
  store.records.set('thread/lead', { type: 'thread', threadId: 'lead', revision: 'old',
    actors: [], operations: [], requests: [], gaps: [] });
  store.records.set('checkpoint', { type: 'checkpoint', cache: 'workspace-13', cursor: 'old-cursor' } as unknown as Stored);
  const later = '2026-12-11T00:00:01.000Z';
  const records = { thread: [appThread('lead')],
    node: ['root', 'search', 'read'].map(id => ({
      ...executionNode(id, id === 'root' ? 'root_turn' : 'tool_call', id === 'root' ? null : 'root'),
      status: 'completed',
    })),
    'turn-item': [
      fileItem('search-record', 'search', { type: 'file_search', pattern: 'private-search-query', results: [
        { fileName: 'src/context.ts', preview: 'private-source-preview' },
        { fileName: workspaceRoot + '/src/context.ts', line: 3 },
        { fileName: 'src/main.ts' },
      ] }),
      fileItem('read-record', 'read', { type: 'dynamic_tool', toolName: 'Read',
        nativeItemRef: { driver: 'claudeAgent', nativeId: 'private-native-tool-id', strength: 'strong' },
        input: { file_path: workspaceRoot + '/src/context.ts', offset: 1, limit: 20 },
        output: 'private-read-output', completedAt: later, updatedAt: later }),
    ],
  };
  await store.run(['lead'], undefined, { records, onReady: async () => {
    assert.deepEqual(store.cursors, [undefined]);
    assert.equal(store.records.get('checkpoint')!.cache, `workspace-${worker.version}`);
    const { threads } = await readSquadPage(store);
    const projected = squadForProject('project', threads, false);
    const actor = projected.actors[0];
    assert.deepEqual(actor!.tools!.map(tool => tool.fileAccess), [
      { kind: 'search', paths: ['src/context.ts', 'src/main.ts'] },
      { kind: 'read', paths: ['src/context.ts'] },
    ]);
    assert.ok(actor!.tools!.every(tool => tool.checkoutId === actor!.checkout!.id));
    assert.deepEqual(squadForProject('project', [...threads, ...threads], false).actors[0]!.tools, actor!.tools);
    assert.doesNotMatch(JSON.stringify([...store.records]), /private-|secret-project-parent|file_path|offset|preview/);
  } });
});

test('moving a thread does not reassign relative edits or completed searches to its new checkout', async () => {
  const store = workerStore();
  const originalPath = '/fixtures/previous/trace';
  const changes = [
    { subject: 'thread', eventType: 'thread.created', entityId: 'lead' },
    { subject: 'thread', eventType: 'run.created', entityId: 'run' },
    { subject: 'thread', eventType: 'turn-item.updated', entityId: 'edit' },
    { subject: 'thread', eventType: 'turn-item.updated', entityId: 'search-record' },
  ];
  const records = {
    node: [executionNode('root', 'root_turn', null),
      { ...executionNode('search', 'tool_call', 'root'), status: 'completed', completedAt: timestamp }],
    'turn-item': [
      fileItem('edit', 'root', { fileName: 'src/edit.ts' }),
      fileItem('search-record', 'search', { type: 'file_search', results: [{ fileName: 'src/context.ts' }] }),
    ],
  };
  const read = async (worktreePath: string | null, title: string) => {
    await store.run(['lead'], undefined, {
      records: { ...records, thread: [appThread('lead', { worktreePath, title })] },
      source: { changes },
      changes: [{ sequence: changes.length, subject: 'thread', eventType: 'thread.metadata-updated',
        threadId: 'lead', membership: 'present' }],
    });
    return squadForProject('project', [store.records.get('thread/lead')!], false);
  };

  const [original] = (await read(originalPath, 'Initial title')).actors;
  const originalId = original!.checkout!.id;
  assert.deepEqual(original!.files!.map(file => [file.path, file.checkoutId]), [['src/edit.ts', originalId]]);
  assert.deepEqual(original!.tools!.map(tool => [tool.checkoutId, tool.fileAccess]), [
    [originalId, { kind: 'search', paths: ['src/context.ts'] }],
  ]);

  changes.push({ subject: 'thread', eventType: 'thread.metadata-updated', entityId: 'lead' });
  const renamed = await read(originalPath, 'Updated title');
  assert.equal(renamed.actors[0]!.files![0]!.id, original!.files![0]!.id);
  assert.equal(renamed.actors[0]!.tools![0]!.id, original!.tools![0]!.id);
  assert.match(renamed.coverage.reasons.join(' '), /metadata changed.*checkout/i);

  changes.push({ subject: 'thread', eventType: 'thread.metadata-updated', entityId: 'lead' },
    { subject: 'thread', eventType: 'turn-item.updated', entityId: 'edit' });
  const { actors: [moved], coverage } = await read('/fixtures/current/trace', 'Updated title');
  assert.notEqual(moved!.checkout!.id, originalId);
  assert.deepEqual(moved!.files!.map(file => [file.path, file.checkoutId]), [['src/edit.ts', null]]);
  assert.deepEqual(moved!.tools!.map(tool => [tool.kind, tool.checkoutId, tool.fileAccess]), [
    ['file_search', null, undefined],
  ]);
  assert.match(coverage.reasons.join(' '), /metadata changed.*checkout/i);
});

test('a project root update leaves a later journey intact across change pages and pruning', async () => {
  const later = '2026-12-11T00:00:01.000Z';
  const last = '2026-12-11T00:00:02.000Z';
  const records = {
    thread: [appThread('lead')],
    node: [executionNode('root', 'root_turn', null),
      { ...executionNode('current', 'root_turn', null), rootNodeId: 'current', runId: 'next' }],
    'turn-item': [
      fileItem('old', 'root', { fileName: 'old/a.ts' }),
      fileItem('absolute', 'root', { fileName: '/fixtures/old/trace/src/private.ts' }),
      fileItem('first', 'current', { runId: 'next', fileName: 'src/a.ts', completedAt: later, updatedAt: later }),
      fileItem('second', 'current', { runId: 'next', fileName: 'test/a.ts', completedAt: last, updatedAt: last }),
    ],
  };
  const changes = [
    { subject: 'thread', eventType: 'run.created', entityId: 'run' },
    ...Array.from({ length: 99 }, () => ({ subject: 'thread', eventType: 'node.updated', entityId: 'root' })),
    { subject: 'project', eventType: 'project.meta-updated', entityId: 'project' },
    { subject: 'thread', eventType: 'run.created', entityId: 'next' },
    { subject: 'thread', eventType: 'turn-item.updated', entityId: 'first' },
    { subject: 'thread', eventType: 'turn-item.updated', entityId: 'second' },
  ];
  const longHistory = [
    ...changes.slice(0, -3),
    ...Array.from({ length: 900 }, () => ({ subject: 'thread', eventType: 'node.updated', entityId: 'root' })),
    ...changes.slice(-3),
  ];
  for (const source of [{ changes }, { changes, prunedThroughSequence: 101 }, { changes: longHistory }]) {
    const { actors: [actor], gaps } = await Effect.runPromise(readThread(
      sourceFor('lead', records, false, false, source), 'lead'));
    assert.deepEqual(actor!.files!.map(file => [file.path, file.checkoutId]), [
      ['old/a.ts', null], ['src/a.ts', actor!.checkout!.id], ['test/a.ts', actor!.checkout!.id],
    ]);
    assert.match(gaps.join(' '), /checkout/i);
    const plots = ['old', 'src', 'test'].map(path => ({ path, folder: true }));
    const journey = observedTravel([{ actor: actor! }], plots, {
      scope: 'project', checkoutId: actor!.checkout!.id, branch: actor!.checkout!.branch,
    });
    assert.equal(journey.unqualified, 1);
    assert.deepEqual(journey.routes.map(({ from, to }) => [from, to]), [['src', 'test']]);
  }
  const between = '2026-12-11T00:00:01.500Z';
  records['turn-item'].push(fileItem('omitted', 'root', {
    fileName: '/fixtures/old/trace/src/omitted.ts', completedAt: between, updatedAt: between,
  }));
  const { actors: [interrupted] } = await Effect.runPromise(readThread(
    sourceFor('lead', records, false, false, { changes }), 'lead'));
  assert.equal(interrupted!.historyIncomplete, true);
});

test('unavailable checkout history leaves activity unplaced and stale reads invalidate the snapshot', async () => {
  const read = (changesError: ErrorReason) => Effect.runPromise(readThread(sourceFor('lead', {
    thread: [appThread('lead')],
    node: [executionNode('root', 'root_turn', null), executionNode('reader', 'tool_call', 'root')],
    'turn-item': [
      fileItem('checkpoint', 'root', { type: 'checkpoint', checkpointId: 'checkpoint',
        scopeId: 'scope', files: [{ path: 'src/a.ts', kind: 'modified', additions: 1, deletions: 0 }] }),
      fileItem('access', 'reader', { type: 'dynamic_tool', toolName: 'Read', input: { file_path: 'src/a.ts' },
        nativeItemRef: { driver: 'claudeAgent', nativeId: 'native', strength: 'strong' } }),
    ],
  }, false, false, { changesError }), 'lead'));
  for (const error of ['invalid-input', 'unavailable'] as const) {
    const { actors: [actor], gaps } = await read(error);
    assert.equal(actor!.files![0]!.checkoutId, null);
    assert.equal(actor!.tools![0]!.checkoutId, null);
    assert.equal(actor!.tools![0]!.fileAccess, undefined);
    assert.match(gaps.join(' '), /checkout history is incomplete/i);
  }
  await assert.rejects(read('stale'), { reason: 'stale' });
});

test('file targets fail closed for failed, unowned, ambiguous, escaping, and foreign tool records', async () => {
  const read = { type: 'dynamic_tool', toolName: 'Read',
    nativeItemRef: { driver: 'claudeAgent', nativeId: 'native', strength: 'strong' },
    input: { file_path: 'src/ok.ts' } };
  const details = [
    read,
    { ...read, status: 'failed' },
    { ...read, status: 'cancelled' },
    { ...read, input: { file_path: '../other/private.ts' } },
    { ...read, input: { file_path: '/outside/private.ts' } },
    { ...read, input: { file_path: 'src/a.ts', path: 'src/b.ts' } },
    { ...read, input: { path: 'src/unknown.ts' } },
    { ...read, nativeItemRef: { driver: 'codex', nativeId: 'native', strength: 'strong' } },
    { type: 'file_search', results: [{ fileName: 'src/valid.ts' }, { fileName: '../outside.ts' }] },
    { type: 'file_search', pattern: 'src/guess.ts' },
    { type: 'command_execution', input: 'rg private-query src/guess.ts', exitCode: 0 },
    { ...read, id: 'foreign-record' },
  ];
  const records = { thread: [appThread('lead')],
    node: [executionNode('root', 'root_turn', null), ...details.map((_, i) =>
      executionNode('target-' + i, 'tool_call', 'root')),
      executionNode('delegate-tool', 'tool_call', 'child-0')].map(row => ({ ...row, status: 'completed' })),
    subagent: [subagentRecord(0, 'completed')],
    'turn-item': [...details.map((detail, i) => fileItem('target-record-' + i, 'target-' + i, detail)),
      fileItem('delegate-read', 'delegate-tool', read)],
  };
  const summary = await Effect.runPromise(readThread(sourceFor('lead', records, false, false, {
    replaceRecord(kind, row) {
      return kind === 'turn-item' && row.id === 'foreign-record' ? { ...row, threadId: 'else' } : row;
    },
  }), 'lead'));
  assert.deepEqual(summary.actors.flatMap(actor => actor.tools ?? []).filter(tool => tool.fileAccess)
    .map(tool => tool.fileAccess), [{ kind: 'read', paths: ['src/ok.ts'] }]);
  assert.ok(summary.actors[0]!.tools!.some(tool => tool.status === 'failed' && !tool.fileAccess));
  assert.ok(summary.actors.some(actor => actor.tools?.some(tool => tool.checkoutId === null && !tool.fileAccess)));
  assert.match(summary.gaps.join(' '), /auditable file targets/);
  assert.match(summary.gaps.join(' '), /unsafe or ambiguous/);
  assert.match(summary.gaps.join(' '), /source identity/);
  assert.doesNotMatch(JSON.stringify(summary), /private-|guess\.ts|outside\.ts/);
  assert.ok(summary.actors.every(actor => actor.historyIncomplete));
});

test('a rejected timestamp marks only its known actor and survives project profile merging', async () => {
  const read = { type: 'dynamic_tool', toolName: 'Read',
    nativeItemRef: { driver: 'claudeAgent', nativeId: 'native', strength: 'strong' }, input: { file_path: 'src/a.ts' } };
  const summary = await Effect.runPromise(readThread(sourceFor('lead', {
    thread: [appThread('lead')], subagent: [subagentRecord(0, 'completed')],
    node: [executionNode('root', 'root_turn', null), executionNode('exact', 'tool_call', 'root')]
      .map(row => ({ ...row, status: 'completed' })),
    'turn-item': [fileItem('valid-read', 'exact', read), fileItem('bad-read', 'exact', {
      ...read, startedAt: '2026-12-12T00:00:00.000Z',
    })],
  }), 'lead'));
  assert.equal(summary.actors[0]!.historyIncomplete, true);
  assert.equal(summary.actors[0]!.tools!.length, 1);
  assert.equal(summary.actors[1]!.historyIncomplete, undefined);
  const later = { ...summary, watermark: (summary.watermark ?? 0) + 1,
    actors: summary.actors.map(({ historyIncomplete: _gap, ...actor }) => actor) };
  const projected = squadForProject('project', [summary, later], false);
  assert.equal(projected.actors.find(actor => actor.id === summary.actors[0]!.id)!.historyIncomplete, true);
  assert.equal(projected.actors.find(actor => actor.id === summary.actors[1]!.id)!.historyIncomplete, undefined);
});

test('storage keeps clean retained suffixes usable and marks an omitted event inside their window', async () => {
  const at = (index: number) => new Date(Date.parse(timestamp) + index * 1000).toISOString();
  const read = (index: number, path: string) => fileItem('read-' + index, 'exact', {
    type: 'dynamic_tool', toolName: 'Read', input: { file_path: path },
    nativeItemRef: { driver: 'claudeAgent', nativeId: 'native-' + index, strength: 'strong' },
    completedAt: at(index), updatedAt: at(index),
  });
  const suffix = Array.from({ length: 100 }, (_, index) => read(index, 'src/' + 'a'.repeat(1500) + index + '.ts'));
  const middle = fileItem('large-middle', 'exact', {
    type: 'file_search', results: Array.from({ length: 50 }, (_, index) => ({ fileName: 'src/' + 'b'.repeat(1000) + index + '.ts' })),
    completedAt: at(2), updatedAt: at(2),
  });
  for (const [items, incomplete] of [[suffix, false], [[read(1, 'src/a.ts'), middle, read(3, 'src/b.ts')], true]] as const) {
    const store = workerStore();
    await store.run(['lead'], undefined, { records: { thread: [appThread('lead')],
      node: [executionNode('root', 'root_turn', null), executionNode('exact', 'tool_call', 'root')]
        .map(row => ({ ...row, status: 'completed' })), 'turn-item': items }, onReady: async () => {
      const { threads: [summary] } = await readSquadPage(store);
      const actor = squadForProject('project', [summary!], false).actors[0];
      assert.ok(Buffer.byteLength(JSON.stringify(store.records.get('thread/lead'))) <= 48000);
      assert.equal(actor!.historyIncomplete, incomplete ? true : undefined);
      if (incomplete) assert.equal(actor!.tools!.length, 2);
      else {
        assert.ok(actor!.tools!.length > 1 && actor!.tools!.length < items!.length);
        assert.deepEqual(actor!.tools!.map(tool => tool.at), items!.slice(-actor!.tools!.length)
          .map(item => JSON.parse(encodeTurnItem(item)).completedAt));
      }
    } });
  }
});

test('tool history rejects mismatched source, run, ancestry, and invalid timestamps', async () => {
  const node = [executionNode('root', 'root_turn', null),
    executionNode('exact', 'tool_call', 'root'), executionNode('orphan', 'tool_call', 'missing'),
    { ...executionNode('wrong-run', 'tool_call', 'root'), runId: 'other' },
    { ...executionNode('wrong-root', 'tool_call', 'root'), rootNodeId: 'other' },
    { ...executionNode('foreign', 'tool_call', 'root'), threadId: 'else' },
  ].map(row => ({ ...row, status: 'completed' }));
  const record = (id: string, nodeId: string | null, details = {}) => fileItem(id, nodeId, { type: 'command_execution', input: 'pwd', ...details });
  const records = { thread: [appThread('lead')], node, 'turn-item': [
    record('valid', 'exact'), record('wrong-thread', 'exact'), record('wrong-item-id', 'exact'),
    record('wrong-row-run', 'exact'), record('missing-node', null), record('wrong-ancestry', 'orphan'),
    record('wrong-node-run', 'wrong-run'), record('wrong-node-root', 'wrong-root'), record('wrong-node-thread', 'foreign'),
    record('not-tool-node', 'root'), record('invalid-stamp', 'exact'),
    record('time-travel', 'exact', { startedAt: '2026-12-12T01:00:00.000Z' }),
  ] };
  const summary = await Effect.runPromise(readThread(sourceFor('lead', records, false, false, {
    replaceRecord(kind, row) {
      if (kind !== 'turn-item') return;
      if (row.id === 'wrong-thread') return { ...row, threadId: 'else' };
      if (row.id === 'wrong-item-id') return { ...row, id: 'wrong-item-iD' };
      if (row.id === 'wrong-row-run') return { ...row, runId: 'bad' };
      if (row.id === 'invalid-stamp') return { ...JSON.parse(encodeTurnItem(row as unknown as typeof OrchestrationV2TurnItemJson.Type)), completedAt: 'x'.repeat(timestamp.length) };
    },
  }), 'lead'));
  assert.equal(summary.actors[0]!.tools!.length, 1);
  assert.match(summary.gaps.join(' '), /source identity/);
  assert.match(summary.gaps.join(' '), /no known actor/);
  assert.match(summary.gaps.join(' '), /timestamp|decoded/);
});

test('workspace preparation on a launched run root is host setup, not an unowned tool', async () => {
  const preparation = { type: 'command_execution', input: 'Preparing workspace', output: 'Workspace preparation completed.', exitCode: 0 };
  const read = (nodes: object[], items: object[]) => Effect.runPromise(readThread(sourceFor('lead', {
    thread: [appThread('lead')],
    node: [executionNode('root', 'root_turn', null), executionNode('exact', 'tool_call', 'root'), ...nodes]
      .map(row => (row as Row).status === 'rolled_back' ? row : { ...row, status: 'completed' }),
    'turn-item': [fileItem('agent-command', 'exact', { type: 'command_execution', input: 'node -e 1', exitCode: 0 }), ...items],
  }), 'lead'));
  const launched = await read([], [fileItem('preparation', 'root', preparation)]);
  assert.deepEqual(launched.gaps, []);
  assert.deepEqual(launched.actors[0]!.tools!.map(tool => [tool.kind, tool.status]), [['command', 'completed']]);

  for (const [nodes, nodeId, details] of [
    [[], 'root', { ...preparation, input: 'pwd' }],
    [[executionNode('message', 'assistant_message', 'root')], 'message', preparation],
    [[{ ...executionNode('other-root', 'root_turn', null), rootNodeId: 'other-root', runId: 'other' }], 'other-root', preparation],
    [[{ ...executionNode('rolled-root', 'root_turn', null), rootNodeId: 'rolled-root', status: 'rolled_back' }], 'rolled-root', preparation],
    [[], null, preparation],
  ] as [object[], string | null, Fields][]) {
    const summary = await read(nodes, [fileItem('unowned', nodeId, details)]);
    assert.deepEqual(summary.gaps, ['Some tool observations had no known actor.'], JSON.stringify(nodeId));
    assert.equal(summary.actors[0]!.tools!.length, 1);
  }
});

test('a changed terminal history page or record revision fails the thread snapshot', async () => {
  const records = { node: [executionNode('root', 'root_turn', null)], 'turn-item': [
    fileItem('test', 'root', { type: 'command_execution', input: 'pnpm test', output: 'x'.repeat(16000) }),
  ] };
  for (const options of [{ finishedRevision: 'core:2:2' }, {
    recordRevision: (kind: string, id: string, offset: number) => kind === 'turn-item' && id === 'test' && offset > 0 ? 'core:2:2' : 'core:2:1',
  }]) {
    await assert.rejects(Effect.runPromise(readThread(sourceFor('lead', records, false, false, options), 'lead')),
      { reason: 'stale' });
  }
});

test('project storage excludes a thread served from another environment', async () => {
  const store = workerStore();
  await store.run(['lead']);
  assert.ok(store.records.has('thread/lead'));
  await store.run(['lead'], undefined, { source: { scope: { environmentId: 'foreign' } }, changes: [
    { sequence: 1, subject: 'thread', eventType: 'turn-item.updated', threadId: 'lead', membership: 'present' },
  ], onReady: async () => {
    assert.deepEqual((await readSquadPage(store)).threads, []);
  } });
});

test('a large tool history stays bounded and leaves storage space for active work and file evidence', async () => {
  const store = workerStore();
  const reads: Read[] = [];
  const queries: Asked[] = [];
  const subagent = Array.from({ length: 30 }, (_, i) => subagentRecord(i, 'running', null));
  const stamp = (index: number) => new Date(Date.parse(timestamp) + index * 1000).toISOString();
  const files = Array.from({ length: 140 }, (_, i) => fileItem('file-' + i, 'root', {
    fileName: 'src/' + '🔎'.repeat(130) + i + '.ts', completedAt: stamp(i), updatedAt: stamp(i),
  }));
  const results = Array.from({ length: 225 }, (_, i) => fileItem('tool-' + i, 'done', {
    type: 'command_execution', input: 'pnpm test private-test', output: 'private-output',
    completedAt: stamp(i + 80), updatedAt: stamp(i + 80),
  }));
  const oversized = fileItem('big-tool', 'done', {
    type: 'command_execution', input: 'pwd', output: 'private-output'.repeat(11000),
  });
  const records = { thread: [appThread('lead')], subagent, node: [executionNode('root', 'root_turn', null),
    { ...executionNode('done', 'tool_call', 'root'), status: 'completed' }],
  'turn-item': [oversized, ...results, ...files], 'runtime-request': [{ id: 'approval', nodeId: 'child-29',
    providerTurnId: null, nativeRequestRef: null, kind: 'command', status: 'pending',
    responseCapability: { type: 'live', providerSessionId: 'session' }, createdAt: timestamp, resolvedAt: null }] };
  await store.run(['lead'], undefined, { records, source: { reads, queries }, onReady: async () => {
    const { threads: [summary] } = await readSquadPage(store);
    assert.ok(Buffer.byteLength(JSON.stringify(summary)) <= 48000);
    assert.match(summary!.gaps.join(' '), /tool records exceeded the source record limit/);
    assert.match(summary!.gaps.join(' '), /additional tool history beyond the display limit/);
    assert.match(summary!.gaps.join(' '), /tool history exceeded the thread display budget/);
    assert.equal(summary!.actors.filter(actor => actor.status === 'running').length, 30);
    assert.equal(summary!.operations.filter(operation => operation.kind === 'subagent').length, 30);
    assert.equal(summary!.requests[0]!.owner.requestId, 'approval');
    assert.ok(summary!.actors.some(actor => actor.id === summary!.requests[0]!.implicated!.actorId));
    assert.ok(summary!.actors[0]!.files!.length > 0);
    const tools = summary!.actors[0]!.tools;
    assert.ok(tools!.length > 0 && tools!.length < 199);
    assert.equal(tools!.at(-1)!.at, stamp(278));
    assert.ok(!reads.some(read => read.id === 'big-tool'));
    assert.equal(queries.filter(query => query.turnItemFilter === 'finished-tools').length, 2);
  } });
});

test('the terminal history read limit bounds a thread with large command results', async () => {
  const reads: Read[] = [];
  const node = [executionNode('root', 'root_turn', null),
    { ...executionNode('done', 'tool_call', 'root'), status: 'completed' }];
  const items = Array.from({ length: 7 }, (_, i) => fileItem('large-tool-' + i, 'done', {
    type: 'command_execution', input: 'pwd', output: 'x'.repeat(120000),
  }));
  const summary = await Effect.runPromise(readThreadOnce(sourceFor('lead', { node, 'turn-item': items }, false, false,
    { reads }), ThreadId.make('lead')));
  assert.equal(summary.actors[0]!.tools!.length, 4);
  assert.match(summary.gaps.join(' '), /tool history exceeded the source read limit/);
  for (const item of items.slice(4))
    assert.deepEqual(reads.filter(read => read.id === item.id).map(read => read.offset), [0]);
});

test('a settled child keeps the owning thread settlement when merged with a delegation', async () => {
  const parent = await Effect.runPromise(readThread(sourceFor('lead', {
    thread: [appThread('lead')], subagent: [subagentRecord(1, 'completed', 'child')],
    node: [executionNode('root', 'root_turn', null)],
  }), 'lead'));
  const child = await Effect.runPromise(readThread(sourceFor('child', {
    thread: [appThread('child', { settledOverride: 'settled', settledAt: timestamp })],
  }), 'child'));
  const result = squadForProject('project', [parent, child], false);
  assert.equal(result.actors.find(a => a.id === child.actors[0]!.id)!.settled, true);
  assert.equal(result.actors.find(a => a.id === parent.actors[0]!.id)!.settled, undefined);
});

test('a delegated thread shows how a later run of its own ended, and otherwise keeps the result it returned', async () => {
  const child = (await Effect.runPromise(readThread(sourceFor('child', { thread: [appThread('child')] }), 'child')));
  const parent = await Effect.runPromise(readThread(sourceFor('lead', {
    thread: [appThread('lead')], subagent: [subagentRecord(1, 'completed', 'child')], node: [executionNode('root', 'root_turn', null)],
  }), 'lead'));
  const id = child.actors[0]!.id, returned = parent.actors.find(actor => actor.id === id);
  assert.equal(returned!.status, 'completed');
  const shown = (lastRun?: { status: 'completed' | 'failed' | 'interrupted' | 'cancelled'; at: string }, status: ThreadSummary['actors'][number]['status'] = 'completed') => {
    const { status: now, startedAt, endedAt } = squadForProject('project', [
      { ...parent, actors: parent.actors.map(actor => actor.id === id ? { ...actor, status } : actor) },
      { ...child, actors: [{ ...child.actors[0]!, ...(lastRun && { lastRun }) }] }], false).actors.find(actor => actor.id === id)!;
    return { status: now, startedAt, endedAt };
  };
  const later = new Date(Date.parse(returned!.endedAt!) + 1000).toISOString();
  for (const status of ['failed', 'interrupted'] as const) assert.deepEqual(shown({ status, at: later }), { status, startedAt: null, endedAt: later });
  const kept = { status: 'completed', startedAt: returned!.startedAt, endedAt: returned!.endedAt };
  assert.deepEqual(shown({ status: 'failed', at: returned!.endedAt! }), kept);
  assert.deepEqual(shown(undefined), kept);
  assert.equal(shown({ status: 'failed', at: later }, 'running').status, 'running');
});

test('a delegated thread that runs again shows as running, even when its lead recorded something later', async () => {
  const child = (await Effect.runPromise(readThread(sourceFor('child', { thread: [appThread('child')] }), 'child')));
  const parent = await Effect.runPromise(readThread(sourceFor('lead', {
    thread: [appThread('lead')], subagent: [subagentRecord(1, 'completed', 'child')], node: [executionNode('root', 'root_turn', null)],
  }), 'lead'));
  const id = child.actors[0]!.id, { endedAt } = parent.actors.find(actor => actor.id === id)!;
  const shown = (startedAt: string) => squadForProject('project', [{ ...parent, watermark: 5 },
    { ...child, watermark: 4, actors: [{ ...child.actors[0]!, status: 'running', startedAt }] }], false).actors.find(actor => actor.id === id);
  const later = new Date(Date.parse(endedAt!) + 1000).toISOString(), again = shown(later);
  assert.deepEqual([again!.status, again!.startedAt, again!.endedAt], ['running', later, null]);
  // Work left open by the run that the lead asked for does not reopen it.
  assert.equal(shown(endedAt!)!.status, 'completed');
});

test('distinguishes a quiet thread from explicit settlement, missing evidence and a run without nodes', async () => {
  const observed = async (records: Records) => (await Effect.runPromise(readThread(sourceFor('lead',records),'lead'))).actors[0];
  const thread = [appThread('lead', {})];
  assert.equal((await observed({ thread }))!.quiet, true);
  assert.equal((await observed({ thread, run:[{id:'run1',status:'queued'}] }))!.quiet, undefined);
  assert.equal((await observed({}))!.quiet, undefined);
  const settled = await observed({thread:[appThread('lead',{settledOverride:'settled',settledAt:timestamp})]});
  assert.equal(settled!.settled, true);
  assert.equal(settled!.quiet, undefined);
});


test('shows thinking, and proves how an idle thread’s newest run ended from T3’s own record', async () => {
  const run = (ordinal: number, status?: string, fields = {}) => ({ id: 'run:thread:lead:ordinal:' + ordinal, threadId: 'lead', ordinal,
    providerInstanceId: 'claudeAgent', modelSelection: { instanceId: 'claudeAgent', model: 'model' }, providerThreadId: null,
    userMessageId: 'message-' + ordinal, rootNodeId: 'root-' + ordinal, activeAttemptId: null, status, requestedAt: timestamp,
    startedAt: timestamp, completedAt: status === 'running' ? null : timestamp, checkpointId: null, contextHandoffId: null, ...fields });
  const observe = async (records: Records, options?: SourceOptions) => {
    const summary = await Effect.runPromise(readThread(sourceFor('lead', { thread: [appThread('lead')], ...records }, false, false, options), 'lead'));
    const [actor] = squadForProject('project', [Schema.decodeUnknownSync(ThreadSummary)(structuredClone(summary))], false).actors;
    return { actor, operations: summary.operations };
  };
  const thinking = await observe({ run: [run(1, 'running')], node: [
    { ...executionNode('root', 'root_turn', null), status: 'running', completedAt: null },
    executionNode('thought', 'reasoning', 'root'), { ...executionNode('earlier', 'reasoning', 'root'), status: 'completed' }] });
  assert.deepEqual(thinking.operations.map(({ kind, label, actorId }) => [kind, label, actorId]),
    [['thinking', 'Thinking', '["thread","lead"]']]);
  assert.equal(thinking.actor!.lastRun, undefined);
  // The tenth run follows the ninth, although its ID sorts before the second. T3 left a to-do list open.
  const runs = Array.from({ length: 9 }, (_, i) => run(i + 1, 'completed'));
  const open = [executionNode('list', 'todo_list', 'root')];
  for (const status of ['completed', 'failed', 'cancelled', 'interrupted'])
    assert.deepEqual((await observe({ run: [run(10, status), ...runs], node: open })).actor!.lastRun, { status, at: timestamp });
  for (const last of [run(10, 'running'), run(10, 'rolled_back'), run(10, 'failed', { ordinal: 9 }), run(10, 'failed', { threadId: 'other' }),
    run(10, 'failed', { completedAt: null })])
    assert.equal((await observe({ run: [...runs, last] }, { queryPage: ({ kind }, page: Page) => kind !== 'run' ? page : { ...page,
      items: [...runs, last].map(row => ({ id: row.id, runId: null, characters: 1 })) } as Page })).actor!.lastRun, undefined, last.id + last.status);
  const many = Array.from({ length: 450 }, (_, i) => run(i + 1, 'completed'));
  assert.equal((await observe({ run: many })).actor!.lastRun, undefined, 'a longer list than was read proves no last run');
  // T3 gives a queued run that starts after newer ones the next ordinal, and it keeps its ID.
  for (const [before, after] of [['completed', 'failed'], ['failed', 'completed']] as const) {
    assert.equal((await observe({ run: [run(1, 'completed'), run(3, before), run(2, after, { ordinal: 4 })] })).actor!.lastRun?.status, after);
    assert.equal((await observe({ run: [run(1, before), run(2, after, { ordinal: 3 })] })).actor!.lastRun?.status, after, 'the newest ID was renumbered');
  }
  // A queued message withdrawn before it started leaves the earlier ending in place. A stopped run does not.
  const withdrawn = run(2, 'cancelled', { startedAt: null });
  assert.equal((await observe({ run: [run(1, 'completed'), withdrawn] })).actor!.lastRun?.status, 'completed');
  assert.equal((await observe({ run: [withdrawn] })).actor!.lastRun, undefined);
  assert.equal((await observe({ run: [run(1, 'completed'), run(2, 'cancelled')] })).actor!.lastRun?.status, 'cancelled');
  assert.equal((await observe({ run: [run(1, 'completed'), { ...withdrawn, restartContinuationOfRunId: run(1).id }] })).actor!.lastRun?.status, 'cancelled');
});

test('projects only the latest compaction status authorized by the host revision', async () => {
  const queries: Asked[] = [], reads: Read[] = [];
  const source = sourceFor('lead', { thread: [appThread('lead')] }, false, false, { queries, reads });
  const read = (readLatestCompaction: Evidence['readLatestCompaction']) => {
    const { readLatestCompaction: _latest, ...otherEvidence } = source;
    return Effect.runPromise(readThread({
      ...otherEvidence, ...(readLatestCompaction && { readLatestCompaction }),
    }, 'lead'));
  };
  for (const status of ['running', 'completed', 'cancelled', 'failed', 'interrupted'] as const) {
    const summary = await read(({ revision }) => Effect.succeed({
      _tag: 'observed', revision, status, updatedAt: timestamp, providerInstanceId: null,
    }));
    assert.deepEqual(summary.compaction, { status, updatedAt: timestamp });
  }
  assert.equal((await read(source.readLatestCompaction)).compaction, undefined);
  for (const _tag of ['ambiguous', 'unavailable'] as const) {
    const summary = await read(({ revision }) => Effect.succeed({ _tag, revision, updatedAt: timestamp }));
    assert.equal(summary.compaction, undefined);
    assert.deepEqual(summary.gaps, ['The latest compaction status could not be established.']);
    assert.equal(squadForProject('project', [summary], false).coverage.actors, 'partial');
  }
  await assert.rejects(read(undefined), { reason: 'undeclared' }, 'a host that breaks its declaration is not reported as a gap');
  await assert.rejects(read(() => Effect.succeed({ _tag: 'absent', revision: 'previous' })),
    (error: FeatureEvidenceError) => error._tag === 'FeatureEvidenceError' && error.reason === 'stale');
  assert.ok(queries.every(row => row.kind !== 'turn-item' || row.turnItemFilter === 'file-changes' ||
    row.turnItemFilter === 'active-tools' || row.turnItemFilter === 'finished-tools'));
  assert.ok(reads.every(row => row.kind !== 'turn-item'));
});

/** Counts every call that a thread read makes to its host. */
function counted(source: Evidence, calls: string[]) {
  const count = <A, E, R>(method: string, read: Effect.Effect<A, E, R>) => Effect.suspend(() => { calls.push(method); return read; });
  return Object.fromEntries(Object.entries(source).map(([method, read]) => [method, method === 'readWorkspace'
    ? count(method, read as Effect.Effect<unknown>)
    : (...args: unknown[]) => count(method, (read as (...args: unknown[]) => Effect.Effect<unknown>)(...args))])) as unknown as Evidence;
}

/** An idle thread of 640 records: 20 runs, 200 calls, 60 edits, 30 delegates, 68 messages and their nodes. */
function longThread() {
  const at = Array.from({ length: 20 }, (_, i) => 'run-' + i);
  const node = (id: string, kind: string, parent: string | null, run: string) => ({ ...executionNode(id, kind, parent), rootNodeId: run + '-root', runId: run, status: 'completed' });
  const calls = Array.from({ length: 200 }, (_, i) => ({ id: 'call-' + i, run: at[i % 20] }));
  const change = (eventType: string, entityId: string | null) => ({ subject: 'thread', eventType, entityId });
  const records = {
    thread: [appThread('lead')],
    run: at.map((id, i) => ({ id, threadId: 'lead', ordinal: i + 1, providerInstanceId: i % 2 ? 'codex' : 'claude',
      modelSelection: { instanceId: 'codex', model: 'fixture' }, providerThreadId: null, userMessageId: 'message-' + i,
      rootNodeId: id + '-root', activeAttemptId: null, status: 'completed', requestedAt: timestamp, startedAt: timestamp,
      completedAt: timestamp, checkpointId: null, contextHandoffId: null })),
    node: [...at.map(id => node(id + '-root', 'root_turn', null, id)),
    ...calls.map(({ id, run }) => node(id + '-node', 'tool_call', run + '-root', run!)),
    ...at.flatMap(id => [0, 1].map(i => node(id + '-step-' + i, 'todo_list', id + '-root', id)))],
    'turn-item': [...calls.map(({ id, run }, i) => fileItem(id, id + '-node', { runId: run, type: 'command_execution', input: 'pnpm test', exitCode: 0,
      output: '\u{1f333}'.repeat(i === 5 ? 140_000 : i % 10 ? 1500 : 20_000) })),
    ...Array.from({ length: 60 }, (_, i) => fileItem('edit-' + i, at[i % 20] + '-root', { runId: at[i % 20], fileName: `src/${i}.ts` })),
    fileItem('compaction', at[0] + '-root', { runId: at[0], type: 'compaction', driver: 'codex', summary: 'Compacted' })],
    subagent: Array.from({ length: 30 }, (_, i) => ({ ...subagentRecord(i, 'completed'), runId: at[i % 20], parentNodeId: at[i % 20] + '-root' })),
    message: Array.from({ length: 68 }, (_, i) => messageReceipt('message-' + i)),
  };
  // The provider changed after this work, so each run record has to name its own.
  const checkoutChanges = [change('thread.created', 'lead'), ...at.map(id => change('run.created', id)),
    ...records['turn-item'].map(({ id }) => change('turn-item.updated', id)), change('thread.provider-switched', 'lead')];
  return { records, options: { checkoutChanges } };
}

test('a long thread takes at most 25 calls to a host with batches, and reads the same', async () => {
  const { records, options } = longThread();
  assert.equal(Object.values(records).flat().length, 640);
  const source = sourceFor('lead', records, false, false, options);
  const single: string[] = [], batched: string[] = [];
  const summary = await Effect.runPromise(readThreadOnce(counted(batchHost(source), batched), ThreadId.make('lead')));
  assert.deepEqual(summary, await Effect.runPromise(readThreadOnce(counted(source, single), ThreadId.make('lead'))));
  assert.equal(summary.actors[0]!.files!.length, 60);
  assert.deepEqual(new Set(summary.actors[0]!.tools!.map(row => row.provider)), new Set(['claude', undefined]));
  assert.ok(summary.gaps.includes('Some tool history exceeded the source read limit.'));
  assert.ok(summary.gaps.includes('The latest compaction status could not be established.'));
  assert.ok(batched.length <= 25, `${batched.length} calls instead of ${single.length}`);
  assert.ok(!batched.includes('readRecord') && !single.includes('readRecords'));
});

test('a record that a batch leaves out is asked for again, read in slices or reported missing', async () => {
  const thread = appThread('lead');
  const node = [executionNode('root', 'root_turn', null), ...['a', 'b', 'c'].map(id => executionNode(id, 'tool_call', 'root'))];
  const edits = ['a', 'b', 'c'].map(id => fileItem('edit-' + id, id, { fileName: `src/${id}.ts` }));
  const read = async (omit?: (id: string, ids: readonly string[]) => unknown, records: Records = { thread: [thread], node, 'turn-item': edits }, options: SourceOptions = {}) => {
    const batches: Batched[] = [], reads: Read[] = [];
    const source = sourceFor('lead', records, false, false, { ...options, reads });
    const expected = await Effect.runPromise(readThreadOnce(source, ThreadId.make('lead')).pipe(Effect.result));
    reads.length = 0;
    const host = batchHost(sourceFor('lead', records, false, false, options), (batch, query) => {
      batches.push(query);
      const left = (row: { id: string }) => omit?.(row.id, query.ids);
      return { ...batch, records: batch.records.filter(row => !left(row)),
        omitted: [...batch.omitted, ...batch.records.filter(left).map(row => ({ id: row.id, reason: left(row) }))] } as Batch;
    });
    const actual = await Effect.runPromise(readThreadOnce({ ...host, readRecord: source.readRecord }, ThreadId.make('lead')).pipe(Effect.result));
    return { expected, actual, batches: batches.filter(({ kind }) => kind === 'turn-item').map(({ ids }) => ids), reads };
  };
  const same = ({ expected, actual }: Awaited<ReturnType<typeof read>>) => {
    assert.ok(Result.isSuccess(expected));
    assert.ok(Result.isSuccess(actual));
    assert.deepEqual(actual.success, expected.success);
  };
  // Only the first record of each call fits.
  const budget = await read((id: string, ids: readonly string[]) => id !== ids[0] && 'budget');
  same(budget);
  assert.deepEqual(budget.batches, [['edit-a', 'edit-b', 'edit-c'], ['edit-b', 'edit-c'], ['edit-c']]);
  assert.deepEqual(budget.reads, []);

  const large = await read((id: string) => id === 'edit-b' && 'too-large');
  same(large);
  assert.deepEqual(new Set(large.reads.map(({ id }) => id)), new Set(['edit-b']));

  const listed: SourceOptions = { queryPage: ({ kind, turnItemFilter }, page) => turnItemFilter !== 'file-changes' ? page
    : { ...page, items: [...page.items, { id: 'gone', runId: 'run', characters: 500 }] } as Page };
  const missing = await read(undefined, undefined, listed);
  same(missing);
  assert.ok(Result.isSuccess(missing.actual));
  assert.ok(missing.actual.success.gaps.includes('Some file history records were unavailable.'));
  assert.deepEqual(missing.reads, []);
});

test('ancestors stop at the same record with and without batches', async () => {
  const chain = (name: string) => Array.from({ length: 45 }, (_, i) => ({ ...executionNode(name + i, 'todo_list', i === 44 ? 'root' : name + (i + 1)), status: 'completed' }));
  const names = ['a', 'b', 'c', 'd', 'e', 'f'];
  const records = { thread: [appThread('lead')], node: [executionNode('root', 'root_turn', null), ...names.flatMap(chain)],
    'turn-item': names.map(name => fileItem('edit-' + name, name + 0, { fileName: `src/${name}.ts` })) };
  const summary = await Effect.runPromise(readThread(sourceFor('lead', records), 'lead'));
  assert.ok(summary.gaps.includes('Some ancestors exceed the display limit.'));
  assert.ok(summary.actors[0]!.files!.length > 0 && summary.actors[0]!.files!.length < names.length);
});

test('a batch from another revision or with the wrong records fails the thread', async () => {
  const records = { thread: [appThread('lead')], node: [executionNode('root', 'root_turn', null)],
    'turn-item': ['a', 'b'].map(id => fileItem('edit-' + id, 'root', { fileName: `src/${id}.ts` })) };
  const read = (change: (batch: Batch) => Batch) => Effect.runPromise(readThreadOnce(batchHost(sourceFor('lead', records),
    (batch, { kind }) => kind === 'turn-item' ? change(batch) : batch), ThreadId.make('lead')));
  const [first, second] = [0, 1].map(i => (batch: Batch) => batch.records[i]!) as [(batch: Batch) => Batch['records'][number], (batch: Batch) => Batch['records'][number]];
  for (const [reason, change] of [
    ['stale', (batch: Batch) => ({ ...batch, revision: 'core:3:1' })],
    ['internal', (batch: Batch) => ({ ...batch, records: [first(batch)] })],
    ['internal', (batch: Batch) => ({ ...batch, records: [first(batch), first(batch), second(batch)] })],
    ['internal', (batch: Batch) => ({ ...batch, records: [first(batch), { ...second(batch), id: 'edit-foreign' }] })],
    ['internal', (batch: Batch) => ({ ...batch, omitted: [{ id: 'edit-a', reason: 'not-found' }] })],
    ['internal', (batch: Batch) => ({ ...batch, records: [], omitted: batch.records.map(({ id }) => ({ id, reason: 'budget' })) })],
    ['internal', (batch: Batch) => ({ ...batch, records: batch.records.map(row => ({ ...row, json: row.json.slice(0, -1) })) })],
  ] as [ErrorReason, (batch: Batch) => Batch][]) await assert.rejects(read(change), { reason });
  // Two bodies under each other's IDs are not the records that were asked for.
  const swapped = await read((batch: Batch) => ({ ...batch, records: [{ ...first(batch), id: 'edit-b' }, { ...second(batch), id: 'edit-a' }] }));
  assert.equal(swapped.actors[0]!.files, undefined);
  assert.ok(swapped.gaps.includes('Some file history records did not match their source identity.'));
});

/**
 * A T3 host with one event sequence. Every change of a thread or the project is an event and raises revisions, and a
 * trim raises them all. A child's thread does not record a change of its delegation, and nothing records that a
 * checkout's path leads elsewhere.
 */
function trimmingHost() {
  type Thread = { changed: number; title: string; parent: string | null; account: string; archived: boolean; gone: boolean };
  const threads = new Map<string, Thread>(), clock = manualClock();
  // The worker sees a thread that arrives while it runs.
  const ids: string[] = [], reads: string[] = [];
  let log: { sequence: number; threadId: string | null }[] = [];
  let resyncs = 0, identities = 0;
  let sequence = 0, floor = 0, projectChanged = 0, folder = workspaceRoot, target = 'a';
  let failing: (id: string) => boolean = () => false, during = () => {};
  const event = (threadId: string | null) => {
    log.push({ sequence: ++sequence, threadId });
    if (threadId === null) projectChanged = sequence;
    else threads.get(threadId)!.changed = sequence;
  };
  const revision = (id: string) => 'core:2:' + Math.max(threads.get(id)!.changed, projectChanged, floor);
  const recordsOf = (id: string): Records => {
    const { title, parent } = threads.get(id)!, own = { threadId: id, runId: null };
    return {
      thread: [appThread(id, { title, ...(parent !== null && { forkedFrom: { type: 'node', nodeId: 'task-' + id },
        lineage: { parentThreadId: parent, relationshipToParent: 'subagent', rootThreadId: parent } }) })],
      node: [{ ...executionNode('root-' + id, 'root_turn', null), ...own, rootNodeId: 'root-' + id }],
      'turn-item': [fileItem('edit-' + id, 'root-' + id, own)],
      subagent: [...threads].filter(([, child]) => child.parent === id).map(([child, { account }]) => ({
        ...subagentRecord(0, 'completed', child), id: 'task-' + child, threadId: id, providerInstanceId: account })),
      ...(id === 'busy' && { run: [{ id: 'run', threadId: id, status: 'running' }] }),
    };
  };
  const threadSource = (id: string): Evidence => {
    const refuse = (reason: ErrorReason) => Effect.fail(new FeatureEvidenceError({ reason }));
    const at = <Q extends { revision?: string | undefined }, A extends { revision: string }>(ask: (query: Q) => Effect.Effect<A, FeatureEvidenceError>) =>
      (query: Q) => Effect.suspend(() => {
        during();
        if (query.revision !== undefined && query.revision !== revision(id)) return refuse('stale');
        const answered = revision(id);
        return ask({ ...query, ...(query.revision !== undefined && { revision: 'core:2:1' }) }).pipe(Effect.map(page => ({ ...page, revision: answered })));
      });
    const inner = sourceFor(id, recordsOf(id));
    return { ...inner,
      readWorkspace: Effect.suspend(() => threads.get(id)!.gone ? refuse('invalid-scope') : failing(id) ? refuse('unavailable')
        : Effect.map(sourceFor(id, recordsOf(id), threads.get(id)!.archived).readWorkspace, workspace => ({ ...workspace,
          revision: revision(id), watermark: sequence, workspaceRoot: folder, cwd: folder }))),
      query: at((query: Parameters<Evidence['query']>[0]) => {
        if (query.kind === 'thread') reads.push(id);
        return sourceFor(id, recordsOf(id)).query(query);
      }),
      readRecord: at((query: Parameters<Evidence['readRecord']>[0]) => sourceFor(id, recordsOf(id)).readRecord(query)),
      // No event of the past is left, so no read depends on when it happens.
      readChanges: ({ afterSequence, throughSequence = sequence }) => Effect.succeed({ items: [], nextSequence: afterSequence, throughSequence,
        prunedThroughSequence: throughSequence, completeness: 'resync-required' }),
      readCheckoutIdentity: asked => Effect.suspend(() => {
        identities++;
        if (asked !== revision(id)) return refuse('stale');
        return target === '' ? refuse('unavailable')
          : Effect.succeed({ digest: createHash('sha256').update(target).digest('hex'), binding: 'b'.repeat(64) });
      }),
    };
  };
  const window = (cursor: string | undefined): Window => {
    const [after = -1, seen = -1, pinned] = cursor?.split('/').map(Number) ?? [];
    const through = pinned ?? sequence;
    const items = after < floor ? [] : log.filter(row => row.sequence > after && row.sequence <= through);
    if (after < floor || (seen !== floor && items.length === 0)) {
      resyncs++;
      return { cursor: sequence + '/' + floor, watermark: sequence, completeness: 'resync-required', items: [] };
    }
    const more = items.length > 2, page = items.slice(0, 2);
    return { cursor: more ? [page[1]!.sequence, seen, through].join('/') : through + '/' + seen, watermark: through,
      completeness: more ? 'more' : 'complete', items: page.map(({ threadId }) => ({ threadId,
        membership: threadId !== null && threads.get(threadId)!.gone ? 'removed' : 'present' })) };
  };
  const live = (id: string): Live => ({ archived: threads.get(id)!.archived, deleted: threads.get(id)!.gone });
  const run = async (store: Store, options: RunOptions & { failAt?: number } = {}) => {
    reads.length = identities = 0;
    await store.run(ids, options.failAt, { threadSource, window, live, clock, ...options });
    return [...new Set(reads)].sort();
  };
  return {
    threads, clock, run, event,
    add(id: string, parent: string | null = null) {
      threads.set(id, { changed: 0, title: id, parent, account: 'codex', archived: false, gone: false });
      ids.push(id);
      event(id);
      if (parent !== null) event(parent);
    },
    edit(id: string) { threads.get(id)!.title += '+'; event(id); },
    /** Another account resumes the subagent. Only the parent records that. */
    resume(id: string) { const child = threads.get(id)!; child.account += '_x'; event(child.parent); },
    set(id: string, state: Partial<Pick<Thread, 'archived' | 'gone'>>) { Object.assign(threads.get(id)!, state); event(id); },
    move() { folder += '-moved'; event(null); },
    /** The same path leads to another checkout, which no event says. */
    retarget(to = target + '+') { target = to; },
    get identities() { return identities; },
    trim(through = sequence) { floor = Math.max(floor, through); log = log.filter(row => row.sequence > floor); },
    get sequence() { return sequence; },
    /** The worker sees an event of another project, and then T3 trims up to it. Returns the threads that this reads again. */
    async day(store: Store) {
      sequence++;
      await run(store);
      this.trim();
      const before = resyncs, again = await run(store);
      assert.ok(resyncs > before);
      return again;
    },
    fail(which: typeof failing) { failing = which; },
    meanwhile(change: () => void) { during = change; },
    /** The saved rows without how far each read could see, and those of a worker that starts from nothing. */
    async compare(store: Store) {
      const rows = (from: Store) => threadKeys(from).map(key => { const { revision: _r, watermark: _w, ...row } = from.records.get(key)!; return [key, row]; });
      const whole = workerStore();
      await run(whole);
      assert.deepEqual(rows(store), rows(whole));
    },
  };
}

test('after T3 trims its events, only threads that may have changed are read again', async () => {
  const host = trimmingHost(), store = workerStore();
  for (const id of ['lead', 'other', 'plain']) host.add(id);
  for (const id of ['child', 'sister']) host.add(id, 'lead');
  const all = [...host.threads.keys()].sort();
  assert.deepEqual(await host.run(store), all, 'a first install reads every thread');
  assert.deepEqual(await host.day(store), []);
  await host.compare(store);

  host.edit('other');
  assert.deepEqual(await host.run(store), ['other'], 'an event reads its own thread');
  assert.deepEqual(await host.day(store), []);
  // The trim also removes the event, so nothing shows which thread it was.
  host.edit('other');
  host.trim();
  assert.deepEqual(await host.run(store), all);

  host.resume('child');
  assert.deepEqual(await host.run(store), ['lead']);
  assert.deepEqual(await host.day(store), ['child', 'sister'], 'a delegation is on the parent, whose event did not name the child');
  assert.deepEqual(await host.day(store), []);
  await host.compare(store);

  // T3 can also refuse the cursor while the parent's event is still unread.
  host.resume('child');
  store.records.set('checkpoint', { ...checkpointOf(store)!, cursor: 'broken' } as unknown as Stored);
  assert.deepEqual(await host.run(store), ['child', 'lead', 'sister']);
  await host.compare(store);

  host.move();
  assert.deepEqual(await host.run(store), [], 'an event of the project names no thread');
  assert.deepEqual(await host.day(store), all);
  assert.deepEqual(await host.day(store), []);
  await host.compare(store);

  host.set('other', { archived: true });
  await host.run(store);
  host.set('other', { archived: false });
  assert.deepEqual(await host.run(store), ['other']);
  assert.deepEqual(await host.day(store), []);

  host.edit('plain');
  host.fail(id => id === 'plain');
  await host.run(store);
  host.trim();
  await host.run(store);
  host.fail(() => false);
  // A restart reads it at once, so take away the list that says so. Its row still does.
  const { unread: _unread, ...checkpoint } = checkpointOf(store) as Stored & Checkpoint & { unread: unknown };
  store.records.set('checkpoint', checkpoint as unknown as Stored);
  assert.deepEqual(await host.day(store), ['plain'], 'a thread that could not be read');
  await host.compare(store);

  assert.equal((await host.day(store)).length, 0);
  assert.equal(host.identities, 1, 'threads of one checkout share its check');
  host.retarget();
  assert.deepEqual(await host.run(store), [], 'no event says that a path leads to another checkout');
  assert.deepEqual(await host.day(store), all);
  assert.deepEqual(await host.day(store), []);
  await host.compare(store);
  host.retarget('');
  assert.deepEqual(await host.day(store), all, 'nor that it cannot be verified');
  assert.deepEqual(await host.day(store), all, 'which stays so');
  host.retarget('a');
  assert.deepEqual(await host.day(store), all);

  // Whatever no check shows is read once a week.
  const days = [];
  for (let i = 0; i < 14; i++) {
    host.clock.advance(24 * 60 * 60 * 1000);
    days.push((await host.day(store)).length);
  }
  assert.deepEqual(days, [0, 0, 0, 0, 0, 0, 5, 0, 0, 0, 0, 0, 0, 5]);
  await host.compare(store);
});

test('a new row format, a new cache or a checkpoint without a rebuild time reads every thread', async () => {
  const host = trimmingHost(), store = workerStore();
  for (const id of ['one', 'two', 'three']) host.add(id);
  const all = [...host.threads.keys()].sort();
  await host.run(store);
  for (const old of [{ rowFormat: undefined }, { rowFormat: 1 }, { cache: 'older-worker' }, { rebuiltAt: undefined }, { watermark: undefined }]) {
    const checkpoint = { ...checkpointOf(store)!, ...old };
    for (const key of Object.keys(old) as (keyof typeof old)[]) if (checkpoint[key] === undefined) delete checkpoint[key];
    store.records.set('checkpoint', checkpoint as unknown as Stored);
    checkpoint.cursor = 'broken';
    assert.deepEqual(await host.run(store), all, Object.keys(old)[0]);
    assert.deepEqual(await host.day(store), [], 'and then it is current');
  }
});

test('a full rebuild counts as one, however often it was interrupted', async () => {
  const host = trimmingHost(), store = workerStore();
  for (let i = 0; i < 200; i++) host.add('thread-' + i);
  for (const commits of [1, 2]) await host.run(store, { failAt: commits });
  assert.equal(checkpointOf(store)!.cursor, null);
  const rest = await host.run(store);
  assert.ok(rest.length > 0 && rest.length < 200, `${rest.length} threads were left`);
  assert.deepEqual(await host.day(store), []);
  await host.compare(store);
  // An interrupted pass that keeps rows goes on keeping them.
  for (const id of host.threads.keys()) if (!id.endsWith('7')) host.edit(id);
  store.records.set('checkpoint', { ...checkpointOf(store)!, cursor: 'broken' } as unknown as Stored);
  await host.run(store, { failAt: store.commits.length + 1 });
  assert.equal((await host.run(store)).some(id => id.endsWith('7')), false);
  await host.compare(store);
});

test('rows that a trim leaves in place equal those of a full rebuild', { timeout: 120_000 }, async () => {
  let kept = 0;
  for (let seed = 1; seed <= 40; seed++) {
    let state = seed * 7919;
    const random = (below: number) => (state = (state * 48271) % 2147483647) % below;
    const host = trimmingHost(), store = workerStore();
    host.add('busy');
    for (let i = 0; i < 8; i++) host.add('t' + i, i > 4 ? 't' + (i - 5) : null);
    const change = () => {
      const ids = [...host.threads.keys()].filter(id => id !== 'busy'), id = ids[random(ids.length)]!, thread = host.threads.get(id)!;
      const kind = random(12);
      if (kind < 4) host.edit(id);
      else if (kind < 6 && thread.parent !== null) host.resume(id);
      else if (kind < 8) host.set(id, { archived: !thread.archived });
      else if (kind === 8) host.set(id, { gone: !thread.gone });
      else if (kind === 9) host.add('new' + ids.length, random(2) ? id : null);
      else if (kind === 10 && random(3) === 0) host.move();
      else if (kind === 10 && random(2)) host.retarget();
      else host.trim(random(host.sequence + 1));
    };
    await host.run(store);
    for (let step = 0; step < 6; step++) {
      for (let i = random(4); i > 0; i--) change();
      // Changes also land between two pages and in the middle of a read.
      let budget = random(3);
      host.meanwhile(() => { if (budget > 0 && random(25) === 0) { budget--; change(); } });
      host.fail(random(3) === 0 ? id => id === 't1' : () => false);
      if (random(3) === 0) {
        host.trim();
        host.edit('busy');
        host.trim();
        await host.run(store, { failAt: store.commits.length + random(2) });
      }
      const wakes = Array.from({ length: random(3) }, () => null);
      await host.run(store, { wakes, onReady: async () => { if (random(2)) change(); } });
      host.meanwhile(() => {});
      host.fail(() => false);
      const reread = await host.day(store);
      kept += threadKeys(store).length - reread.length;
      await host.compare(store);
    }
  }
  assert.ok(kept > 500, `${kept} rows were kept`);
});

const claudeTool = (id: string) => ({ driver: 'claudeAgent', nativeId: 'native-' + id, strength: 'strong' });
const second = (index: number) => new Date(Date.parse(timestamp) + index * 1000).toISOString();
/** An edit as T3 records Claude's: an absolute path and no list of changes. */
const claudeEdit = (id: string, index: number, file: string, details: Fields = {}) => fileItem(id, id, {
  fileName: file, nativeItemRef: claudeTool(id), startedAt: second(index), completedAt: second(index), updatedAt: second(index), ...details });
const toolNodes = (items: readonly { id: string }[], details: Fields = {}) => items.map(({ id }) => ({
  ...executionNode(id, 'tool_call', 'root'), status: 'completed', ...details }));
/** Where the world puts each agent, from what T3 recorded. */
async function placesOf(ids: readonly string[], records: Records, options: SourceOptions = {}) {
  const threads = await Promise.all(ids.map(id => Effect.runPromise(readThread(sourceFor(id, records, false, false, options), id))));
  const { actors, operations } = squadForProject('project', threads, false);
  return new Map(actors.map(actor => {
    const place = observedDestination({ actor, active: operations.filter(row => row.actorId === actor.id) });
    return [actor.id, place && [place.reason, place.path]];
  }));
}
const lead = threadKey('lead');

test('an edit keeps its place when T3 names the thread while its turn runs, or records no continuous history', async () => {
  const items = [claudeEdit('edit', 1, workspaceRoot + '/src/readPages.ts')];
  const records = { thread: [appThread('lead')], 'turn-item': items,
    node: [{ ...executionNode('root', 'root_turn', null), status: 'running' }, ...toolNodes(items)] };
  const row = (eventType: string, entityId: string) => ({ subject: 'thread', eventType, entityId });
  // The title arrives seconds after the first message, in the middle of the first turn.
  const named = [row('thread.created', 'lead'), row('run.created', 'run'), row('run.updated', 'run'),
    row('turn-item.updated', 'edit'), row('thread.metadata-updated', 'lead')];
  for (const changes of [named, []])
    assert.deepEqual((await placesOf(['lead'], records, { changes })).get(lead), ['Last edit', 'src/readPages.ts']);
  // A relative path proves no checkout, and a path in another folder is not in this one.
  for (const file of ['src/readPages.ts', '/fixtures/elsewhere/trace/src/readPages.ts'])
    assert.equal((await placesOf(['lead'], { ...records, 'turn-item': [claudeEdit('edit', 1, file)] }, { changes: named })).get(lead), undefined);
});

test('a search, an outside file or an unknown tool after an edit does not take the agent from the file it edited', async () => {
  const edit = claudeEdit('edit', 1, workspaceRoot + '/src/readPages.ts');
  const tool = (id: string, index: number, details: Fields) => claudeEdit(id, index, 'unused', { type: 'dynamic_tool', input: {}, ...details });
  const outside = { file_path: '/fixtures/memory/notes.md' };
  const later = [
    tool('grep', 2, { toolName: 'Grep', input: { pattern: 'private' } }),
    tool('read', 3, { toolName: 'Read', input: outside }),
    tool('todo', 4, { toolName: 'TodoWrite' }),
    claudeEdit('outside', 5, outside.file_path),
  ];
  const place = async (items: readonly { id: string }[], options?: SourceOptions) => (await placesOf(['lead'], { thread: [appThread('lead')],
    'turn-item': items, node: [executionNode('root', 'root_turn', null), ...toolNodes(items)] }, options)).get(lead);
  assert.deepEqual(await place([edit, ...later]), ['Last edit', 'src/readPages.ts']);
  // Several edits in one turn: the agent stands at the last one to complete, in whatever order T3 lists them.
  assert.deepEqual(await place([claudeEdit('z', 2, workspaceRoot + '/src/second.ts'), edit, ...later]), ['Last edit', 'src/second.ts']);
  // More tool output than one read admits says nothing about the edits.
  const loud = Array.from({ length: 6 }, (_, i) => tool('loud-' + i, 10 + i, { toolName: 'Read', input: outside, output: 'x'.repeat(100_000) }));
  assert.deepEqual(await place([edit, ...loud]), ['Last edit', 'src/readPages.ts']);
  // An edit that T3 recorded without its file can be anywhere, so the earlier one is no longer the last.
  assert.equal(await place([edit, claudeEdit('nameless', 6, 'Edit result')]), undefined);
});

test('a delegated agent stands at the file it edited, whichever thread recorded the edit', async () => {
  const own = { threadId: 'child', runId: null };
  const thread = [appThread('lead'), appThread('child', {
    lineage: { parentThreadId: 'lead', relationshipToParent: 'subagent', rootThreadId: 'lead' } })];
  const file = workspaceRoot + '/src/delegated.ts';
  const childNodes = [{ ...executionNode('child-root', 'root_turn', null), ...own, rootNodeId: 'child-root' },
    { ...executionNode('edit', 'tool_call', 'child-root'), ...own, rootNodeId: 'child-root', status: 'completed' }];
  const inChild = { thread, subagent: [subagentRecord(0, 'running', 'child')], node: [executionNode('root', 'root_turn', null), ...childNodes],
    'turn-item': [claudeEdit('edit', 1, file, own)] };
  const inParent = { thread, subagent: [subagentRecord(0, 'running', 'child')],
    node: [executionNode('root', 'root_turn', null), { ...executionNode('edit', 'tool_call', 'child-0'), status: 'completed' }],
    'turn-item': [claudeEdit('edit', 1, file)] };
  // T3 updates a subagent's thread whenever its model or title becomes known.
  const changes = ['child', 'lead'].map(id => ({ subject: 'thread', eventType: 'thread.metadata-updated', entityId: id }));
  for (const records of [inChild, inParent]) for (const options of [{}, { changes }]) {
    const places = await placesOf(['lead', 'child'], records, options);
    assert.deepEqual(places.get(threadKey('child')), ['Last edit', 'src/delegated.ts']);
    assert.equal(places.get(lead), undefined, 'the parent did not edit it');
  }
});

test('an edit in progress names its file as soon as T3 does, and never a placeholder', async () => {
  const running = { status: 'running', completedAt: null };
  const target = async (fileName: string, details: Fields = {}, options?: SourceOptions) => {
    const items = [claudeEdit('edit', 1, fileName, { ...running, ...details })];
    const summary = await Effect.runPromise(readThread(sourceFor('lead', { thread: [appThread('lead')], 'turn-item': items,
      node: [executionNode('root', 'root_turn', null), ...toolNodes(items, { status: 'running' })] }, false, false, options), 'lead'));
    const place = observedDestination({ actor: squadForProject('project', [summary], false).actors[0]!, active: summary.operations });
    const named = summary.operations[0]!.target;
    return { named: named && [named.path, named.more], place: place && [place.reason, place.path] };
  };
  const file = workspaceRoot + '/src/readPages.ts';
  assert.deepEqual(await target(file), { named: ['src/readPages.ts', undefined], place: ['Editing now', 'src/readPages.ts'] });
  // T3 writes these while Claude is still writing the call.
  for (const placeholder of ['file', 'Edit result'])
    assert.deepEqual(await target(placeholder), { named: undefined, place: undefined });
  // A change to several files names one and counts the rest. It is in no single place.
  const several = { nativeItemRef: null, changes: ['a.ts', 'b.ts', 'c.ts'].map(path => ({ operation: 'update', path })) };
  assert.deepEqual(await target('a.ts', several), { named: ['a.ts', 2], place: undefined });
  // Without a proven checkout the file is still known, but not where it is.
  const unproven = { nativeItemRef: null, changes: [{ operation: 'update', path: 'src/readPages.ts' }] };
  assert.deepEqual(await target('unused', unproven, { changes: [] }), { named: ['src/readPages.ts', undefined], place: undefined });
});

test('a roster row too large for its budget never calls an older edit the last one', async () => {
  const wide = (index: number, size: number) => claudeEdit('wide-' + index, index, `${workspaceRoot}/src/${'w'.repeat(size)}${index}.ts`);
  const items = [claudeEdit('small', 1, workspaceRoot + '/src/small.ts'), ...Array.from({ length: 60 }, (_, i) => wide(i + 2, 1500))];
  const store = workerStore();
  await store.run(['lead'], undefined, { records: { thread: [appThread('lead')], 'turn-item': items,
    node: [executionNode('root', 'root_turn', null), ...toolNodes(items)] }, onReady: async () => {
    const { threads: [summary] } = await readSquadPage(store);
    const [actor] = squadForProject('project', [summary!], false).actors;
    assert.ok(actor!.files!.length < items.length, 'the row was cut');
    assert.match(observedDestination({ actor: actor!, active: [] })!.path!, /w61\.ts$/);
  } });
});

test('a request says which file or command it is about, from the call that waits for it', async () => {
  const claude = claudeTool('edit');
  const pendingRequest = (id: string, nodeId: string, kind: string, at = timestamp) => ({ id, nodeId, providerTurnId: null, nativeRequestRef: null, kind,
    status: 'pending', responseCapability: { type: 'live', providerSessionId: 'session' }, createdAt: at, resolvedAt: null });
  const ask = (id: string, requestKind: string, prompt: string) => fileItem('ask-' + id, 'wait-' + id,
    { type: 'approval_request', requestId: id, requestKind, prompt, status: 'waiting', completedAt: null });
  const waits = (id: string, parentNodeId: string, nativeItemRef: object | null) =>
    ({ ...executionNode('wait-' + id, 'approval_request', parentNodeId), status: 'waiting', nativeItemRef });
  const running = { status: 'running', completedAt: null };
  const target = async (file: string, wait: object, items: object[] = []) => {
    const summary = await Effect.runPromise(readThread(sourceFor('lead', { thread: [appThread('lead')],
      node: [{ ...executionNode('root', 'root_turn', null), status: 'running' },
        { ...executionNode('edit', 'tool_call', 'root'), nativeItemRef: claude }, wait],
      'runtime-request': [pendingRequest('request-1', 'wait-request-1', 'file-change')],
      'turn-item': [claudeEdit('edit', 1, file, running), ask('request-1', 'file-change', 'Edit: ' + file), ...items] }), 'lead'));
    return summary.requests[0]!.target;
  };
  const file = workspaceRoot + '/src/readPages.ts';
  // Claude and Codex put the request below its call. An ACP agent gives both the same native item.
  assert.deepEqual(await target(file, waits('request-1', 'edit', null)), { kind: 'file', path: 'src/readPages.ts' });
  assert.deepEqual(await target(file, waits('request-1', 'root', claude)), { kind: 'file', path: 'src/readPages.ts' });
  assert.deepEqual(await target('/etc/private/hosts', waits('request-1', 'edit', null)), { kind: 'file', path: 'hosts', outside: true });
  assert.equal(await target(file, waits('request-1', 'root', null)), undefined, 'an unrelated call names nothing');

  const command = await Effect.runPromise(readThread(sourceFor('lead', { thread: [appThread('lead')],
    node: [executionNode('root', 'root_turn', null), waits('request-1', 'root', null)],
    'runtime-request': [pendingRequest('request-1', 'wait-request-1', 'command')],
    'turn-item': [ask('request-1', 'command', 'pnpm test')] }), 'lead'));
  assert.deepEqual(command.requests.map(({ at, target }) => [at, target]), [[timestamp, { kind: 'command', text: 'pnpm test' }]]);
});
