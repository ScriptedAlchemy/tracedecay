import { QueryFailure } from './core/queryFailure.ts';
import { defineFeatureOperation } from '@t3tools/plugin-api/feature';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as SchemaTransformation from 'effect/SchemaTransformation';
import { projectRepositories, projectWorktreeId, repositoryListing } from './schema.ts';
import { HostedProjectCodeResult, projectCodeQuerySchema } from './core/projectCode.ts';

const repository = Schema.String.check(Schema.isBetweenLength(1, 512));
const hosted = projectCodeQuerySchema({
  repository: Schema.optionalKey(repository), worktreeId: Schema.optionalKey(projectWorktreeId),
}).check(Schema.makeFilter(input => input.repository === undefined || input.worktreeId === undefined ||
  'Choose either repository or worktreeId.'));
const decodeQuery = Schema.decodeUnknownResult(hosted, { onExcessProperty: 'error' });
type Query = typeof hosted.Type;

export const readCode = defineFeatureOperation({
  localId: 'code-query', version: '1', scope: 'thread', access: 'read',
  // Validate the original selector checks as well as the host-only repository ID.
  input: Schema.declare((value): value is Query => Result.isSuccess(decodeQuery(value)), {
    toCodecJson: () => Schema.link<Query>()(hosted, SchemaTransformation.passthrough()),
  }),
  output: HostedProjectCodeResult, error: QueryFailure,
});

export const readRepositories = defineFeatureOperation({
  localId: 'code-repositories', version: '1', scope: 'thread', access: 'read',
  input: Schema.Union([
    Schema.Struct({ worktrees: Schema.Literal(true), offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))) }),
    projectRepositories.input,
  ]),
  output: repositoryListing.mapFields(fields => ({
    ...fields,
    // A worktree page lists checkouts only. Registered folders come from `{}`, so an empty list would read as none.
    repositories: Schema.optionalKey(fields.repositories),
    worktrees: Schema.optionalKey(Schema.Array(Schema.Struct({
      id: projectWorktreeId, repositoryId: Schema.String, name: Schema.String, branch: Schema.NullOr(Schema.String),
      branchUnknown: Schema.optionalKey(Schema.Literal(true)), head: Schema.NullOr(Schema.String),
    }))),
    nextOffset: Schema.optionalKey(Schema.NullOr(Schema.Int)),
    truncated: Schema.optionalKey(Schema.Boolean),
    observedAt: Schema.optionalKey(Schema.String),
  })),
  error: Schema.Never,
});
