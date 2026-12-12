import type { PullRequestCheckStatus, ThreadPullRequestKey } from '@t3tools/contracts';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import { implementFeatureDomainCommand, type FeatureDomainImplementation } from '@t3tools/plugin-api/feature-domain';
import { FeatureEvidence, FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import { FeatureProjectStorage, FeatureProjectStorageError } from '@t3tools/plugin-api/feature-project-storage';
import { FeatureInvocation, implementFeatureOperation } from '@t3tools/plugin-api/feature-server';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import {
  Analysis, boatChecks, CodeAnalysis, Decision, DecisionHistory, decisionDomain, decisions, inspect, readImpact, remember,
} from './impact.ts';

const prefix = (path: string) => `${path.length}/${path}/`;
const decisionKey = (path: string, revision: number) =>
  prefix(path) + String(Number.MAX_SAFE_INTEGER - revision).padStart(16, '0');
const decodeDecision = Schema.decodeUnknownEffect(Decision);
const decodeAnalysis = Schema.decodeUnknownEffect(Analysis);
const unavailable = { state: 'unavailable' } as const;

export const knowledge: FeatureDomainImplementation = {
  declaration: decisionDomain, initialState: {}, state: Schema.Struct({}), tasks: [], events: [],
  commands: [implementFeatureDomainCommand(remember, ({ command, snapshot, logicalTime }) => {
    const { projectRevision, ...citation } = command;
    const revision = projectRevision + 1;
    const value = { ...citation, threadId: snapshot.scope.threadId, authoredAt: logicalTime, revision };
    const key = decisionKey(command.path, revision);
    return Result.succeed({
      state: {}, events: [], intents: [], jobs: [], result: value,
      projectWrites: [{
        collectionId: decisions.localId, mutationId: 'remember', expectedRevision: projectRevision,
        changes: [{ type: 'put', key, value }],
      }],
    });
  })],
};

const readChecks = Effect.fn('TraceDecay.readChecks')(function* (
  evidence: FeatureEvidence['Service'], linkKey: ThreadPullRequestKey, localCommit: string | null,
) {
  const observed = yield* evidence.readLinkedPullRequest({ linkKey, part: 'checks' }).pipe(Effect.result);
  if (Result.isFailure(observed)) {
    if (observed.failure.reason === 'invalid-scope') return yield* observed.failure;
    if (observed.failure.reason === 'not-found') return { state: 'unlinked' } as const;
    if (observed.failure.reason === 'stale') return { state: 'stale' } as const;
    return unavailable;
  }
  const part = observed.success;
  if (part.part !== 'checks' || !part.value) return unavailable;
  const { checks, state, headSha, observedAt } = part.value;
  const attention = [];
  const counts = new Map<PullRequestCheckStatus, number>();
  for (const check of checks) {
    if (check.placeholder) continue;
    if (check.status === 'failure' || check.status === 'action-required' || check.status === 'cancelled')
      attention.push({ name: check.name.slice(0, 160), status: check.status });
    counts.set(check.status, (counts.get(check.status) ?? 0) + 1);
  }
  return {
    state: 'observed', linkKey: part.linkKey, revision: part.revision, pullRequestState: state,
    headSha: headSha ?? null, observedAt: observedAt ?? null,
    comparedToLocalCommit: !localCommit || !headSha ? 'unknown' : localCommit === headSha ? 'same' : 'different',
    counts: [...counts].map(([status, count]) => ({ status, count })),
    attention: attention.slice(0, 8), approvals: part.value.workflowApprovalsRequired ?? null,
    incomplete: attention.length > 8 || checks.some(check => check.placeholder), coverage: 'partial',
  } as const;
});

export const inspectBoat = implementFeatureOperation(boatChecks, Effect.fn('TraceDecay.boat')(function* (key) {
  const evidence = yield* FeatureEvidence;
  const before = yield* evidence.readWorkspace;
  if (before.threadArchived || before.projectArchived || before.threadDeleted || before.projectDeleted)
    return yield* new FeatureEvidenceError({ reason: 'invalid-scope' });
  const result = yield* readChecks(evidence, key, null);
  const after = yield* evidence.readWorkspace;
  if (after.threadArchived || after.projectArchived || after.threadDeleted || after.projectDeleted ||
    before.workspaceRoot !== after.workspaceRoot || before.worktreePath !== after.worktreePath)
    return yield* new FeatureEvidenceError({ reason: 'stale' });
  return result;
}));

export const projectDecisionHistory = Effect.gen(function* () {
  const storage = yield* FeatureProjectStorage;
  const invocation = yield* FeatureServiceInvocation;
  return DecisionHistory.of({
    read: Effect.fn('TraceDecay.decisions')(function* (path: string) {
      const page = yield* storage.list(decisions.localId, { prefix: prefix(path), limit: 4 }).pipe(
        Effect.provideService(FeatureServiceInvocation, invocation),
      );
      const items: Decision[] = [];
      const invalid = () => new FeatureProjectStorageError({ reason: 'invalid-record' });
      for (const record of page.records) {
        const item = yield* decodeDecision(record.value).pipe(Effect.mapError(invalid));
        if (record.key !== decisionKey(path, item.revision)) return yield* invalid();
        items.push(item);
      }
      return { revision: page.revision, items, more: !page.complete };
    }),
  });
});

export const impact = implementFeatureOperation(readImpact, Effect.fn('TraceDecay.impact')(function* (input) {
  const { queryProjectWorker } = yield* FeatureInvocation;
  const evidence = yield* FeatureEvidence;
  const before = yield* evidence.readWorkspace;
  if (before.projectArchived || before.threadArchived || before.projectDeleted || before.threadDeleted)
    return yield* new FeatureEvidenceError({ reason: 'invalid-scope' });
  const { linkedPullRequest, ...query } = input;
  const result = yield* inspect(query).pipe(
    Effect.provideService(CodeAnalysis, {
      read: request => queryProjectWorker
        ? queryProjectWorker('project', 'engine', { ...request }).pipe(
          Effect.flatMap(decodeAnalysis),
          Effect.map(value => value.state === 'ready' && value.path !== request.path ? unavailable : value),
          Effect.catch(() => Effect.succeed(unavailable)),
        )
        : Effect.succeed(unavailable),
    }),
    Effect.provideService(DecisionHistory, yield* projectDecisionHistory),
  );
  const linkedChecks = linkedPullRequest && (yield* readChecks(evidence, linkedPullRequest,
    result.analysis.state === 'ready' ? result.analysis.head : null));
  const after = yield* evidence.readWorkspace;
  if (before.workspaceRoot !== after.workspaceRoot || before.worktreePath !== after.worktreePath ||
    after.threadArchived || after.projectArchived || after.threadDeleted || after.projectDeleted)
    return yield* new FeatureEvidenceError({ reason: 'stale' });
  return linkedChecks ? { ...result, linkedChecks } : result;
}));
