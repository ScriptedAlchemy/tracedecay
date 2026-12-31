import { PullRequestCheckStatus, PullRequestState, ThreadPullRequestKey } from '@t3tools/contracts';
import { defineFeatureOperation } from '@t3tools/plugin-api/feature';
import { defineFeatureCommand, type FeatureTaskDeclaration } from '@t3tools/plugin-api/feature-domain';
import { FeatureProjectStorageError } from '@t3tools/plugin-api/feature-project-storage';
import * as Schema from 'effect/Schema';
import { Decision, ImpactQuery, ImpactResult, makeImpact, RememberInput } from './core/impact.ts';
import { checkoutRepositoryId } from './schema.ts';

export { Analysis, Decision } from './core/impact.ts';

export const remember = defineFeatureCommand({
  localId: 'remember', version: '2',
  // `repository` is the ID impact read the file from. It routes validation only and is never saved.
  input: Schema.Struct({ ...RememberInput.fields, repository: Schema.optionalKey(checkoutRepositoryId) }),
  output: Schema.Record(Schema.String, Schema.Unknown)
    .check(Schema.makeFilter(value => Object.keys(value).length === 1))
    .pipe(Schema.decodeTo(Schema.Struct({
      decisionRevision: Decision.fields.revision.check(Schema.isGreaterThan(0)),
    }))),
  error: Schema.Never,
});
const projectRevision = RememberInput.fields.projectRevision;
export const retract = defineFeatureCommand({
  localId: 'retract', version: '1',
  input: Schema.Struct({
    path: Decision.fields.path, revision: Decision.fields.revision.check(Schema.isGreaterThan(0)), projectRevision,
  }),
  output: Schema.Struct({ projectRevision }),
  error: Schema.Never,
});
// Retraction resets a pending model review without cancelling its task. This
// storage-only job removes any answer that review saved for the erased decision.
export const retractedReviewTask = {
  localId: 'clear-retracted-review', version: 1, lane: 'maintenance', recovery: 'replay-safe',
  maxAttempts: 3, timeoutMs: 30_000, retryDelayMs: 0,
} as const satisfies FeatureTaskDeclaration;
export const decisionDomain = {
  localId: 'knowledge', stateVersion: 1,
  commands: [
    { localId: remember.localId, version: remember.version }, { localId: retract.localId, version: retract.version },
  ], events: [], tasks: [retractedReviewTask],
} as const;
export const decisions = {
  localId: 'decisions', schemaVersion: 1, minimumReaderVersion: 1, migrations: [],
} as const;

const partCoverage = Schema.Struct({
  part: Schema.Literals(['detail', 'activity', 'checks']),
  state: Schema.Literals(['observed', 'unavailable']),
  observedAt: Schema.NullOr(Schema.Finite),
});
const activitySummary = Schema.Struct({
  commentCount: Schema.Int, commentsShown: Schema.Int, commentsTruncated: Schema.Boolean,
  reviewThreadsTruncated: Schema.NullOr(Schema.Boolean), reviewThreadsShown: Schema.Int,
  commitCount: Schema.Int, commits: Schema.Array(Schema.String),
});
const checks = Schema.Union([
  Schema.Struct({ state: Schema.Literals(['unavailable', 'unlinked', 'stale']) }),
  Schema.Struct({
    state: Schema.Literal('observed'), linkKey: ThreadPullRequestKey, revision: Schema.String,
    pullRequestState: Schema.NullOr(PullRequestState), headSha: Schema.NullOr(Schema.String),
    headRef: Schema.NullOr(Schema.String), baseRef: Schema.NullOr(Schema.String),
    observedAt: Schema.NullOr(Schema.Finite), detailObservedAt: Schema.NullOr(Schema.Finite),
    parts: Schema.Array(partCoverage),
    comparedToLocalCommit: Schema.Literals(['same', 'different', 'unknown']),
    // Only the checks reply's own commits; a detail head never stands in for them.
    checksCommit: Schema.NullOr(Schema.String), checksBase: Schema.NullOr(Schema.String),
    checksTargetCommit: Schema.Literals(['same', 'different', 'unknown']),
    checksMatchHead: Schema.Literals(['same', 'different', 'unknown']),
    counts: Schema.Array(Schema.Struct({ status: PullRequestCheckStatus, count: Schema.Int })),
    // The host could not list every check, so the counts cannot establish a pass.
    checksHidden: Schema.Boolean,
    attention: Schema.Array(Schema.Struct({ name: Schema.String, status: PullRequestCheckStatus })),
    approvals: Schema.NullOr(Schema.Int), activity: Schema.NullOr(activitySummary),
    incomplete: Schema.Boolean, coverage: Schema.Literal('partial'),
  }),
]);

export const boatChecks = defineFeatureOperation({
  localId: 'boat-checks', version: '1', scope: 'thread', access: 'read',
  input: ThreadPullRequestKey, output: checks, error: FeatureProjectStorageError,
});

const { decisions: citedDecisions, ...impactFields } = ImpactResult.fields;
export const readImpact = defineFeatureOperation({
  localId: 'impact', version: '1', scope: 'thread', access: 'read',
  input: Schema.Struct({ ...ImpactQuery.fields, repository: Schema.optionalKey(checkoutRepositoryId), linkedPullRequest: Schema.optionalKey(ThreadPullRequestKey) }),
  output: Schema.Struct({
    ...impactFields, linkedChecks: Schema.optionalKey(checks), decisions: citedDecisions,
  }),
  error: FeatureProjectStorageError,
});

export const { CodeAnalysis, DecisionHistory, inspect } = makeImpact('hosted',
  () => new FeatureProjectStorageError({ reason: 'invalid-record' }),
);
export type CodeAnalysis = (typeof CodeAnalysis)['Identifier'];
export type DecisionHistory = (typeof DecisionHistory)['Identifier'];
