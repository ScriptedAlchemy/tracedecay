import { failureDetails } from '../core/queryFailure.ts';
import { FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import { defineFeatureOperation } from '@t3tools/plugin-api/feature';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as SchemaTransformation from 'effect/SchemaTransformation';
import { sha256Hex as digest } from '../core/hex.ts';
import { codePath } from '../core/path.ts';

export const lineageMaxProofs = 64;
export const lineageMaxLines = 2_048;
export const lineageMaxSymbols = 64;
export const lineageMaxEdits = 24;
export const lineageMaxHunks = 16;
export const lineageMaxSpans = 32;
export const lineageMaxSpanSymbols = 8;
const line = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 0xffff_ffff }));
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const identifier = Schema.String.check(Schema.isBetweenLength(1, 512));
const selector = Schema.String.check(Schema.isBetweenLength(1, 256),
  Schema.makeFilter(value => value.trim() === value && !/[\p{Cc}\p{Cf}]/u.test(value)));
const rows = <S extends Schema.Constraint>(schema: S, limit: number) =>
  Schema.Array(schema).check(Schema.isMaxLength(limit));
const revision = Schema.String.check(Schema.isBetweenLength(1, 128));
const changedRange = Schema.Struct({ startLine: line, endLine: line }).check(
  Schema.makeFilter(({ startLine, endLine }) => startLine <= endLine),
);

export const CodeLineageInput = Schema.Struct({
  filePath: codePath,
  symbol: Schema.optionalKey(selector),
  repository: Schema.optionalKey(identifier),
});
export type CodeLineageInput = typeof CodeLineageInput.Type;

export const LineageSymbol = Schema.Struct({
  id: Schema.String.check(Schema.isBetweenLength(1, 2048)), name: identifier, qualifiedName: Schema.String.check(Schema.isBetweenLength(1, 2048)),
  startLine: line, endLine: line, startColumn: count, endColumn: count,
}).check(Schema.makeFilter(value => value.startLine < value.endLine ||
  (value.startLine === value.endLine && value.startColumn < value.endColumn)));
export type LineageSymbol = typeof LineageSymbol.Type;

export const PostimageStatus = Schema.Literals(['matched', 'historical', 'ambiguous', 'unknown']);
export type PostimageStatus = typeof PostimageStatus.Type;
export const WorkerResult = Schema.Struct({
  ...failureDetails,
  checkoutPath: Schema.String.check(Schema.isBetweenLength(1, 4096)),
  filePath: codePath,
  state: Schema.Literals(['verified', 'missing', 'unavailable']),
  digest: Schema.NullOr(digest),
  symbolsComplete: Schema.Boolean,
  symbols: rows(LineageSymbol, lineageMaxSymbols),
  postimages: rows(PostimageStatus, lineageMaxProofs),
});

const state = Schema.Literals(['matched', 'historical', 'ambiguous', 'deleted', 'renamed', 'unknown']);
const Gap = Schema.Literals([
  'history-limit', 'record-limit', 'record-unavailable', 'invalid-edit', 'execution-unverified',
  'checkpoint-observation', 'path-unverified', 'checkout-unverified', 'patch-unavailable', 'proof-limit',
  'postimage-ambiguous', 'postimage-unverified', 'deletion-unmapped', 'symbol-coverage-incomplete',
  'symbol-ambiguous', 'symbol-range-unmapped', 'file-missing', 'worker-unavailable', 'result-limit',
]);
export type LineageGap = typeof Gap.Type;
const Edit = Schema.Struct({
  itemId: identifier,
  owner: Schema.Struct({
    threadId: identifier, rootNodeId: identifier, toolNodeId: identifier,
    providerThreadId: Schema.NullOr(identifier), providerTurnId: Schema.NullOr(identifier),
  }),
  run: Schema.NullOr(Schema.Struct({ id: identifier, status: identifier })),
  action: Schema.Literals(['add', 'update', 'delete', 'rename', 'unknown']),
  previousPath: Schema.NullOr(codePath),
  filePath: codePath,
  hunks: rows(Schema.Struct({
    state,
    before: rows(changedRange, lineageMaxLines), after: rows(changedRange, lineageMaxLines),
    symbolChanges: rows(Schema.Struct({
      line, startColumn: count, endColumn: count,
      symbolIds: rows(LineageSymbol.fields.id, lineageMaxSpanSymbols),
    }).check(Schema.makeFilter(span => span.startColumn < span.endColumn && span.symbolIds.length > 0)), lineageMaxSpans),
  }), lineageMaxHunks),
});
export type LineageEdit = typeof Edit.Type;

export const CodeLineageResult = Schema.Struct({
  filePath: codePath,
  symbol: Schema.optionalKey(selector),
  repository: Schema.optionalKey(identifier),
  revision,
  sourceDigest: Schema.NullOr(digest),
  symbols: rows(LineageSymbol, lineageMaxSymbols),
  edits: rows(Edit, lineageMaxEdits),
  coverage: Schema.Struct({
    history: Schema.Literals(['complete', 'partial', 'unavailable']),
    checkout: Schema.Literals(['verified', 'missing', 'unavailable']),
    symbols: Schema.Literals(['complete', 'partial', 'unavailable']),
    itemsScanned: count,
    gaps: rows(Gap, Gap.literals.length),
  }),
});
export type CodeLineageResult = typeof CodeLineageResult.Type;

const decode = Schema.decodeUnknownResult(CodeLineageInput, { onExcessProperty: 'error' });
export const readCodeLineage = defineFeatureOperation({
  localId: 'code-lineage', version: '1', scope: 'thread', access: 'read',
  input: Schema.declare((value): value is CodeLineageInput => Result.isSuccess(decode(value)), {
    toCodecJson: () => Schema.link<CodeLineageInput>()(CodeLineageInput, SchemaTransformation.passthrough()),
  }),
  output: CodeLineageResult,
  // T3 also handles infrastructure and access failures from the worker invocation.
  error: FeatureEvidenceError,
});
