import { defineFeatureOperation } from '@t3tools/plugin-api/feature';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as SchemaTransformation from 'effect/SchemaTransformation';
import { ProjectCodeQuery, ProjectCodeQueryResult } from './core/projectCode.ts';

const strict = { onExcessProperty: 'error' } as const;
const decodeQuery = Schema.decodeUnknownResult(ProjectCodeQuery, strict);
type Query = typeof ProjectCodeQuery.Type;

export const readCode = defineFeatureOperation({
  localId: 'code-query', version: '1', scope: 'thread', access: 'read',
  // The host decoder normally drops excess keys. Refuse caller-supplied scope overrides.
  input: Schema.declare((value): value is Query => Result.isSuccess(decodeQuery(value)), {
    toCodecJson: () => Schema.link<Query>()(ProjectCodeQuery, SchemaTransformation.passthrough()),
  }),
  output: ProjectCodeQueryResult, error: Schema.Never,
});
