import { PullRequestChecksState, PullRequestReviewDecision, PullRequestState } from '@t3tools/contracts';
import { defineFeatureOperation } from '@t3tools/plugin-api/feature';
import { FeatureProjectStorageCursor, FeatureProjectStorageError } from '@t3tools/plugin-api/feature-project-storage';
import * as Schema from 'effect/Schema';

const nullable = Schema.NullOr(Schema.String);
const checkout = Schema.Struct({ id: Schema.String, name: Schema.String, branch: nullable });
const workIdentity = { id: Schema.String, scope: Schema.String, key: Schema.String, title: nullable };
const linkedWork = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('pr'), ...workIdentity,
    linkKey: Schema.optionalKey(Schema.Struct({ host: Schema.String, repository: Schema.String, number: Schema.Int })),
    snapshot: Schema.NullOr(Schema.Struct({
    state: PullRequestState, draft: Schema.Boolean, checks: Schema.NullOr(PullRequestChecksState),
    review: Schema.NullOr(PullRequestReviewDecision), syncedAt: Schema.String,
  })) }),
  Schema.Struct({ kind: Schema.Literal('issue'), ...workIdentity }),
]);
const actor = Schema.Struct({
  settled: Schema.optionalKey(Schema.Boolean), quiet: Schema.optionalKey(Schema.Boolean),
  files: Schema.optionalKey(Schema.Array(Schema.Struct({
    id: Schema.String, kind: Schema.Literals(['file_change', 'checkpoint']), path: Schema.String,
    status: Schema.String, at: Schema.String, checkoutId: nullable,
    revision: Schema.optionalKey(Schema.String), action: Schema.optionalKey(Schema.String),
    additions: Schema.optionalKey(Schema.Int), deletions: Schema.optionalKey(Schema.Int),
  }))),
  checkout: Schema.optionalKey(checkout), work: Schema.optionalKey(Schema.Array(linkedWork)),
  id: Schema.String, name: Schema.String, provider: Schema.String, parentId: nullable,
  link: Schema.Literals(['root', 'linked', 'missing_parent', 'cycle']),
  status: nullable, startedAt: nullable, endedAt: nullable,
});
const operation = Schema.Struct({
  id: Schema.String, actorId: nullable, kind: Schema.String, label: Schema.String, status: Schema.String,
});
const request = Schema.Struct({
  owner: Schema.Struct({
    environmentId: Schema.String, projectId: Schema.String, threadId: Schema.String, requestId: Schema.String,
  }),
  implicated: Schema.NullOr(Schema.Struct({
    actorId: Schema.String, precision: Schema.Literals(['exact', 'ancestor']),
  })),
  kind: Schema.String, reason: nullable,
  response: Schema.Union([
    Schema.Struct({ type: Schema.Literals(['live', 'message']) }),
    Schema.Struct({ type: Schema.Literal('not_resumable'), reason: Schema.String }),
  ]),
});

export const ThreadSummary = Schema.Struct({
  type: Schema.Literal('thread'),
  threadId: Schema.String,
  revision: Schema.String,
  watermark: Schema.optionalKey(Schema.Int),
  actors: Schema.Array(actor),
  operations: Schema.Array(operation),
  requests: Schema.Array(request),
  gaps: Schema.Array(Schema.String),
});
export type ThreadSummary = typeof ThreadSummary.Type;

export const Checkpoint = Schema.Struct({
  type: Schema.Literal('checkpoint'),
  cache: Schema.String,
  cursor: Schema.NullOr(Schema.String),
});

export const identity = {
  pluginId: 'tracedecay/workspace', releaseId: 'tracedecay-v1', hostApiVersion: '1',
} as const;

export const openIssues = defineFeatureOperation({
  localId: 'open-issues', version: '1', scope: 'project', access: 'read',
  input: Schema.Struct({}),
  output: Schema.Struct({
    observedAt: Schema.String, partial: Schema.Boolean,
    issues: Schema.Array(Schema.Struct({ kind: Schema.Literal('issue'), ...workIdentity, stateName: Schema.String })),
  }),
  error: FeatureProjectStorageError,
});

export const readSquad = defineFeatureOperation({
  localId: 'squad', version: '1', scope: 'project', access: 'read',
  input: Schema.Struct({
    cursor: Schema.optionalKey(FeatureProjectStorageCursor),
    knownRevision: Schema.optionalKey(Schema.Int),
  }),
  output: Schema.Struct({
    revision: Schema.Int,
    state: Schema.Literals(['ready', 'updating', 'unchanged', 'retrying']),
    threads: Schema.Array(ThreadSummary),
    next: Schema.NullOr(FeatureProjectStorageCursor),
  }),
  error: FeatureProjectStorageError,
});
