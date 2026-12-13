import { PullRequestCheckStatus, PullRequestState, ThreadPullRequestKey } from '@t3tools/contracts';
import { defineFeatureOperation } from '@t3tools/plugin-api/feature';
import { defineFeatureCommand } from '@t3tools/plugin-api/feature-domain';
import { FeatureProjectStorageError } from '@t3tools/plugin-api/feature-project-storage';
import * as Schema from 'effect/Schema';
import { Decision, ImpactQuery, ImpactResult, makeImpact, RememberInput } from './core/impact.ts';

export { Analysis, Decision } from './core/impact.ts';

export const remember = defineFeatureCommand({
  localId: 'remember', version: '2',
  input: RememberInput,
  output: Schema.Record(Schema.String, Schema.Unknown)
    .check(Schema.makeFilter(value => Object.keys(value).length === 1))
    .pipe(Schema.decodeTo(Schema.Struct({
      decisionRevision: Decision.fields.revision.check(Schema.isGreaterThan(0)),
    }))),
  error: Schema.Never,
});
export const decisionDomain = {
  localId: 'knowledge', stateVersion: 1,
  commands: [{ localId: remember.localId, version: remember.version }], events: [], tasks: [],
} as const;
export const decisions = {
  localId: 'decisions', schemaVersion: 1, minimumReaderVersion: 1, migrations: [],
} as const;

const checks = Schema.Union([
  Schema.Struct({ state: Schema.Literals(['unavailable', 'unlinked', 'stale']) }),
  Schema.Struct({
    state: Schema.Literal('observed'), linkKey: ThreadPullRequestKey, revision: Schema.String,
    pullRequestState: PullRequestState, headSha: Schema.NullOr(Schema.String),
    observedAt: Schema.NullOr(Schema.Finite),
    comparedToLocalCommit: Schema.Literals(['same', 'different', 'unknown']),
    counts: Schema.Array(Schema.Struct({ status: PullRequestCheckStatus, count: Schema.Int })),
    attention: Schema.Array(Schema.Struct({ name: Schema.String, status: PullRequestCheckStatus })),
    approvals: Schema.NullOr(Schema.Int),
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
  input: Schema.Struct({ ...ImpactQuery.fields, linkedPullRequest: Schema.optionalKey(ThreadPullRequestKey) }),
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
