import { PullRequestCheckStatus, PullRequestState, ThreadPullRequestKey } from '@t3tools/contracts';
import { defineFeatureOperation } from '@t3tools/plugin-api/feature';
import { defineFeatureCommand } from '@t3tools/plugin-api/feature-domain';
import { FeatureProjectStorageCommit, FeatureProjectStorageError } from '@t3tools/plugin-api/feature-project-storage';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';

const path = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(360),
  Schema.makeFilter(value => !/[\\:\x00-\x1f]/.test(value) && value.split('/').every(
    part => part !== '' && part !== '.' && part !== '..' && part.toLowerCase() !== '.git')));
const sha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const revision = FeatureProjectStorageCommit.fields.expectedRevision;
const query = Schema.Struct({
  path, symbol: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256))),
});
const entry = Schema.Struct({ path, name: Schema.String, line: Schema.Int.check(Schema.isGreaterThan(0)) });
const coverage = Schema.Struct({
  state: Schema.Literal('partial'), scope: Schema.Literal('supplied_files'),
  relationSemantics: Schema.Literal('static_candidates'),
  filesListed: Schema.Int, filesIndexed: Schema.Int, filesPartial: Schema.Int,
  filesUnsupported: Schema.Int, filesWithheld: Schema.Int, edgeAbstentions: Schema.Int,
  testProviderState: Schema.String, testAttributionLimited: Schema.Boolean, resultLimitReached: Schema.Boolean,
});
export const Analysis = Schema.Union([
  Schema.Struct({ state: Schema.Literals(['missing', 'unavailable', 'invalid-path', 'unindexed', 'changed']) }),
  Schema.Struct({
    state: Schema.Literal('ready'), path, worktree: sha, digest: sha, sourceDigest: Schema.String,
    generation: Schema.String, head: Schema.NullOr(Schema.String), reused: Schema.Boolean,
    selection: Schema.Literals(['file', 'symbol', 'symbol_not_found', 'symbol_ambiguous']),
    symbols: Schema.Array(entry), callers: Schema.Array(entry), tests: Schema.Array(entry),
    coverage, omitted: Schema.Int,
  }),
]);
const citation = {
  path, worktree: sha, digest: sha,
  note: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(768), Schema.makeFilter(value => !!value.trim())),
};
export const Decision = Schema.Struct({
  ...citation, threadId: Schema.NullOr(Schema.String), authoredAt: Schema.String, revision,
  checkoutRevision: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
});
export type Decision = typeof Decision.Type;
export const remember = defineFeatureCommand({
  localId: 'remember', version: '1',
  input: Schema.Struct({ ...citation, projectRevision: revision }),
  output: Decision, error: Schema.Never,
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

export const readImpact = defineFeatureOperation({
  localId: 'impact', version: '1', scope: 'thread', access: 'read',
  input: Schema.Struct({ ...query.fields, linkedPullRequest: Schema.optionalKey(ThreadPullRequestKey) }),
  output: Schema.Struct({
    analysis: Analysis, projectRevision: revision, more: Schema.Boolean,
    linkedChecks: Schema.optionalKey(checks),
    decisions: Schema.Array(Schema.Struct({
      ...Decision.fields, source: Schema.Literals(['matching', 'changed', 'other-worktree', 'unavailable']),
    })),
  }),
  error: FeatureProjectStorageError,
});

export class CodeAnalysis extends Context.Service<CodeAnalysis, {
  read: (input: typeof query.Type) => Effect.Effect<typeof Analysis.Type>;
}>()('tracedecay/CodeAnalysis') {}

export class DecisionHistory extends Context.Service<DecisionHistory, {
  read: (path: string) => Effect.Effect<{
    revision: number; items: readonly Decision[]; more: boolean;
  }, FeatureProjectStorageError>;
}>()('tracedecay/DecisionHistory') {}

export const inspect = Effect.fn('TraceDecay.inspect')(function* (input: typeof query.Type) {
  const analysis = yield* (yield* CodeAnalysis).read(input);
  const page = yield* (yield* DecisionHistory).read(input.path);
  if (page.items.some(item => item.path !== input.path || item.revision < 1 || item.revision > page.revision))
    return yield* new FeatureProjectStorageError({ reason: 'invalid-record' });
  function source(item: Decision) {
    if (analysis.state !== 'ready') return 'unavailable';
    if (item.worktree !== analysis.worktree) return 'other-worktree';
    return item.digest === analysis.digest ? 'matching' : 'changed';
  }
  return {
    analysis, projectRevision: page.revision, more: page.more,
    decisions: page.items.map(item => ({ ...item, source: source(item) })),
  } satisfies typeof readImpact.output.Type;
});
