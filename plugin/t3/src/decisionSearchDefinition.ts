import { ThreadId } from '@t3tools/contracts';
import { defineFeatureOperation } from '@t3tools/plugin-api/feature';
import { FeatureProjectStorageCursor, FeatureProjectStorageError } from '@t3tools/plugin-api/feature-project-storage';
import * as Schema from 'effect/Schema';
import { Decision } from './impact.ts';
import { queryTokens } from './recall/rank.ts';

export const pageSize = 64;
export const maxPages = 16;
export const maxScan = pageSize * maxPages;
const maxResults = 16;
const encoder = new TextEncoder();
const request = Schema.Struct({
  path: Schema.optionalKey(Decision.fields.path),
  revision: Schema.optionalKey(Decision.fields.revision.check(Schema.isGreaterThan(0))),
  query: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4096), Schema.makeFilter(value => {
    const count = queryTokens(value).length;
    return count > 0 && count <= 64 && encoder.encode(value).length <= 4096;
  }))),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxResults }))),
  page: Schema.optionalKey(Schema.Literal(true)),
  cursor: Schema.optionalKey(Schema.toType(FeatureProjectStorageCursor)),
});
const unit = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
export const score = Schema.Struct({
  rawCosine: Schema.Number.check(Schema.isBetween({ minimum: -1.0000001, maximum: 1.0000001 })),
  holographic: unit, decay: unit.check(Schema.isGreaterThan(0)), reinforcement: Schema.Literal(1), score: unit,
  scoreMillionths: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_000_000 })),
}).check(Schema.makeFilter(row => row.score <= row.decay && Math.round(row.score * 1_000_000) === row.scoreMillionths));
export const saved = Schema.Struct({
  ...Decision.fields, threadId: ThreadId,
  authoredAt: Decision.fields.authoredAt.check(Schema.makeFilter(value => {
    const time = Date.parse(value);
    return time > 0 && new Date(time).toISOString().replace('.000Z', 'Z') === value.replace('.000Z', 'Z');
  })),
});
const cited = { ...saved.fields, source: Schema.Literal('unavailable') };
export const ranked = Schema.Struct({ ...cited, scoreMillionths: score.fields.scoreMillionths, decay: score.fields.decay });
const ready = {
  state: Schema.Literal('ready'), projectRevision: Decision.fields.revision,
  coverage: Schema.Literals(['complete', 'partial']), more: Schema.Boolean,
  scanned: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: maxScan })),
  next: Schema.NullOr(FeatureProjectStorageCursor),
};

export const readDecisions = defineFeatureOperation({
  localId: 'decision-search', version: '1', scope: 'thread', access: 'read',
  input: Schema.StructWithRest(request, [Schema.Record(Schema.String, Schema.Unknown)]).check(
    Schema.makeFilter(value => Object.keys(value).every(key => Object.hasOwn(request.fields, key)) &&
      !(value.cursor && value.path !== undefined && value.revision !== undefined)),
  ),
  output: Schema.Union([
    Schema.Struct({ ...ready, mode: Schema.Literal('list'),
      decisions: Schema.Array(Schema.Struct(cited)).check(Schema.isMaxLength(maxResults)) }),
    Schema.Struct({ ...ready, mode: Schema.Literal('ranked'),
      decisions: Schema.Array(ranked).check(Schema.isMaxLength(maxResults)) }),
    Schema.Struct({ state: Schema.Literal('unavailable'), mode: Schema.Literal('ranked') }),
  ]),
  error: FeatureProjectStorageError,
});
