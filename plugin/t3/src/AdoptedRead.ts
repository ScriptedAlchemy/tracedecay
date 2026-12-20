import type { FeatureResult } from '@t3tools/plugin-api/feature-client';
import type {
  AdoptedFact, AdoptedSummary, readAdoptedDecisions, readAdoptedSummaries,
} from './adoption/readDefinition.ts';

type DecisionPage = typeof readAdoptedDecisions.output.Type;
type SummaryPage = typeof readAdoptedSummaries.output.Type;
type Failure = Extract<FeatureResult<unknown, unknown>, { ok: false }>;
type Adoption = Extract<DecisionPage, { state: 'ready' }>['adoption'];
type Retracted = Extract<DecisionPage, { state: 'retracted' }>;

export interface AdoptedReaders {
  decisions: (input: typeof readAdoptedDecisions.input.Type, signal: AbortSignal) =>
    Promise<FeatureResult<DecisionPage, unknown>>;
  summaries: (input: typeof readAdoptedSummaries.input.Type, signal: AbortSignal) =>
    Promise<FeatureResult<SummaryPage, unknown>>;
}

/** Closed states hide every adopted record; only `ready` shows any. */
export type AdoptedView =
  | { readonly state: 'ready'; readonly adoption: Adoption; readonly facts: readonly AdoptedFact[];
    readonly summaries: readonly AdoptedSummary[]; readonly truncated: boolean }
  | { readonly state: 'unavailable' }
  | Retracted
  | { readonly state: 'changed' }
  | { readonly state: 'failed'; readonly retryable: boolean }
  | { readonly state: 'cancelled' };

type Closed = Exclude<AdoptedView, { state: 'ready' | 'changed' }>;
type Collected<T> = { state: 'ready'; adoption: Adoption; items: T[]; truncated: boolean } | { state: 'stale' } | Closed;
type Paging = { offset?: number; digest?: string };
type Page = DecisionPage | SummaryPage;

const sameAdoption = (a: Adoption, b: Adoption) =>
  a.digest === b.digest && a.handoffDigest === b.handoffDigest && a.revision === b.revision &&
  a.collectionRevision === b.collectionRevision &&
  a.source.environmentId === b.source.environmentId && a.source.projectId === b.source.projectId;

function failure(result: Failure, signal: AbortSignal): Closed {
  if (signal.aborted || result.code === 'cancelled') return { state: 'cancelled' };
  // The host refuses reads outside the caller's scope or grant; they read like a missing handoff.
  if (result.code === 'forbidden' || result.code === 'invalid-scope') return { state: 'unavailable' };
  const reason = (result.pluginError as { reason?: unknown } | undefined)?.reason;
  return { state: 'failed', retryable: result.retryable && reason !== 'invalid-record' };
}

// Every continuation names the first page's digest. A page from any other
// snapshot, or one that does not advance exactly by its own length, is rejected.
async function collect<P extends Page, T extends { readonly id: string }>(
  read: (input: Paging, signal: AbortSignal) => Promise<FeatureResult<P, unknown>>,
  pick: (page: P) => readonly T[] | undefined, signal: AbortSignal, maxPages: number,
): Promise<Collected<T>> {
  const items: T[] = [];
  const seen = new Set<string>();
  let adoption: Adoption | undefined;
  let offset = 0;
  for (let pages = 0; ; pages++) {
    if (signal.aborted) return { state: 'cancelled' };
    if (adoption && pages === maxPages) return { state: 'ready', adoption, items, truncated: true };
    const result = await read(adoption ? { offset, digest: adoption.digest } : {}, signal);
    if (signal.aborted) return { state: 'cancelled' };
    if (!result.ok) return failure(result, signal);
    const page = result.value;
    if (page.state === 'unavailable' || page.state === 'stale') return { state: page.state };
    if (page.state === 'retracted') return page;
    const rows = pick(page);
    if (page.state !== 'ready' || !page.adoption || !rows || page.next === undefined)
      return { state: 'failed', retryable: false };
    if (adoption && !sameAdoption(adoption, page.adoption)) return { state: 'stale' };
    adoption = page.adoption;
    for (const row of rows) {
      if (seen.has(row.id)) return { state: 'failed', retryable: false };
      seen.add(row.id);
      items.push(row);
    }
    if (page.next === null) return { state: 'ready', adoption, items, truncated: false };
    if (rows.length === 0 || page.next !== offset + rows.length) return { state: 'failed', retryable: false };
    offset = page.next;
  }
}

/**
 * Reads every adopted fact and this thread's summaries from one reviewed
 * snapshot. A snapshot that changes mid-read is re-read from the start a
 * bounded number of times; it never mixes pages from two snapshots.
 */
export async function readAdopted(readers: AdoptedReaders, signal: AbortSignal,
  { maxAttempts = 3, maxPages = 64 } = {}): Promise<AdoptedView> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const facts = await collect(readers.decisions,
      (page): readonly AdoptedFact[] | undefined => 'facts' in page ? page.facts : undefined, signal, maxPages);
    if (facts.state === 'stale') continue;
    if (facts.state !== 'ready') return facts;
    const summaries = await collect((input, s) => readers.summaries(input, s),
      (page): readonly AdoptedSummary[] | undefined => 'summaries' in page ? page.summaries : undefined, signal, maxPages);
    if (summaries.state === 'stale') continue;
    if (summaries.state !== 'ready') return summaries;
    if (!sameAdoption(facts.adoption, summaries.adoption)) continue;
    return { state: 'ready', adoption: facts.adoption, facts: facts.items, summaries: summaries.items,
      truncated: facts.truncated || summaries.truncated };
  }
  return { state: 'changed' };
}

export type Verification =
  | Extract<SummaryPage, { state: 'verified' | 'refused' }>
  | { readonly state: 'failed'; readonly retryable: boolean }
  | { readonly state: 'cancelled' }
  // These close the whole view: the snapshot is gone or no longer the one shown.
  | { readonly state: 'unavailable' } | Retracted | { readonly state: 'stale' };

/** Verifies one listed summary against this thread's canonical evidence. */
export async function verifyAdoptedSummary(read: AdoptedReaders['summaries'], summaryId: string,
  adoption: Adoption, signal: AbortSignal): Promise<Verification> {
  if (signal.aborted) return { state: 'cancelled' };
  const result = await read({ summaryId }, signal);
  if (signal.aborted) return { state: 'cancelled' };
  // An expired release or generation can no longer authorize the listed snapshot.
  if (!result.ok && (result.code === 'incompatible' || result.code === 'unavailable')) return { state: 'unavailable' };
  if (!result.ok) return failure(result, signal);
  const value = result.value;
  if (value.state === 'verified')
    return value.summaryId === summaryId && value.digest === adoption.digest && value.revision === adoption.revision
      ? value : { state: 'stale' };
  if (value.state === 'ready') return { state: 'failed', retryable: false };
  return value;
}

export function viewNotice(view: AdoptedView | undefined): string {
  if (!view) return 'Reading adopted history…';
  switch (view.state) {
    case 'unavailable':
      return 'No reviewed adoption is available here. Adopted decisions appear only after a reviewed snapshot is handed off to this project.';
    case 'retracted':
      return `The adopted snapshot was retracted at revision ${view.revision}. Its decisions and summaries are no longer shown.`;
    case 'changed':
      return 'The adopted snapshot kept changing while it was read. Refresh to read the latest revision.';
    case 'failed':
      return view.retryable
        ? 'Adopted history is temporarily unavailable. Refresh to try again.'
        : 'The adopted record could not be read, so nothing from it is shown.';
    case 'cancelled':
      return '';
    case 'ready':
      return view.facts.length === 0 && view.summaries.length === 0
        ? 'The reviewed snapshot has no decisions or summaries for this thread.'
        : view.truncated ? 'Only the first pages of adopted history are shown.' : '';
  }
}

export function verificationNotice(check: Verification | 'checking' | undefined): string {
  if (check === undefined) return '';
  if (check === 'checking') return 'Checking cited sources…';
  switch (check.state) {
    case 'verified':
      return `Verified against this thread’s evidence (${check.sources.length} ${check.sources.length === 1 ? 'source' : 'sources'}).`;
    case 'refused':
      return check.reason === 'not-found'
        ? 'This summary is not part of this thread’s adoption.'
        : 'A cited source changed or was redacted, so this summary cannot be verified. The record stays listed.';
    case 'failed':
      return check.retryable ? 'Verification is temporarily unavailable. Try again.' : 'Verification could not be read.';
    default:
      return '';
  }
}

/** Fork positions are `timestamp \u0001 kind:id \u0001 offset \u0001 part`; plain IDs show as-is. */
export function positionLabel(position: string): string {
  const [timestamp, reference] = position.split('\x01');
  return reference === undefined ? position : `${timestamp} · ${reference}`;
}
