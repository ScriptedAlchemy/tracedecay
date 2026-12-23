import type { FeatureClient } from '@t3tools/plugin-api/feature-client';
import type { Actor, SymbolBench } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import type { CodeLineageResult } from './lineage/definition.ts';
import { observationId, readResidentLineage, residentSources, type ResidentScope } from './residentEvidence.ts';

/**
 * The innermost declaration that holds every line of one edit. T3 saved the edit's text and the engine found that
 * text at these lines of the verified file. Anything less certain names no declaration: a hunk that moved, was
 * replaced or only deleted lines, an edit across declarations, or an incomplete symbol list.
 */
export function editedSymbol(result: CodeLineageResult, itemId: string): SymbolBench | undefined {
  const { sourceDigest, coverage, filePath, symbols } = result;
  if (sourceDigest === null || coverage.checkout !== 'verified' || coverage.symbols !== 'complete') return;
  const edits = result.edits.filter(edit => edit.itemId === itemId);
  const edit = edits[0];
  if (!edit || edits.length !== 1 || edit.filePath !== filePath || !edit.hunks.length ||
      edit.hunks.some(hunk => hunk.state !== 'matched' || !hunk.after.length)) return;
  const ranges = edit.hunks.flatMap(hunk => hunk.after);
  const first = Math.min(...ranges.map(range => range.startLine)), last = Math.max(...ranges.map(range => range.endLine));
  const span = (symbol: { startLine: number; endLine: number }) => symbol.endLine - symbol.startLine;
  const holders = symbols.filter(symbol => symbol.startLine <= first && symbol.endLine >= last)
    .sort((a, b) => span(a) - span(b));
  const [inner, next] = holders;
  if (!inner || (next && span(next) === span(inner))) return;
  return { path: filePath, digest: sourceDigest, name: inner.name, line: inner.startLine, endLine: inner.endLine };
}

/** Reads the bench of an actor's latest completed edit to `path`. */
export async function readSymbolBench(
  client: FeatureClient, scope: ResidentScope, actor: Actor, path: string, signal: AbortSignal,
): Promise<SymbolBench | undefined> {
  let latest: NonNullable<Actor['files']>[number] | undefined;
  for (const file of actor.files ?? [])
    if (file.kind === 'file_change' && file.status === 'completed' && (!latest || file.at >= latest.at)) latest = file;
  if (latest?.path !== path) return;
  for (const source of residentSources(actor, scope) ?? []) {
    const read = await readResidentLineage(client, scope, source, path, signal);
    if (signal.aborted) return;
    if (!read.ok) continue;
    for (const { itemId, owner } of read.result.edits)
      if (await observationId(scope, owner.threadId, itemId) === latest.id) return editedSymbol(read.result, itemId);
  }
  return;
}
