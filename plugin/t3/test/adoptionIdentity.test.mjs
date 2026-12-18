import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { FeatureEvidence, FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import { FeatureProjectStorage, FeatureProjectStorageWriter } from '@t3tools/plugin-api/feature-project-storage';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import { createAdoptionMaintenance } from '../src/adoption/operator.ts';
import { decodeAdoptionExport, preservedHandoff } from '../src/adoption/schema.ts';
import { applyAdoptionHandoff, reviewAdoption, reviewAdoptionHandoff } from '../src/adoption/store.ts';
import { adoptionHost, hostOptions as options, now, other, scope, sibling, source, target, threadPayload } from './adoptionHost.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const text = 'Canonical source text only.';
const message = { id: 'canonical-message', threadId: scope.threadId, runId: null, nodeId: null,
  role: 'assistant', createdBy: 'agent', creationSource: 'provider', text, attachments: [], streaming: false,
  createdAt: now, updatedAt: now };
const fixture = { format: 'tracedecay-project-adoption-v1', source, target, revision: 7, payload: {
  type: 'snapshot', counts: { facts: 1, summaries: 1 },
  facts: [{ status: 'saved', id: 'decision', revision: 1, content: 'Adopted decision.', sources: [] }],
  summaries: [{ id: 'summary', threadId: scope.threadId, position: '1', scrubbed: false, sources: [{
    kind: 'message', projectId: target.projectId, threadId: scope.threadId, messageId: message.id, digest: sha(text),
  }] }],
} };
const approve = async (value, action = 'apply') => {
  const json = JSON.stringify(value);
  const review = action === 'apply' ? reviewAdoption(json) : reviewAdoptionHandoff(json);
  return { action, json, approvalDigest: (await Effect.runPromise(review)).digest };
};
const prepare = (request, targetThread = scope) => createAdoptionMaintenance(targetThread, request);
const refused = reason => ({ status: 'refused', reason });
const thread = (type, at, { threadId, projectId } = scope) =>
  ({ type, threadId, payload: threadPayload({ threadId, projectId }, { [type === 'thread.deleted' ? 'deletedAt' : 'archivedAt']: at }) });
const unarchive = ({ threadId, projectId } = scope) => ({ type: 'thread.unarchived', threadId, payload: threadPayload({ threadId, projectId }) });

async function imported(t) {
  const db = await adoptionHost(t, [message]);
  const snapshot = await approve(fixture);
  const value = preservedHandoff({ digest: snapshot.approvalDigest, export: fixture });
  assert.deepEqual(value.mapping.threads, [{ source: scope.threadId, target: scope.threadId }]);
  const handoff = await approve(value, 'handoff');
  assert.deepEqual(await db.invoke(prepare(snapshot)), { status: 'applied', collectionRevision: 1, replayed: false });
  return { db, snapshot, handoff, value };
}

test('a handoff is admitted only from a live cited destination thread of the target project', options, async t => {
  const { db, handoff } = await imported(t);

  // An existing thread of the target project that the snapshot does not cite cannot admit it.
  assert.deepEqual(await db.invoke(prepare(handoff, sibling), sibling), refused('unadmitted-destination'));
  // The cited destination archived before the command, or after admission but before the task, is stale.
  await db.write([thread('thread.archived', now)]);
  assert.deepEqual(await db.invoke(prepare(handoff)), refused('stale-destination'));
  await db.write([unarchive()]);
  assert.deepEqual(await db.invoke(prepare(handoff), scope, { beforeDrain: [thread('thread.archived', now)] }),
    refused('stale-destination'));
  await db.write([unarchive()]);
  // An archived destination project is stale too.
  await db.project('project.meta-update', 'project.meta-updated',
    { projectId: target.projectId, archivedAt: '2026-12-12T00:00:00.000Z', updatedAt: '2026-12-12T00:00:00.000Z' });
  assert.deepEqual(await db.invoke(prepare(handoff)), refused('stale-destination'));
  await db.project('project.meta-update', 'project.meta-updated',
    { projectId: target.projectId, archivedAt: null, updatedAt: '2026-12-12T00:00:00.000Z' });
  assert.equal(db.commits(), 1);

  // A live cited destination publishes exactly once, and replays.
  assert.deepEqual(await db.invoke(prepare(handoff)), { status: 'handed-off', collectionRevision: 2, replayed: false });
  assert.deepEqual(await db.invoke(prepare(handoff)), { status: 'handed-off', collectionRevision: 2, replayed: true });
  // A replay is admitted too: an uncited thread cannot claim the receipt.
  assert.deepEqual(await db.invoke(prepare(handoff, sibling), sibling), refused('unadmitted-destination'));
  assert.equal(db.commits(), 2);
});

test('the host refuses a deleted or never-created destination thread before the handoff task runs', options, async t => {
  const { db, handoff } = await imported(t);
  // Deleted after admission, before the queued task: T3 fails the task without running it.
  assert.deepEqual(await db.invoke(prepare(handoff), scope, { beforeDrain: [thread('thread.deleted', now)], settles: 'failed' }),
    { settled: 'failed' });
  // Deleted, or never created, before the command: T3 refuses admission.
  const invalidScope = error => { assert.match(JSON.stringify(error) + String(error), /invalid-scope/); return true; };
  await assert.rejects(db.invoke(prepare(handoff)), invalidScope);
  const ghost = { ...scope, threadId: 'ghost-thread' };
  await assert.rejects(db.invoke(prepare(handoff, ghost), ghost), invalidScope);
  assert.equal(db.commits(), 1);
});

// The in-task controls the host cannot apply: the destination changes between
// the task's own admission read and its write, or is deleted inside the task.
const taskScope = { type: 'thread', ...scope };
const workspace = (fields = {}) => ({ scope, revision: 'r1', watermark: 1, projectTitle: 'Fixture', threadTitle: 'Fixture',
  workspaceRoot: '/private/tmp/fixture', cwd: '/private/tmp/fixture', worktreePath: null, branch: null,
  projectDeleted: false, threadDeleted: false, projectArchived: false, threadArchived: false, ...fields });
async function handoffWith(reads, invocationScope = taskScope, replayed = false) {
  const json = JSON.stringify(fixture);
  const exported = await Effect.runPromise(decodeAdoptionExport(json));
  const { digest } = await Effect.runPromise(reviewAdoption(json));
  const handoff = await approve(preservedHandoff({ digest, export: fixture }), 'handoff');
  const commits = [];
  let read = 0;
  let stored = { revision: 1, value: { digest, export: exported } };
  const outcome = await Effect.runPromise(applyAdoptionHandoff(handoff.json, handoff.approvalDigest).pipe(
    Effect.provideService(FeatureServiceInvocation, { scope: invocationScope,
      principal: { taskId: 'task', commandId: 'command' }, pluginId: 'tracedecay/workspace', consumerPluginId: 'tracedecay/workspace' }),
    Effect.provideService(FeatureProjectStorage, { list: () => Effect.sync(() => ({ revision: stored.revision, complete: true,
      records: [{ key: 'adoption', value: stored.value }] })) }),
    Effect.provideService(FeatureProjectStorageWriter, { commit: (collection, commit) => Effect.sync(() => {
      assert.deepEqual([collection, commit.expectedRevision], ['project-adoption', stored.revision]);
      commits.push(commit);
      stored = { revision: stored.revision + 1, value: commit.changes[0].value };
      return { revision: stored.revision, replayed };
    }) }),
    Effect.provideService(FeatureEvidence, { readWorkspace: Effect.suspend(() => reads[Math.min(read++, reads.length - 1)]) }),
    Effect.result,
  ));
  return { outcome, commits: commits.length, reads: read };
}
const failure = result => result.outcome._tag === 'Failure' ? [result.outcome.failure._tag, result.outcome.failure.reason] : null;

test('the destination is re-admitted at the write and every changed or missing identity fails closed', async () => {
  const ok = Effect.succeed(workspace());
  const published = await handoffWith([ok, ok]);
  assert.deepEqual([published.outcome._tag, published.outcome.success], ['Success', { collectionRevision: 2, replayed: false }]);
  // Admission and re-admission at the write; the reload after the write is not re-admitted.
  assert.deepEqual([published.commits, published.reads], [1, 2]);
  // A destination that moves after the write cannot turn the committed handoff into a refusal.
  const after = await handoffWith([ok, ok, Effect.succeed(workspace({ threadDeleted: true }))]);
  assert.deepEqual([after.outcome._tag, after.commits, after.reads], ['Success', 1, 2]);
  // A different task may have published the handoff while this task was writing.
  const lostRace = await handoffWith([ok, ok, Effect.succeed(workspace({ threadArchived: true }))], taskScope, true);
  assert.deepEqual(failure(lostRace), ['AdoptionError', 'stale-destination']);
  // Canonical destination state moved between admission and the write.
  const moved = await handoffWith([ok, Effect.succeed(workspace({ revision: 'r2' }))]);
  assert.deepEqual([failure(moved), moved.commits], [['AdoptionError', 'stale-destination'], 0]);
  // Deleted or archived inside the task.
  for (const [fields, reason] of [[{ threadDeleted: true }, 'missing-destination'], [{ projectDeleted: true }, 'missing-destination'],
    [{ threadArchived: true }, 'stale-destination'], [{ projectArchived: true }, 'stale-destination']]) {
    const first = await handoffWith([Effect.succeed(workspace(fields))]);
    assert.deepEqual([failure(first), first.commits], [['AdoptionError', reason], 0]);
    const late = await handoffWith([ok, Effect.succeed(workspace(fields))]);
    assert.deepEqual([failure(late), late.commits], [['AdoptionError', reason], 0]);
  }
  // The host no longer resolves the thread, or resolves another identity.
  const gone = await handoffWith([Effect.fail(new FeatureEvidenceError({ reason: 'invalid-scope' }))]);
  assert.deepEqual([failure(gone), gone.commits], [['AdoptionError', 'missing-destination'], 0]);
  for (const elsewhere of [{ ...scope, projectId: other.projectId }, { ...scope, environmentId: 'other-host' }, sibling]) {
    const moved = await handoffWith([Effect.succeed(workspace({ scope: elsewhere }))]);
    assert.deepEqual([failure(moved), moved.commits], [['AdoptionError', 'missing-destination'], 0]);
  }
  // Unavailable evidence is not admission; it surfaces as an evidence failure.
  const unavailable = await handoffWith([Effect.fail(new FeatureEvidenceError({ reason: 'unavailable' }))]);
  assert.deepEqual([failure(unavailable), unavailable.commits], [['FeatureEvidenceError', 'unavailable'], 0]);
  // Only a thread-scoped task can admit a destination.
  const projectWide = await handoffWith([ok], { type: 'project', environmentId: target.environmentId, projectId: target.projectId });
  assert.deepEqual([failure(projectWide), projectWide.commits], [['AdoptionError', 'unauthorized'], 0]);
  // A thread not cited by the mapping is refused before any evidence read.
  const uncited = await handoffWith([ok], { type: 'thread', ...sibling });
  assert.deepEqual([failure(uncited), uncited.commits, uncited.reads], [['AdoptionError', 'unadmitted-destination'], 0, 0]);
});
