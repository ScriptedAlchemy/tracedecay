import { isAbsolute, resolve } from 'node:path';
import { type PluginOperationScope, PLUGIN_OPERATION_MAX_BYTES } from '@t3tools/contracts';
import { FeatureEvidence, FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import { FeatureInvocation, implementFeatureOperation } from '@t3tools/plugin-api/feature-server';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { activeWorkspace, repositoryRoot, selectableWorkspace, selectRepository } from '../workspaceScope.ts';
import { readEdits, stale } from './evidence.ts';
import { type ChangedLine, type Postimage } from './patch.ts';
import {
  readCodeLineage, CodeLineageInput, WorkerResult, lineageMaxProofs, lineageMaxSpans, lineageMaxSpanSymbols,
  type CodeLineageResult, type LineageEdit, type LineageGap, type LineageSymbol,
} from './definition.ts';

const decodeWorker = Schema.decodeUnknownResult(WorkerResult, { onExcessProperty: 'error' });
const decodeInput = Schema.decodeUnknownResult(CodeLineageInput, { onExcessProperty: 'error' });
const unavailable = () => new FeatureEvidenceError({ reason: 'unavailable' });
const historyGaps = new Set<LineageGap>([
  'history-limit', 'record-limit', 'record-unavailable', 'invalid-edit', 'execution-unverified',
  'checkpoint-observation', 'path-unverified', 'checkout-unverified', 'patch-unavailable', 'result-limit',
]);

type QueryWorker = NonNullable<FeatureInvocation['Service']['queryProjectWorker']>;

function symbolChange(symbol: LineageSymbol, span: ChangedLine) {
  if (span.line < symbol.startLine || span.line > symbol.endLine) return;
  const startColumn = span.line === symbol.startLine ? Math.max(span.startColumn, symbol.startColumn) : span.startColumn;
  const endColumn = span.line === symbol.endLine ? Math.min(span.endColumn, symbol.endColumn) : span.endColumn;
  // In a replacement, the changed interval can enclose unchanged text. An insertion
  // has no old line so every column overlapping the native symbol is part of the edit.
  if (endColumn <= startColumn || (!span.inserted && (span.startColumn !== startColumn || span.endColumn !== endColumn))) return;
  return { line: span.line, startColumn, endColumn, symbolId: symbol.id };
}

/** The evidence service and worker callback must both be bound by T3 for the supplied scope. */
export const queryCodeLineage = Effect.fn('TraceDecay.queryCodeLineage')(function* (
  input: CodeLineageInput,
  source: FeatureEvidence['Service'],
  scope: PluginOperationScope,
  queryProjectWorker?: QueryWorker,
) {
  // T3 withholds this capability when the caller lacks checkout access. Edit history is scoped too.
  if (!queryProjectWorker) return yield* unavailable();
  if (Result.isFailure(decodeInput(input))) return yield* new FeatureEvidenceError({ reason: 'invalid-input' });
  const readWorkspace = selectableWorkspace(source, input.repository);
  const before = yield* readWorkspace;
  if (!activeWorkspace(before, scope) || !isAbsolute(before.cwd))
    return yield* new FeatureEvidenceError({ reason: 'invalid-scope' });
  const selection = yield* selectRepository(before, input.repository);
  if (selection.state === 'ambiguous') return yield* unavailable();
  if (selection.state !== 'selected' || !isAbsolute(selection.root))
    return yield* new FeatureEvidenceError({ reason: 'invalid-scope' });
  const { repository: selected, root } = selection;
  const gaps = new Set<LineageGap>();
  const history = yield* readEdits(source, before, root, input.filePath, gaps);
  const postimages: (Postimage & { changedLines: number[] })[] = [];
  const proofIndices = new Map<string, number>();
  for (const edit of history.edits ?? []) {
    if (!edit.bound || edit.action === 'rename' || edit.action === 'delete') continue;
    for (const { postimage, changedLines } of edit.hunks) {
      if (postimage === null) continue;
      const key = JSON.stringify(postimage);
      let index = proofIndices.get(key);
      if (index === undefined) {
        if (postimages.length >= lineageMaxProofs) {
          gaps.add('proof-limit');
          continue;
        }
        index = postimages.length;
        proofIndices.set(key, index);
        postimages.push({ ...postimage, changedLines: [] });
      }
      // Different edits can prove the same bytes but change different lines.
      // Only send coordinates for selection. The digest covers the entire hunk.
      const lines = postimages[index]!.changedLines;
      for (const { line } of changedLines) {
        if (lines.length === lineageMaxSpans) break;
        if (!lines.includes(line)) lines.push(line);
      }
    }
  }
  const { filePath, symbol } = input;
  let verified: typeof WorkerResult.Type | undefined;
  // An invocation failure can mean that the checkout grant was revoked in flight.
  const raw = yield* queryProjectWorker('project', 'engine', {
    codeLineage: { filePath, ...(symbol === undefined ? {} : { symbol }), postimages },
  }, selected).pipe(Effect.mapError(unavailable));
  const decoded = decodeWorker(raw);
  if (Result.isSuccess(decoded)) {
    const result = decoded.success;
    if (result.checkoutPath !== resolve(root) || result.filePath !== filePath) return yield* unavailable();
    if (result.state === 'verified') {
      if (result.digest === null || result.postimages.length !== postimages.length ||
          new Set(result.symbols.map(row => row.id)).size !== result.symbols.length ||
          (symbol !== undefined && result.symbols.some(row => row.name !== symbol && row.qualifiedName !== symbol)))
        return yield* unavailable();
    } else if (result.digest !== null || result.symbolsComplete || result.symbols.length || result.postimages.length) {
      return yield* unavailable();
    }
    verified = result;
  } else if (raw === null || typeof raw !== 'object' || !('state' in raw) || raw.state !== 'unavailable' || Object.keys(raw).length !== 1) {
    return yield* unavailable();
  }
  const after = yield* readWorkspace;
  if (!activeWorkspace(after, scope, before) || after.revision !== before.revision || after.branch !== before.branch || repositoryRoot(after, selected) !== root)
    return yield* stale();

  const symbols = [...(verified?.symbols ?? [])];
  const checkout = verified?.state ?? 'unavailable';
  const ambiguousSymbol = symbol !== undefined && symbols.length > 1;
  if (checkout === 'unavailable') gaps.add('worker-unavailable');
  if (checkout === 'missing') gaps.add('file-missing');
  if (checkout === 'verified' && !verified?.symbolsComplete) gaps.add('symbol-coverage-incomplete');
  if (ambiguousSymbol) gaps.add('symbol-ambiguous');
  const edits: LineageEdit[] = [];
  for (const { hunks, bound, ...edit } of history.edits ?? []) {
    const resolved: LineageEdit['hunks'][number][] = [];
    for (const { before, after, changedLines, postimage } of hunks) {
      const index = postimage === null ? undefined : proofIndices.get(JSON.stringify(postimage));
      const match = index === undefined || !bound ? undefined : verified?.postimages[index];
      const state = edit.action === 'rename' ? 'renamed' : edit.action === 'delete' ? 'deleted' :
        match ?? (checkout === 'missing' && bound && postimage !== null ? 'historical' : 'unknown');
      if (state === 'ambiguous') gaps.add('postimage-ambiguous');
      if (state === 'unknown') gaps.add('postimage-unverified');
      if (postimage === null && before.length !== 0 && after.length === 0) gaps.add('deletion-unmapped');
      const canLink = state === 'matched' && !ambiguousSymbol && (symbol === undefined || verified?.symbolsComplete);
      const mappedAll = after.reduce((count, range) => count + range.endLine - range.startLine + 1, 0) === changedLines.length;
      const symbolChanges: LineageEdit['hunks'][number]['symbolChanges'][number][] = [];
      if (canLink) {
        const byLocation = new Map<string, string[]>();
        for (const span of changedLines) {
          for (const row of symbols) {
            const match = symbolChange(row, span);
            if (!match) continue;
            const { line, startColumn, endColumn, symbolId } = match;
            const key = JSON.stringify([line, startColumn, endColumn]);
            const ids = byLocation.get(key);
            if (ids !== undefined && ids.length < lineageMaxSpanSymbols) {
              ids.push(symbolId);
            } else if (ids === undefined && symbolChanges.length < lineageMaxSpans) {
              const symbolIds = [symbolId];
              byLocation.set(key, symbolIds);
              symbolChanges.push({ line, startColumn, endColumn, symbolIds });
            } else {
              gaps.add('result-limit');
            }
          }
        }
      }
      // Historical and unresolved evidence stays visible without linking it to a symbol.
      if (symbol !== undefined && canLink && mappedAll && symbolChanges.length === 0) continue;
      if (state === 'matched' && !mappedAll) gaps.add('symbol-range-unmapped');
      resolved.push({ state, before, after, symbolChanges });
    }
    if (hunks.length === 0) resolved.push({ state: edit.action === 'rename' ? 'renamed' :
      edit.action === 'delete' ? 'deleted' : 'unknown', before: [], after: [], symbolChanges: [] });
    if (resolved.length) edits.push({ ...edit, hunks: resolved });
  }

  const result = {
    ...input, revision: before.revision, sourceDigest: verified?.digest ?? null, symbols, edits,
    coverage: {
      history: 'complete' as CodeLineageResult['coverage']['history'], checkout,
      symbols: checkout !== 'verified' ? 'unavailable' : verified?.symbolsComplete ? 'complete' : 'partial',
      itemsScanned: history.itemsScanned ?? 0, gaps: [] as LineageGap[],
    },
  } satisfies CodeLineageResult;
  const byteLength = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  // Reserve enough space for coverage and the operation envelope.
  while (byteLength(result) > PLUGIN_OPERATION_MAX_BYTES - 1_024) {
    if (edits.length) edits.pop();
    else {
      symbols.pop();
      result.coverage.symbols = 'partial';
    }
    gaps.add('result-limit');
  }
  result.coverage.history = history === null ? 'unavailable' : [...gaps].some(gap => historyGaps.has(gap)) ? 'partial' : 'complete';
  result.coverage.gaps = [...gaps].sort();
  return result;
});

export const codeLineage = implementFeatureOperation(readCodeLineage, Effect.fn('TraceDecay.codeLineage')(function* (input) {
  const { scope, queryProjectWorker } = yield* FeatureInvocation;
  const source = yield* FeatureEvidence;
  return yield* queryCodeLineage(input, source, scope, queryProjectWorker);
}));
