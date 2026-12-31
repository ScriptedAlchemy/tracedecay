import type { PullRequestCheckStatus, ThreadPullRequestKey } from '@t3tools/contracts';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import {
  defineFeatureTask, implementValidatedFeatureDomainCommand, type FeatureDomainImplementation,
  type FeatureDomainPlan, type FeatureDomainValidationInput,
} from '@t3tools/plugin-api/feature-domain';
import { FeatureEvidence, FeatureEvidenceError, type FeatureEvidenceWorkspace, type FeatureLinkedPullRequest } from '@t3tools/plugin-api/feature-evidence';
import { FeatureProjectStorage, FeatureProjectStorageError, type FeatureProjectStoragePage } from '@t3tools/plugin-api/feature-project-storage';
import { FeatureInvocation, implementFeatureOperation } from '@t3tools/plugin-api/feature-server';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { codeAnalysis, validateCitation } from './citation.ts';
import { activeWorkspace, heldCheckout, sameScope, selectableWorkspace, selectRepository } from './workspaceScope.ts';
import { decisionReviewDomain } from './curation/assistDefinition.ts';
import { DecisionFeedback, decisionFeedbackCollection } from './curation/definition.ts';
import { clearCheckpoint, receiptKey, storedReceipt } from './curation/reviewReceipt.ts';
import {
  boatChecks, CodeAnalysis, Decision, DecisionHistory, decisionDomain, decisions, inspect, readImpact, remember, retract,
  retractedReviewTask,
} from './impact.ts';

export const prefix = (path: string) => `${path.length}/${path}/`;
export const decisionKey = (path: string, revision: number) =>
  prefix(path) + String(Number.MAX_SAFE_INTEGER - revision).padStart(16, '0');
const decodeDecision = Schema.decodeUnknownEffect(Decision);
const unavailable = { state: 'unavailable' } as const;

const validateRetraction = Effect.fn('TraceDecay.validateRetraction')(function* (
  { command, readProjectRecord }: FeatureDomainValidationInput<typeof retract.input.Type>,
) {
  if (!readProjectRecord) return yield* Effect.fail('unavailable' as const);
  const read = yield* readProjectRecord(decisions.localId, decisionKey(command.path, command.revision));
  if (read.revision !== command.projectRevision || read.record === null) return yield* Effect.fail('conflict' as const);
});

const replayableAcknowledgements = [{ localId: remember.localId, version: remember.version }];
const RetractedDecision = Schema.Struct({
  path: Decision.fields.path, revision: Decision.fields.revision.check(Schema.isGreaterThan(0)),
});
const decodeFeedback = Schema.decodeUnknownEffect(DecisionFeedback);

// The review state no longer names the erased decision, but its vote does. Every review
// request requires that vote, and nothing can change it once the decision is gone.
const clearRetractedReview = defineFeatureTask({
  ...retractedReviewTask, payload: RetractedDecision, error: FeatureProjectStorageError,
  run: Effect.fn('TraceDecay.clearRetractedReview')(function* ({ path, revision }) {
    const storage = yield* FeatureProjectStorage;
    const settled: FeatureDomainPlan = { state: {}, result: null, events: [], jobs: [], intents: [] };
    const invalid = () => new FeatureProjectStorageError({ reason: 'unavailable' });
    const key = decisionKey(path, revision);
    const vote = (yield* storage.read(decisionFeedbackCollection.localId, key)).record;
    if ((yield* storage.read(decisions.localId, key)).record !== null || vote === null) return settled;
    const voted = yield* decodeFeedback(vote.value).pipe(Effect.mapError(invalid));
    const { worktree, digest, decisionRevision } = voted;
    if (vote.key !== key || voted.path !== path || decisionRevision !== revision) return yield* invalid();
    const recordKey = receiptKey({ path, worktree, digest, decisionRevision });
    const { revision: receiptRevision, receipt } = yield* storedReceipt(
      (id, record) => storage.read(id, record).pipe(Effect.mapError(() => 'unavailable' as const)), recordKey,
    ).pipe(Effect.mapError(invalid));
    // Any answer under this receipt belongs to the erased decision. A dispatch receipt holds no answer.
    return receipt?.checkpoint ? { ...settled, projectWrites: [clearCheckpoint(receiptRevision, recordKey, receipt)] } : settled;
  }),
});

export const knowledge: FeatureDomainImplementation = {
  declaration: decisionDomain, initialState: {}, state: Schema.Struct({}), tasks: [clearRetractedReview], events: [],
  commands: [implementValidatedFeatureDomainCommand(remember, validateCitation, ({ command, snapshot, logicalTime }) => {
    // The repository ID only routed validation. It is scoped to the thread, so the saved citation names its worktree.
    const { projectRevision, repository: _routed, ...citation } = command;
    const revision = projectRevision + 1;
    const value = { ...citation, threadId: snapshot.scope.threadId, authoredAt: logicalTime, revision };
    const key = decisionKey(command.path, revision);
    return Result.succeed({
      state: {}, events: [], intents: [], jobs: [], result: { decisionRevision: revision },
      projectWrites: [{
        collectionId: decisions.localId, mutationId: 'remember', expectedRevision: projectRevision,
        changes: [{ type: 'put', key, value }],
      }],
    });
  }), implementValidatedFeatureDomainCommand(retract, validateRetraction, ({ command, allocatedIds: [job] }) => Result.succeed({
    state: {}, events: [], result: { projectRevision: command.projectRevision + 1 },
    jobs: job === undefined ? [] : [{
      localId: retractedReviewTask.localId, version: retractedReviewTask.version, key: job,
      serializationKey: retractedReviewTask.localId, payload: { path: command.path, revision: command.revision },
    }],
    intents: [
      { type: 'receipt.erase', collectionId: decisions.localId, revision: command.revision,
        retainResultFor: replayableAcknowledgements },
      { type: 'derived-state.erase', domainId: decisionReviewDomain.localId,
        collectionId: decisions.localId, revision: command.revision },
      { type: 'context-source.erase', sourceId: 'decisions/' + command.revision },
    ],
    projectWrites: [{
      collectionId: decisions.localId, mutationId: 'retract', expectedRevision: command.projectRevision,
      changes: [{ type: 'delete', key: decisionKey(command.path, command.revision) }],
    }],
  }))],
};

const sameLink = (left: ThreadPullRequestKey, right: ThreadPullRequestKey) =>
  left.number === right.number &&
  left.host.toLowerCase() === right.host.toLowerCase() &&
  left.repository.toLowerCase() === right.repository.toLowerCase();

const readChecks = Effect.fn('TraceDecay.readChecks')(function* (
  evidence: FeatureEvidence['Service'], linkKey: ThreadPullRequestKey, localCommit: string | null,
) {
  const partNames = ['detail', 'activity', 'checks'] as const;
  const observed: FeatureLinkedPullRequest[] = [];
  let sawNotFound = false;
  for (const part of partNames) {
    const read = yield* evidence.readLinkedPullRequest({ linkKey, part }).pipe(Effect.result);
    if (Result.isFailure(read)) {
      if (read.failure.reason === 'invalid-scope') return yield* read.failure;
      if (read.failure.reason === 'stale') return { state: 'stale' } as const;
      if (read.failure.reason === 'not-found') sawNotFound = true;
      continue;
    }
    if (read.success.part !== part) continue;
    observed.push(read.success);
  }
  const [first, ...rest] = observed;
  if (!first) return sawNotFound ? { state: 'unlinked' } as const : unavailable;
  if (sawNotFound || !sameLink(first.linkKey, linkKey) ||
    rest.some(part => !sameLink(part.linkKey, first.linkKey) || part.revision !== first.revision))
    return { state: 'stale' } as const;
  const detailPart = observed.find(row => row.part === 'detail');
  const activityPart = observed.find(row => row.part === 'activity');
  const checksPart = observed.find(row => row.part === 'checks');
  const detail = detailPart?.value;
  const activityValue = activityPart?.value;
  const checksValue = checksPart?.value;
  if (!detail && !activityValue && !checksValue) return unavailable;
  const pullRequestState = checksValue?.state ?? detail?.state ?? null;
  const attention: { name: string; status: PullRequestCheckStatus }[] = [];
  const counts = new Map<PullRequestCheckStatus, number>();
  for (const check of checksValue?.checks ?? []) {
    if (check.placeholder) continue;
    if (check.status === 'failure' || check.status === 'action-required' || check.status === 'cancelled')
      attention.push({ name: check.name.slice(0, 160), status: check.status });
    counts.set(check.status, (counts.get(check.status) ?? 0) + 1);
  }
  const checksHidden = checksValue?.checks.some(check => check.placeholder) ?? false;
  const activity = activityValue ? {
    commentCount: activityValue.commentCount, commentsShown: activityValue.comments.length,
    commentsTruncated: activityValue.commentsTruncated,
    reviewThreadsTruncated: activityValue.reviewThreadsTruncated ?? null,
    reviewThreadsShown: activityValue.reviewThreads.length,
    commitCount: activityValue.commits.length,
    commits: activityValue.commits.slice(0, 8).map(commit => commit.oid),
  } : null;
  const values = { detail: detailPart, activity: activityPart, checks: checksPart };
  const observedAt = (part?: FeatureLinkedPullRequest) => part?.value ? Date.parse(part.observedAt) : null;
  const parts = partNames.map(part => ({
    part,
    state: values[part]?.value ? 'observed' : 'unavailable',
    observedAt: observedAt(values[part]),
  } as const));
  const headSha = detailPart?.head._tag === 'reported' ? detailPart.head.sha : null;
  const checksCommit = checksValue && checksPart?.head._tag === 'reported' ? checksPart.head.sha : null;
  const checksBase = checksValue && checksPart?.base._tag === 'reported' ? checksPart.base.sha : null;
  const compare = (left: string | null, right: string | null) =>
    !left || !right ? 'unknown' as const : left === right ? 'same' as const : 'different' as const;
  const match = compare(checksCommit, headSha);
  // A newer head observed while reading checks supersedes even a matching cached detail.
  const checksMatchHead = checksPart?.headCurrency === 'superseded' ? 'different' as const
    : match === 'same' && checksPart?.headCurrency !== 'current' ? 'unknown' as const : match;
  return {
    state: 'observed', linkKey: first.linkKey, revision: first.revision,
    pullRequestState, headSha, headRef: detail?.headBranch ?? null, baseRef: detail?.baseBranch ?? null,
    observedAt: observedAt(checksPart), detailObservedAt: observedAt(detailPart), parts,
    comparedToLocalCommit: !localCommit || !headSha ? 'unknown' : localCommit === headSha ? 'same' : 'different',
    checksCommit, checksBase,
    checksTargetCommit: compare(localCommit, checksCommit), checksMatchHead,
    counts: [...counts].map(([status, count]) => ({ status, count })),
    checksHidden,
    attention: attention.slice(0, 8),
    approvals: checksValue?.workflowApprovalsRequired ?? detail?.workflowApprovalsRequired ?? null,
    activity,
    incomplete: attention.length > 8 || checksMatchHead !== 'same' ||
      checksHidden ||
      parts.some(part => part.state === 'unavailable') ||
      activity?.commentsTruncated === true || activity?.reviewThreadsTruncated === true ||
      (activity !== null && activity.commitCount > activity.commits.length),
    coverage: 'partial',
  } as const;
});

function currentChecks(workspace: FeatureEvidenceWorkspace, checks?: Effect.Success<ReturnType<typeof readChecks>>) {
  return checks?.state !== 'observed' || (workspace.linkedPullRequestRevision !== undefined &&
    checks.revision === workspace.linkedPullRequestRevision);
}

export const inspectBoat = implementFeatureOperation(boatChecks, Effect.fn('TraceDecay.boat')(function* (key) {
  const { scope } = yield* FeatureInvocation;
  const evidence = yield* FeatureEvidence;
  const before = yield* evidence.readWorkspace;
  if (!activeWorkspace(before, scope))
    return yield* new FeatureEvidenceError({ reason: 'invalid-scope' });
  const result = yield* readChecks(evidence, key, null);
  const after = yield* evidence.readWorkspace;
  if (!activeWorkspace(after, scope, before) || !currentChecks(after, result))
    return yield* new FeatureEvidenceError({ reason: 'stale' });
  return result;
}));

export const projectDecisionHistory = Effect.fn('TraceDecay.projectDecisionHistory')(function* (worktree?: string) {
  const storage = yield* FeatureProjectStorage;
  const invocation = yield* FeatureServiceInvocation;
  return DecisionHistory.of({
    read: Effect.fn('TraceDecay.decisions')(function* (path: string) {
      const items: Decision[] = [];
      const invalid = () => new FeatureProjectStorageError({ reason: 'invalid-record' });
      let cursor: FeatureProjectStoragePage['nextCursor'];
      let remaining = 64;
      while (remaining > 0) {
        const page: FeatureProjectStoragePage = yield* storage.list(decisions.localId, {
          prefix: prefix(path), limit: cursor ? Math.min(16, remaining) : 4, ...(cursor && { cursor }),
        }).pipe(Effect.provideService(FeatureServiceInvocation, invocation));
        if (cursor && page.revision !== cursor.revision)
          return yield* new FeatureProjectStorageError({ reason: 'stale' });
        for (const [index, record] of page.records.entries()) {
          const item = yield* decodeDecision(record.value).pipe(Effect.mapError(invalid));
          if (item.path !== path || record.key !== decisionKey(path, item.revision)) return yield* invalid();
          if (worktree === undefined || item.worktree === worktree) items.push(item);
          if (items.length === 4)
            return { revision: page.revision, items, more: !page.complete || index + 1 < page.records.length };
        }
        if (worktree === undefined || page.complete)
          return { revision: page.revision, items, more: !page.complete };
        if (!page.nextCursor || !page.records.length || page.nextCursor.afterKey === cursor?.afterKey)
          return yield* invalid();
        remaining -= page.records.length;
        cursor = page.nextCursor;
      }
      if (items.length && cursor) return { revision: cursor.revision, items, more: true };
      return yield* new FeatureProjectStorageError({ reason: 'unavailable' });
    }),
  });
});

export const impact = implementFeatureOperation(readImpact, Effect.fn('TraceDecay.impact')(function* (input) {
  const { queryProjectWorker, scope } = yield* FeatureInvocation;
  const service = yield* FeatureServiceInvocation;
  const evidence = yield* FeatureEvidence;
  const { linkedPullRequest, repository, ...query } = input;
  const readWorkspace = selectableWorkspace(evidence, repository);
  const before = yield* readWorkspace;
  if (service.scope.type !== 'thread' || !sameScope(scope, service.scope) || !activeWorkspace(before, scope))
    return yield* new FeatureEvidenceError({ reason: 'invalid-scope' });
  const selection = yield* selectRepository(before, repository);
  if (selection.state === 'unknown') return yield* new FeatureEvidenceError({ reason: 'invalid-scope' });
  const selected = selection.state === 'selected' ? selection.repository : undefined;
  const result = yield* inspect(query).pipe(
    Effect.provideService(CodeAnalysis, selection.state === 'selected'
      ? codeAnalysis(queryProjectWorker, selected === undefined ? undefined : { id: selected, root: selection.root })
      : CodeAnalysis.of({ read: () => Effect.succeed({ state: 'repository-required' } as const) })),
    Effect.provideService(DecisionHistory, yield* projectDecisionHistory()),
  );
  const linkedChecks = linkedPullRequest && (yield* readChecks(evidence, linkedPullRequest,
    result.analysis.state === 'ready' ? result.analysis.head : null));
  const after = yield* readWorkspace;
  if (!heldCheckout(before, after, scope, selected) || !currentChecks(after, linkedChecks))
    return yield* new FeatureEvidenceError({ reason: 'stale' });
  const storage = yield* FeatureProjectStorage;
  const current = yield* storage.list(decisions.localId, { prefix: prefix(query.path), limit: 1 });
  if (current.revision !== result.projectRevision)
    return yield* new FeatureProjectStorageError({ reason: 'conflict' });
  return linkedChecks ? { ...result, linkedChecks } : result;
}));
