import { defineFeatureOperation } from '@t3tools/plugin-api/feature';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as SchemaTransformation from 'effect/SchemaTransformation';
import { HostedSourceResult, sourceQuerySchema } from './core/hostedSource.ts';
import { QueryFailure } from './core/queryFailure.ts';

const query = sourceQuerySchema({ repository: Schema.optionalKey(Schema.String.check(Schema.isBetweenLength(1, 512))) });
const decode = Schema.decodeUnknownResult(query, { onExcessProperty: 'error' });
type Query = typeof query.Type;

export const readCodeSource = defineFeatureOperation({
  localId: 'code-source', version: '1', scope: 'thread', access: 'read', requiresCheckout: true,
  input: Schema.declare((value): value is Query => Result.isSuccess(decode(value)), {
    toCodecJson: () => Schema.link<Query>()(query, SchemaTransformation.passthrough()),
  }),
  output: HostedSourceResult, error: QueryFailure,
});
