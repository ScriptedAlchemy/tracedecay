import { QueryFailure } from './core/queryFailure.ts';
import { defineFeatureOperation } from '@t3tools/plugin-api/feature';
import { FeatureProjectStorageError } from '@t3tools/plugin-api/feature-project-storage';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as SchemaTransformation from 'effect/SchemaTransformation';
import { projectCodeQuerySchema, ProjectCodeQueryResult } from './core/projectCode.ts';

const repository = Schema.String.check(Schema.isBetweenLength(1, 512));
const hosted = projectCodeQuerySchema({ repository: Schema.optionalKey(repository) });
const decodeQuery = Schema.decodeUnknownResult(hosted, { onExcessProperty: 'error' });
type Query = typeof hosted.Type;

export const readCode = defineFeatureOperation({
  localId: 'code-query', version: '1', scope: 'thread', access: 'read',
  // Validate the original selector checks as well as the host-only repository ID.
  input: Schema.declare((value): value is Query => Result.isSuccess(decodeQuery(value)), {
    toCodecJson: () => Schema.link<Query>()(hosted, SchemaTransformation.passthrough()),
  }),
  output: ProjectCodeQueryResult, error: Schema.Union([FeatureProjectStorageError, QueryFailure]),
});

export const readRepositories = defineFeatureOperation({
  localId: 'code-repositories', version: '1', scope: 'thread', access: 'read',
  input: Schema.Record(Schema.String, Schema.Never),
  output: Schema.Struct({
    repositories: Schema.Array(Schema.Struct({ id: repository, name: Schema.String.check(Schema.isMaxLength(256)) }))
      .check(Schema.isMaxLength(64)),
    partial: Schema.Boolean,
  }),
  error: Schema.Never,
});
