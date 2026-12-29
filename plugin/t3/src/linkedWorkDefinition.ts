import { RunId, TurnItemId } from '@t3tools/contracts';
import { defineFeatureOperation } from '@t3tools/plugin-api/feature';
import * as Schema from 'effect/Schema';
import { strictStruct } from './strictStruct.ts';

const path = Schema.String.check(Schema.isBetweenLength(1, 512));
export const linkedWorkEvidence = defineFeatureOperation({
  localId: 'linked-work-evidence', version: '1', scope: 'thread', access: 'read',
  input: strictStruct({
    target: Schema.Union([
      Schema.Struct({
        kind: Schema.Literal('pull-request'), host: Schema.String, repository: Schema.String, number: Schema.Int,
        headSha: Schema.NullOr(Schema.String),
        checks: Schema.Struct({ passed: Schema.Int, pending: Schema.Int, failed: Schema.Int, incomplete: Schema.Boolean }),
      }),
      Schema.Struct({
        kind: Schema.Literal('issue'), tracker: Schema.String, host: Schema.String, scope: Schema.String, key: Schema.String,
      }),
    ]),
    reviewPaths: Schema.Array(path).check(Schema.isMaxLength(20)),
  }),
  output: Schema.Struct({
    recordedChanges: Schema.Array(Schema.Struct({ itemId: TurnItemId, runId: Schema.NullOr(RunId), path }))
      .check(Schema.isMaxLength(5)),
  }),
  error: Schema.Never,
});
