import type { FeatureClient } from '@t3tools/plugin-api/feature-client';
import type { WorkspacePanelProps } from '@t3tools/plugin-api/ui';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import type { Actor } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import { readDelegation } from './delegation/expand.ts';
import { readProjectSummary } from './lcm/projectDefinition.ts';
import { CodeLineageInput, CodeLineageResult, readCodeLineage, type LineageSymbol } from './lineage/definition.ts';
import { identity } from './schema.ts';

export type ResidentScope = WorkspacePanelProps['scope'];
type Lineage = typeof CodeLineageResult.Type;
type Edit = Lineage['edits'][number];
type HunkState = Edit['hunks'][number]['state'];
export type RunSummary = Extract<typeof readProjectSummary.output.Type, { state: 'ready' }>;

/** Where a resident's recorded items can be read. `delegation` reads a local descendant through T3. */
export interface ResidentSource {
  readonly threadId: string;
  readonly via: 'thread' | 'delegation';
}

export const residentDeadlineMs = 20_000;
export const runExcerptChars = 2_000;
export const maxResidentPaths = 12;

function parseActorId(id: string): readonly string[] | null {
  try {
    const parts: unknown = JSON.parse(id);
    return Array.isArray(parts) && parts.every(part => typeof part === 'string' && part.length > 0) ? parts : null;
  } catch {
    return null;
  }
}

const panelThreadOwns = (parentId: string | null, panel: string) => {
  const parts = parentId === null ? null : parseActorId(parentId);
  return parts !== null && ((parts.length === 2 && parts[0] === 'thread') || (parts.length === 3 && parts[0] === 'node')) &&
    parts[1] === panel;
};

/**
 * The threads whose recorded items can belong to this resident, read only through the panel's own
 * thread scope or T3's descendant read from it. Returns null when the resident has no thread identity.
 */
export function residentSources(actor: Actor, scope: ResidentScope): readonly ResidentSource[] | null {
  const parts = parseActorId(actor.id);
  if (parts?.length === 2 && parts[0] === 'thread') {
    const threadId = parts[1]!;
    if (threadId === scope.threadId) return [{ threadId, via: 'thread' }];
    // A delegate's early items can be recorded in the delegating thread before its own thread exists.
    return [
      ...(panelThreadOwns(actor.parentId, scope.threadId) ? [{ threadId: scope.threadId, via: 'thread' } as const] : []),
      { threadId, via: 'delegation' },
    ];
  }
  if (parts?.length === 3 && parts[0] === 'node') {
    const threadId = parts[1]!;
    return [{ threadId, via: threadId === scope.threadId ? 'thread' : 'delegation' }];
  }
  return null;
}

export interface EditedPath {
  readonly path: string;
  readonly observationIds: ReadonlySet<string>;
  readonly edits: number;
  readonly latestAt: string;
}

const validInput = Schema.is(CodeLineageInput);

/** Paths from observed `file_change` items only. Checkpoints show state, not an edit, and earn no credit. */
export function editedPaths(actor: Actor): { paths: readonly EditedPath[]; checkpoints: number; incomplete: number; unsafe: number } {
  const byPath = new Map<string, { ids: Set<string>; latestAt: string }>();
  let checkpoints = 0;
  let incomplete = 0;
  let unsafe = 0;
  for (const file of actor.files ?? []) {
    if (file.kind !== 'file_change') {
      checkpoints++;
      continue;
    }
    if (file.status !== 'completed') {
      incomplete++;
      continue;
    }
    if (!validInput({ filePath: file.path })) {
      unsafe++;
      continue;
    }
    const entry = byPath.get(file.path);
    if (entry) {
      entry.ids.add(file.id);
      if (file.at > entry.latestAt) entry.latestAt = file.at;
    } else byPath.set(file.path, { ids: new Set([file.id]), latestAt: file.at });
  }
  const paths = [...byPath].map(([path, { ids, latestAt }]) => ({ path, observationIds: ids, edits: ids.size, latestAt }))
    .sort((a, b) => b.latestAt.localeCompare(a.latestAt) || a.path.localeCompare(b.path));
  return { paths, checkpoints, incomplete, unsafe };
}

/** Recomputes the squad projection's file observation identity. See fileEvidence.ts. */
export async function observationId(scope: ResidentScope, threadId: string, itemId: string): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify([scope.environmentId, scope.projectId, threadId, itemId]));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
}

export type ReadFailure = 'not-authorized' | 'unavailable' | 'stale' | 'identity-mismatch' | 'cancelled';

const operationScope = (scope: ResidentScope) =>
  ({ environmentId: scope.environmentId, projectId: scope.projectId, threadId: scope.threadId });

function failure(result: { code: string; pluginError?: unknown }): ReadFailure {
  if (result.code === 'cancelled') return 'cancelled';
  const error = result.pluginError;
  return typeof error === 'object' && error !== null && 'reason' in error && error.reason === 'stale' ? 'stale' : 'unavailable';
}

async function invokeRead(
  client: FeatureClient, scope: ResidentScope, source: ResidentSource, input: CodeLineageInput, signal: AbortSignal,
): Promise<{ ok: true; value: unknown } | { ok: false; reason: ReadFailure }> {
  const readScope = operationScope(scope);
  const operation = source.via === 'delegation' ? readDelegation : readCodeLineage;
  const options = { scope: readScope, signal, deadlineMs: residentDeadlineMs };
  try {
    if (!client.availability(identity, operation, readScope).available) return { ok: false, reason: 'not-authorized' };
    const result = source.via === 'delegation'
      ? await client.invoke(identity, readDelegation,
        { threadId: source.threadId, read: 'lineage', input } as typeof readDelegation.input.Type, options)
      : await client.invoke(identity, readCodeLineage, input, options);
    if (signal.aborted) return { ok: false, reason: 'cancelled' };
    return result.ok ? { ok: true, value: result.value } : { ok: false, reason: failure(result) };
  } catch {
    return { ok: false, reason: signal.aborted ? 'cancelled' : 'unavailable' };
  }
}

const decodeLineage = Schema.decodeUnknownResult(CodeLineageResult, { onExcessProperty: 'error' });

export type LineageRead = { ok: true; source: ResidentSource; result: Lineage } | { ok: false; source: ResidentSource; reason: ReadFailure };

/** One bounded code-lineage read. A reply for another file or thread is rejected whole. */
export async function readResidentLineage(
  client: FeatureClient, scope: ResidentScope, source: ResidentSource, filePath: string, signal: AbortSignal,
): Promise<LineageRead> {
  const reply = await invokeRead(client, scope, source, { filePath }, signal);
  if (!reply.ok) return { ok: false, source, reason: reply.reason };
  const decoded = decodeLineage(reply.value);
  if (Result.isFailure(decoded)) return { ok: false, source, reason: 'unavailable' };
  const result = decoded.success;
  if (result.filePath !== filePath || result.repository !== undefined || result.symbol !== undefined ||
      result.edits.some(edit => edit.owner.threadId !== source.threadId ||
        (edit.filePath !== filePath && edit.previousPath !== filePath)))
    return { ok: false, source, reason: 'identity-mismatch' };
  return { ok: true, source, result };
}

export interface CreditedEdit {
  readonly key: string;
  readonly source: ResidentSource;
  readonly itemId: string;
  readonly action: Edit['action'];
  readonly previousPath: string | null;
  readonly run: Edit['run'];
  readonly hunks: Readonly<Partial<Record<HunkState, number>>>;
  readonly symbols: readonly LineageSymbol[];
}

export interface Attribution {
  readonly edits: readonly CreditedEdit[];
  /** Recorded edits to this path that are not this resident's observed items. They earn no credit. */
  readonly uncredited: number;
  /** This resident's observed items that no read returned. */
  readonly unmatched: number;
  readonly checkout: 'verified' | 'mixed' | 'unverified';
  readonly partial: boolean;
  readonly gaps: readonly string[];
  readonly failures: readonly { readonly source: ResidentSource; readonly reason: ReadFailure }[];
}

/** Credits an edit only when its exact item identity is one of this resident's observations for this path. */
export async function attribute(
  scope: ResidentScope, path: EditedPath, reads: readonly LineageRead[],
): Promise<Attribution> {
  const edits: CreditedEdit[] = [];
  const matched = new Set<string>();
  const gaps = new Set<string>();
  const failures: Attribution['failures'][number][] = [];
  let uncredited = 0;
  let verified = 0;
  let unverified = 0;
  let partial = false;
  for (const read of reads) {
    if (!read.ok) {
      failures.push({ source: read.source, reason: read.reason });
      partial = true;
      continue;
    }
    const { result, source } = read;
    const current = result.coverage.checkout === 'verified' && result.sourceDigest !== null;
    if (current) verified++;
    else unverified++;
    if (result.coverage.history !== 'complete' || result.coverage.symbols !== 'complete') partial = true;
    for (const gap of result.coverage.gaps) gaps.add(gap);
    const symbols = new Map(result.symbols.map(symbol => [symbol.id, symbol]));
    for (const edit of result.edits) {
      const id = await observationId(scope, edit.owner.threadId, edit.itemId);
      if (!path.observationIds.has(id) || matched.has(id)) {
        if (!path.observationIds.has(id)) uncredited++;
        continue;
      }
      matched.add(id);
      const hunks: Partial<Record<HunkState, number>> = {};
      const credited = new Map<string, LineageSymbol>();
      for (const hunk of edit.hunks) {
        hunks[hunk.state] = (hunks[hunk.state] ?? 0) + 1;
        // Only a hunk whose saved postimage matches the verified current file maps to a current declaration.
        if (!current || edit.filePath !== path.path || hunk.state !== 'matched') continue;
        for (const span of hunk.symbolChanges) {
          for (const symbolId of span.symbolIds) {
            const symbol = symbols.get(symbolId);
            if (symbol) credited.set(symbol.id, symbol);
            else gaps.add('symbol-unlisted');
          }
        }
      }
      edits.push({
        key: id, source, itemId: edit.itemId, action: edit.action, previousPath: edit.previousPath, run: edit.run, hunks,
        symbols: [...credited.values()].sort((a, b) => a.startLine - b.startLine || a.qualifiedName.localeCompare(b.qualifiedName)),
      });
    }
  }
  const unmatched = [...path.observationIds].filter(id => !matched.has(id)).length;
  if (unmatched > 0) partial = true;
  return {
    edits, uncredited, unmatched, partial, gaps: [...gaps].sort(), failures,
    checkout: unverified === 0 && verified > 0 ? 'verified' : verified > 0 ? 'mixed' : 'unverified',
  };
}

export type RunExpansion =
  | { state: 'ready'; summary: RunSummary }
  | { state: 'off' | 'not-found' | 'source-changed' | 'unverified' | ReadFailure };

/** Reads the saved summary of the run that recorded an edit. This read never starts a model. */
export async function expandRun(
  client: FeatureClient, scope: ResidentScope, source: ResidentSource, runId: string, signal: AbortSignal,
): Promise<RunExpansion> {
  const readScope = operationScope(scope);
  if (!client.availability(identity, readProjectSummary, readScope).available) return { state: 'not-authorized' };
  const input = { threadId: source.threadId, runId, source: 1, maxChars: runExcerptChars } as typeof readProjectSummary.input.Type;
  const reply = await client.invoke(identity, readProjectSummary, input, { scope: readScope, signal, deadlineMs: residentDeadlineMs }).catch(() => undefined);
  if (signal.aborted) return { state: 'cancelled' };
  if (!reply?.ok) return { state: reply ? failure(reply) : 'unavailable' };
  if (reply.value.state !== 'ready') return { state: reply.value.state };
  return reply.value.threadId === source.threadId ? { state: 'ready', summary: reply.value } : { state: 'unverified' };
}
