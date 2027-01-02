import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  OrchestrationV2ExecutionNodeJson, OrchestrationV2RunJson, OrchestrationV2TurnItemJson,
} from '@t3tools/contracts';
import { test } from '@rstest/core';
import { FeatureContextInvocation, FeatureContextRequest, type FeatureContextItem } from '@t3tools/plugin-api/feature-context';
import {
  FeatureEvidence, FeatureEvidenceError, type FeatureEvidenceChangesQuery, type FeatureEvidenceQuery,
  type FeatureEvidenceRecordQuery,
} from '@t3tools/plugin-api/feature-evidence';
import { FeatureProjectStorage, FeatureProjectStorageError } from '@t3tools/plugin-api/feature-project-storage';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as Cause from 'effect/Cause';
import * as Context from 'effect/Context';
import * as DateTime from 'effect/DateTime';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Schema from 'effect/Schema';
import { decisionContext } from '../../src/context.ts';
import { findScoutEdit } from '../../src/scout.ts';
import { evidenceHost, hostOptions, scope as hostScope, sibling } from '../evidenceHost.mjs';

const scope = { environmentId: 'environment', projectId: 'project', threadId: 'reader' };
const decodeRequest = Schema.decodeUnknownSync(FeatureContextRequest);
const request = {
  scope, runId: 'current-run', attemptId: 'current-attempt', messageId: 'scout-message',
  providerThreadId: 'provider', phase: 'start', text: 'tracedecay scout',
};
const after = (time: string, delta: number) => new Date(Date.parse(time) + delta).toISOString();
const digest = (cwd: string) => createHash('sha256').update(cwd).digest('hex');
const path = 'src/lib.rs';

const decodeCitedEdit = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  edit: Schema.Struct({ id: Schema.String }),
})));
const citation = (item: FeatureContextItem) => item.text.split('\n').at(-1) ?? '';

// Records a test can make invalid. T3 stores them as JSON, so the plugin must check what it reads.
interface Row { id: string }
interface MessageFlags { scheduledTaskId?: string }
interface RunFlags { delegatedTaskId?: string; delegatedCompletion?: object; routingCoordinator?: object }
interface FileFlags {
  changes?: { operation: string; path: string; oldPath?: string }[];
  operation?: string;
  deferredWork?: object;
  toolNonExecutionKind?: string;
}
interface Change { sequence: number; subject: string; eventType: string; entityId?: string }
interface Controls {
  coverage: string;
  page: string;
  record: string;
  revision: number;
  receipts: object[];
  evidenceReads: number;
  noteReads: number;
  checkoutBinding: string;
  failWorkspace?: FeatureEvidenceError['reason'];
  failChanges?: FeatureEvidenceError['reason'];
  failPage?: FeatureEvidenceError['reason'];
  failNotes?: FeatureProjectStorageError['reason'];
  children?: object;
  recordRevision?: string;
  blockEdit?: Effect.Effect<never, FeatureEvidenceError>;
  onDecisionRead?: () => void;
  onDeliveryRead?: () => void;
  pages?: object[];
}
type Fixture = ReturnType<typeof fixture>;

function fixture({ age = 5_000, phase = 'start', legacyEvidence = false } = {}) {
  const input = decodeRequest({ ...request, phase });
  const messageAt = new Date(Date.now() - 1_000).toISOString();
  const editedAt = after(messageAt, -age);
  const startedAt = after(editedAt, -2_000);
  const runId = phase === 'start' ? 'previous-run' : input.runId;
  const runStatus = phase === 'start' ? 'completed' : 'running';
  const node = {
    threadId: scope.threadId, runId, rootNodeId: 'root', providerThreadId: 'provider',
    providerTurnId: 'native-turn', nativeItemRef: null, runtimeRequestId: null, checkpointScopeId: null,
    startedAt, completedAt: editedAt,
  };
  const workspace = {
    scope, revision: 'r1', watermark: 25, workspaceRoot: '/project', cwd: '/linked-checkout',
    worktreePath: '/linked-checkout', branch: 'topic', projectArchived: false, threadArchived: false,
    projectDeleted: false, threadDeleted: false,
  };
  const messageFlags: MessageFlags = {};
  const runFlags: RunFlags = {};
  const fileFlags: FileFlags = { changes: [{ operation: 'update', path }] };
  const message = {
    id: input.messageId, threadId: scope.threadId, runId: input.runId, nodeId: null, role: 'user',
    createdBy: 'user', creationSource: 'web', text: input.text, streaming: false,
    attachments: [], createdAt: messageAt, updatedAt: messageAt, ...messageFlags,
  };
  const run = {
    id: runId, threadId: scope.threadId, ordinal: 1, providerInstanceId: 'codex',
    modelSelection: { instanceId: 'codex', model: 'default' }, providerThreadId: 'provider',
    userMessageId: 'original-message', rootNodeId: 'root', activeAttemptId: input.attemptId,
    status: runStatus, requestedAt: startedAt, startedAt, completedAt: phase === 'start' ? editedAt : null,
    checkpointId: null, contextHandoffId: null, ...runFlags,
  };
  const file = {
    ...node, id: 'edit', type: 'file_change', nodeId: 'tool', parentItemId: null, ordinal: 1,
    status: 'completed', title: null, updatedAt: editedAt, fileName: path,
    ...fileFlags, diffStr: 'private transcript material',
  };
  const tool = { ...node, id: 'tool', kind: 'tool_call', parentNodeId: 'root', status: 'completed', countsForRun: false };
  const root = { ...node, id: 'root', kind: 'root_turn', parentNodeId: null, status: runStatus, countsForRun: true };
  const changes: Change[] = [
    { sequence: 2, subject: 'thread', eventType: 'run.created', entityId: run.id },
    { sequence: 9, subject: 'thread', eventType: 'turn-item.updated', entityId: file.id },
  ];
  const saved = {
    path, worktree: digest(workspace.cwd), digest: 'a'.repeat(64), note: 'Keep the API stable.',
    authoredAt: startedAt, threadId: 'author', revision: 2,
  };
  const notes = [
    { ...saved, revision: 3, worktree: digest(workspace.workspaceRoot), note: 'Different checkout' },
    saved,
    { ...saved, revision: 1, note: 'Older decision' },
  ];
  const files = [file];
  const controls: Controls = {
    coverage: 'complete', page: 'complete', record: 'complete', revision: 3, receipts: [],
    evidenceReads: 0, noteReads: 0, checkoutBinding: digest(workspace.cwd),
  };
  const state = { input, workspace, message, run, file, files, tool, root, changes, saved, notes, ...controls };
  const tables = new Map<string, readonly Row[]>([
    ['message', [message]], ['run', [run]], ['turn-item', files], ['node', [tool, root]],
  ]);
  const evidence = {
    ...(legacyEvidence ? {} : { readCheckoutIdentity: (revision: string) => revision === workspace.revision
      ? Effect.succeed({ digest: digest(workspace.cwd), binding: state.checkoutBinding })
      : Effect.fail(new FeatureEvidenceError({ reason: 'stale' })) }),
    readWorkspace: Effect.suspend(() => {
      state.evidenceReads++;
      return state.failWorkspace
        ? Effect.fail(new FeatureEvidenceError({ reason: state.failWorkspace }))
        : Effect.sync(() => ({ ...workspace }));
    }),
    readChanges: ({ throughSequence }: FeatureEvidenceChangesQuery) => state.failChanges
      ? Effect.fail(new FeatureEvidenceError({ reason: state.failChanges }))
      : Effect.succeed({ completeness: state.coverage, throughSequence, items: changes }),
    query: ({ kind, runId, turnItemFilter, revision, limit, activeOnly }: FeatureEvidenceQuery) => state.failPage
      ? Effect.fail(new FeatureEvidenceError({ reason: state.failPage }))
      : Effect.sync(() => {
      assert.equal(runId, run.id);
      if (kind === 'subagent') {
        assert.equal(activeOnly, undefined);
        assert.equal(limit, 1);
        return { completeness: 'complete', revision, nextCursor: null, items: [], ...state.children };
      }
      assert.equal(kind, 'turn-item');
      assert.equal(turnItemFilter, 'file-changes');
      return {
        completeness: state.page, revision, nextCursor: state.page === 'complete' ? null : 'more',
        items: files.map(row => ({ id: row.id, runId: row.runId, characters: JSON.stringify(row).length })),
      };
    }),
    readRecord: ({ kind, id, revision }: FeatureEvidenceRecordQuery) => Effect.suspend(() => {
      if (kind === 'turn-item' && state.blockEdit) return state.blockEdit;
      const row = tables.get(kind)?.find(row => row.id === id);
      if (!row) return Effect.fail(new FeatureEvidenceError({ reason: 'not-found' }));
      return Effect.succeed({
        revision: state.recordRevision ?? revision, completeness: state.record, nextOffset: null, json: JSON.stringify(row),
      });
    }),
  };
  const storage = {
    // The project never opted in to automatic recall.
    read: () => Effect.succeed({ revision: 0, record: null }),
    scan: () => Effect.succeed({ revision: 0, entries: [], nextCursor: null }),
    list: (id: string, { prefix }: { prefix: string }) => state.failNotes
      ? Effect.fail(new FeatureProjectStorageError({ reason: state.failNotes }))
      : Effect.sync(() => {
      assert.equal(id, 'decisions');
      state.noteReads++;
      state.onDecisionRead?.();
      return {
        revision: state.revision, complete: true, records: notes.filter(note => prefix === `${note.path.length}/${note.path}/`)
          .map(note => ({ key: prefix + String(Number.MAX_SAFE_INTEGER - note.revision).padStart(16, '0'), value: note })),
      };
    }),
  };
  // The contributor reads only these members of the host services.
  const services = Context.makeUnsafe<unknown>(new Map<string, unknown>([
    [FeatureEvidence.key, evidence], [FeatureProjectStorage.key, storage], [FeatureServiceInvocation.key, {}],
    [FeatureContextInvocation.key, { queryDeliveries: () => Effect.sync(() => {
      state.onDeliveryRead?.();
      return state.pages ? state.pages.shift() : { coverage: 'complete', nextCursor: null, items: state.receipts };
    }) }],
  ]));
  const runWithHost = Effect.runPromiseWith(services);
  return Object.assign(state, {
    collect: (turn = input) => runWithHost(decisionContext.collect(turn)),
    revalidate: (items: readonly FeatureContextItem[], turn = input) => runWithHost(decisionContext.revalidate(turn, items)),
    fork: () => Effect.runForkWith(services)(decisionContext.collect(input)),
  });
}

function firstChange({ file }: Fixture) {
  const change = file.changes?.[0];
  assert.ok(change);
  return change;
}

for (const phase of ['start', 'steer']) {
  test(`Scout cites the latest saved decision for the owned edit at ${phase}`, async () => {
    const state = fixture({ phase });
    const [item, ...others] = await state.collect();
    assert.deepEqual(others, []);
    assert.ok(item);
    assert.equal(item.sourceId, 'decisions/2');
    assert.match(item.text, /File freshness is unverified/);
    assert.doesNotMatch(item.text, /private transcript material|Different checkout|Older decision/);
    assert.deepEqual(JSON.parse(citation(item)), {
      edit: { id: 'edit', completedAt: state.file.completedAt },
      decision: { ...state.saved, source: 'unavailable' },
    });
    assert.equal(await state.revalidate([item]), true);
  });
}

test('Scout selects the newest edit and withholds when two edits tie', async () => {
  const state = fixture();
  const olderTime = after(state.file.updatedAt, -500);
  const older = { ...state.file, id: 'earlier-edit', completedAt: olderTime, updatedAt: olderTime };
  state.files.push(older);
  state.changes.splice(1, 0, { sequence: 8, subject: 'thread', eventType: 'turn-item.updated', entityId: older.id });

  const [selected] = await state.collect();
  assert.ok(selected);
  assert.equal(decodeCitedEdit(citation(selected)).edit.id, state.file.id);
  older.updatedAt = state.file.updatedAt;
  assert.deepEqual(await state.collect(), []);
  assert.equal(await state.revalidate([selected]), false);
});

test('ordinary prompts make no evidence reads', async () => {
  const state = fixture();
  for (const text of ['What changed?', 'Discuss tracedecay scout', 'tracedecay scout\n']) {
    assert.deepEqual(await state.collect({ ...state.input, text }), []);
  }
  assert.equal(state.evidenceReads, 0);
});

test('explicit recall cites only decisions on the requesting checkout', async () => {
  const state = fixture();
  const text = 'tracedecay recall ' + path;
  state.message.text = text;
  state.failChanges = 'unavailable';
  const turn = { ...state.input, text };
  const items = await state.collect(turn);
  assert.deepEqual(items.map(item => item.sourceId), ['decisions/2', 'decisions/1']);
  const [first] = items;
  assert.ok(first);
  assert.deepEqual(JSON.parse(citation(first)), { ...state.saved, source: 'unavailable' });
  assert.doesNotMatch(items.map(item => item.text).join('\n'), /Different checkout/);
  assert.equal(await state.revalidate(items.slice(0, 1), turn), true, 'respect a budgeted subset');
});

test('explicit recall distinguishes unavailable or stale authorities from no matching decisions', async () => {
  const text = 'tracedecay recall ' + path;
  for (const [failure, tag] of [['failWorkspace', 'FeatureEvidenceError'], ['failNotes', 'FeatureProjectStorageError']] as const) {
    for (const reason of ['unavailable', 'stale'] as const) {
      const state = fixture();
      state.message.text = text;
      const turn = { ...state.input, text };
      state.notes.length = 0;
      assert.deepEqual(await state.collect(turn), []);
      state[failure] = reason;
      await assert.rejects(state.collect(turn), { _tag: tag, reason });
    }
  }
});

test('both commands withdraw stale selections at revalidation', async () => {
  for (const command of ['scout', 'recall ' + path]) {
    for (const change of ['evidence revision', 'project revision', 'checkout', 'checkout binding', 'delivery read']) {
      const state = fixture();
      const text = 'tracedecay ' + command;
      state.message.text = text;
      const turn = { ...state.input, text };
      const items = await state.collect(turn);
      assert.ok(items.length > 0, command);
      if (change === 'evidence revision') state.workspace.revision = 'r2';
      if (change === 'project revision') state.revision++;
      if (change === 'checkout') state.workspace.cwd = state.workspace.worktreePath = '/another-checkout';
      if (change === 'checkout binding') state.checkoutBinding = digest('replacement at the same checkout path');
      if (change === 'delivery read') state.onDeliveryRead = () => { state.workspace.revision = 'r2'; };
      assert.equal(await state.revalidate(items, turn), false, command + ' / ' + change);
    }
  }
});

test('legacy workspace evidence alone cannot disclose saved notes', async () => {
  const state = fixture({ legacyEvidence: true });
  assert.deepEqual(await state.collect(), []);
  const text = 'tracedecay recall ' + path;
  state.message.text = text;
  assert.deepEqual(await state.collect({ ...state.input, text }), []);
  assert.equal(state.noteReads, 0);
});

test('both commands withhold context if the checkout evidence changes while reading decisions', async () => {
  for (const command of ['scout', 'recall ' + path]) {
    const state = fixture();
    const text = 'tracedecay ' + command;
    state.message.text = text;
    state.onDecisionRead = () => { state.workspace.revision = 'r2'; };
    assert.deepEqual(await state.collect({ ...state.input, text }), [], command);
  }
});

test('Scout withholds evidence for invalid ownership, state, scope and coverage', async () => {
  const cases: Record<string, (state: Fixture) => void> = {
    'provider prompt differs from the user message': s => { s.message.text = 'Something else'; },
    'provider-authored text': s => { s.message.createdBy = 'agent'; },
    'scheduled user text': s => { s.message.scheduledTaskId = 'timer'; },
    'archived scope': s => { s.workspace.projectArchived = true; },
    'scope changed since the edit': s => s.changes.push({ sequence: 21, subject: 'thread', eventType: 'thread.metadata-updated' }),
    'other stream invalidated evidence since the edit': s => s.changes.push({
      sequence: 21, subject: 'thread', eventType: 'execution-evidence.invalidated',
    }),
    'rollback requested since the edit': s => s.changes.push({
      sequence: 21, subject: 'thread', eventType: 'checkpoint.rollback-requested', entityId: s.run.id,
    }),
    'project history was pruned': s => { s.coverage = 'resync-required'; },
    'bounded page misses some edits': s => { s.page = 'more'; },
    'record is incomplete': s => { s.record = 'more'; },
    'record revision differs from the workspace': s => { s.recordRevision = 'r0'; },
    'no qualifying edit': s => { s.file.status = 'cancelled'; },
    'edit outside the checkout': s => { firstChange(s).path = '/another-checkout/src/lib.rs'; },
    'recent delegated edit': s => { s.tool.parentNodeId = 'delegate'; },
    'delegated run': s => { s.run.delegatedTaskId = 'subagent'; },
    'coordinator before delivery': s => { s.run.delegatedCompletion = { disposition: 'open', nextGeneration: 1, delivery: null }; },
    'settled child after delivery': s => { s.children = { items: [{ id: 'task', runId: s.run.id, characters: 50 }] }; },
    'partial child history': s => { s.children = { completeness: 'more', nextCursor: 'more' }; },
    'stale child history': s => { s.children = { revision: 'r0' }; },
    'folded change': s => { s.file.deferredWork = { cursor: 'next', itemCount: 2, lastOrdinal: 3 }; },
    'non-executed change': s => { s.file.toolNonExecutionKind = 'declined'; },
    'file from another provider': s => { s.file.providerThreadId = 'other'; },
    'file from another turn': s => { s.file.providerTurnId = 'other'; },
    'deleted file without changes array': s => { delete s.file.changes; s.file.operation = 'delete'; },
    'coordinator delegated execution': s => { s.run.routingCoordinator = { childThreadId: 'child' }; },
    'different provider session': s => { s.root.providerThreadId = 'foreign'; },
    'edit was rolled back': s => { s.run.status = 'rolled_back'; },
    'edit record was changed after the request': s => { s.file.updatedAt = after(s.message.createdAt, 500); },
    'edit move has an ambiguous citation': s => { firstChange(s).oldPath = 'src/old.rs'; },
    'saved note is for a different checkout': s => s.notes.splice(1),
  };
  for (const [label, mutate] of Object.entries(cases)) {
    const state = fixture();
    mutate(state);
    assert.deepEqual(await state.collect(), [], label);
  }
  assert.deepEqual(await fixture({ age: 60 * 60 * 1000 }).collect(), [], 'expired edit');
});

test('Scout gives a steer nothing once another attempt runs the turn', async () => {
  const state = fixture({ phase: 'steer' });
  const items = await state.collect();
  assert.equal(items.length, 1);
  state.run.activeAttemptId = decodeRequest({ ...request, attemptId: 'newer-attempt' }).attemptId;
  assert.deepEqual(await state.collect(), []);
  assert.equal(await state.revalidate(items), false);
});

test('Scout invalidates a selection when its edit or note is withdrawn before delivery', async () => {
  for (const change of ['edit', 'note', 'revision', 'receipt']) {
    const state = fixture();
    const items = await state.collect();
    assert.equal(items.length, 1);
    if (change === 'edit') state.file.status = 'cancelled';
    if (change === 'note') state.notes.splice(0);
    if (change === 'revision') state.workspace.revision = 'r2';
    if (change === 'receipt') state.receipts.push({ receipt: {
      contributorId: 'recall', runId: request.runId, messageId: request.messageId, attemptId: 'older-attempt',
      phase: request.phase, status: 'uncertain', sources: items.map(({ sourceId }) => ({ sourceId })),
    } });
    assert.equal(await state.revalidate(items), false, change);
  }
});

test('cancellation interrupts the edit read before any note is retrieved', async () => {
  const state = fixture();
  const reading = await Effect.runPromise(Deferred.make<void>());
  state.blockEdit = Deferred.succeed(reading, undefined).pipe(Effect.andThen(Effect.never));
  const fiber = state.fork();
  await Effect.runPromise(Deferred.await(reading));
  await Effect.runPromise(Fiber.interrupt(fiber));
  const exit = await Effect.runPromise(Fiber.await(fiber));
  assert.ok(exit._tag === 'Failure');
  assert.equal(Cause.hasInterrupts(exit.cause), true);
  assert.equal(state.noteReads, 0);
});

test('Scout degrades quietly when evidence or storage is stale, missing or invalid', async () => {
  const cases: Record<string, (state: Fixture) => void> = {
    'workspace is unavailable': s => { s.failWorkspace = 'unavailable'; },
    'change history is stale': s => { s.failChanges = 'stale'; },
    'change history needs a resync': s => { s.coverage = 'resync-required'; },
    'edit page is unavailable': s => { s.failPage = 'internal'; },
    'edit record is missing': s => { s.blockEdit = Effect.fail(new FeatureEvidenceError({ reason: 'not-found' })); },
    'edit record is truncated': s => { s.record = 'more'; },
    'decision storage is unavailable': s => { s.failNotes = 'unavailable'; },
    'decision storage holds an invalid record': s => { s.saved.revision = 99; },
  };
  for (const [label, mutate] of Object.entries(cases)) {
    const state = fixture();
    mutate(state);
    assert.deepEqual(await state.collect(), [], label);
  }
});

test('Scout never rejects and never reads evidence for text that is not the exact command', async () => {
  const state = fixture();
  state.failWorkspace = 'internal';
  for (const text of ['tracedecay scout', 'tracedecay scout ', ' tracedecay scout', 'Tracedecay scout',
    'please run tracedecay scout', 'tracedecay scout\nmore']) {
    const items = await state.collect({ ...state.input, text });
    assert.deepEqual(items, [], JSON.stringify(text));
  }
  // Only the exact command reaches evidence; the others must not have read any.
  assert.equal(state.evidenceReads, 1);
});

test('revalidate follows every delivery page and withholds on a prior accepted or uncertain send', async () => {
  const receipt = { contributorId: 'recall', runId: request.runId, messageId: request.messageId,
    attemptId: 'older-attempt', phase: request.phase, status: 'uncertain',
    sources: [{ sourceId: 'decisions/2' }] };
  for (const status of ['accepted', 'uncertain']) {
    const state = fixture();
    const items = await state.collect();
    // The matching receipt sits on the second page, behind an unrelated first page.
    state.pages = [
      { coverage: 'complete', nextCursor: 'page-2', items: [] },
      { coverage: 'unknown', nextCursor: null, items: [{ receipt: { ...receipt, status } }] },
    ];
    assert.equal(await state.revalidate(items), false, status);
  }
});

test('revalidate ignores receipts for another message, an unsent send, or an empty source list', async () => {
  const base = { contributorId: 'recall', runId: request.runId, messageId: request.messageId,
    attemptId: 'older-attempt', phase: request.phase, status: 'accepted',
    sources: [{ sourceId: 'decisions/2' }] };
  for (const receipt of [
    { ...base, messageId: 'another-message' },
    { ...base, status: 'unsent' },
    { ...base, sources: [] },
    { ...base, contributorId: 'another-contributor' },
  ]) {
    const state = fixture();
    const items = await state.collect();
    state.receipts.push({ receipt });
    assert.equal(await state.revalidate(items), true, JSON.stringify(receipt));
  }
});

test('a repeated delivery cursor cannot authorize duplicate context', async () => {
  const state = fixture();
  const items = await state.collect();
  assert.equal(items.length, 1);
  state.pages = [1, 2].map(() => ({ coverage: 'complete', nextCursor: 'repeated', items: [] }));
  assert.equal(await state.revalidate(items), false);
});

test('revalidate withholds when the delivery journal is expired', async () => {
  const state = fixture();
  const items = await state.collect();
  state.pages = [{ coverage: 'expired', nextCursor: null, items: [] }];
  assert.equal(await state.revalidate(items), false);
});

test.skipIf(!process.env.T3_ROOT)('Scout excludes a coordinator with a settled child in the canonical T3 projection', { timeout: hostOptions.timeout }, async t => {
  const host = await evidenceHost(t);
  const { input, run, file, root, tool, message } = fixture();
  const { threadId } = hostScope;
  const row = (schema: Schema.Decoder<unknown>, payload: object) => Schema.decodeUnknownSync(schema)({ ...payload, threadId });
  const node = (payload: object) => ({ threadId, type: 'node.updated', payload: row(OrchestrationV2ExecutionNodeJson, payload) });
  await host.write([
    { threadId, type: 'run.created', payload: row(OrchestrationV2RunJson, run) },
    node(root), node(tool),
    { threadId, type: 'turn-item.updated', payload: row(OrchestrationV2TurnItemJson, file) },
  ]);
  const scout = () => host.withEvidence((evidence: FeatureEvidence['Service']) => Effect.gen(function* () {
    const workspace = yield* evidence.readWorkspace;
    const checkout = { evidenceRevision: workspace.revision, worktree: digest(workspace.cwd) };
    return yield* findScoutEdit(decodeRequest({ ...input, scope: hostScope }), evidence, workspace, checkout,
      DateTime.makeUnsafe(message.createdAt));
  }));
  assert.equal((await scout())?.path, path);
  assert.ok(run.completedAt);
  const child = { threadId, runId: run.id, id: 'settled-child', parentNodeId: root.id,
    origin: 'app_owned', createdBy: 'agent', driver: 'codex', providerInstanceId: run.providerInstanceId,
    providerThreadId: run.providerThreadId, childThreadId: sibling.threadId, nativeTaskRef: null,
    prompt: 'private assignment', title: null, model: null, status: 'completed', result: null,
    startedAt: DateTime.makeUnsafe(run.startedAt), completedAt: DateTime.makeUnsafe(run.completedAt),
    updatedAt: DateTime.makeUnsafe(run.completedAt) };
  await host.write([{ threadId, type: 'subagent.updated', payload: child }]);
  assert.equal(await scout(), undefined);
});
