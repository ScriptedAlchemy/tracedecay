import type { FeatureResult } from '@t3tools/plugin-api/feature-client';
import type { readSquad, ThreadSummary } from './schema.ts';

type Input = typeof readSquad.input.Type;
type Page = typeof readSquad.output.Type;
type Result = FeatureResult<Page, typeof readSquad.error.Type>;
type Failure = 'conflict' | 'transient' | 'denied' | 'terminal';
type Behind = 'updating' | 'retrying';
type Retry = { kind: 'conflict' | 'transient'; delayMs: number };

interface Options {
  readPage: (input: Input, signal: AbortSignal) => Promise<Result>;
  signal: AbortSignal;
  knownRevision?: number;
  onRetry?: (retry: Retry) => void;
  wait?: typeof waitForRetry;
  firstPageOnConflict?: boolean;
  maxAttempts?: number;
  maxPages?: number;
  maxTransientRetries?: number;
  retryDelayMs?: number;
}

type Outcome =
  | { status: 'complete'; revision: number; threads: ThreadSummary[]; truncated: boolean; retryFull?: true; actorCount?: number; lastReplayGap?: Page['lastReplayGap']; attempts: number; pages: number }
  /** Threads saved before the server caught up. Newer threads and activity can be missing. */
  | { status: 'saved'; state: Behind; threads: ThreadSummary[]; truncated: boolean; lastReplayGap?: Page['lastReplayGap'] }
  | { status: 'unchanged'; revision: number }
  | { status: 'busy'; state: Behind }
  | { status: 'cancelled' }
  | { status: 'failed'; kind: Failure; attempts: number; retryable: boolean };

function waitForRetry(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve(true);
    }, ms);
    function cancel() {
      clearTimeout(timer);
      resolve(false);
    }
    signal.addEventListener('abort', cancel, { once: true });
  });
}

function classify(result: Extract<Result, { ok: false }>): Failure | 'cancelled' {
  switch (result.code) {
    case 'cancelled': return 'cancelled';
    case 'invalid-scope':
    case 'forbidden': return 'denied';
    case 'invalid-input':
    case 'incompatible': return 'terminal';
    case 'plugin-error':
      switch (result.pluginError?.reason) {
        case 'conflict': return 'conflict';
        case 'unavailable':
        case 'storage':
        case 'stale': return 'transient';
        default: return 'terminal';
      }
    default: return result.retryable ? 'transient' : 'terminal';
  }
}

export async function readPages(options: Options): Promise<Outcome> {
  const { signal, readPage, knownRevision, wait = waitForRetry, retryDelayMs = 250,
    maxAttempts = 4, maxPages = 32, maxTransientRetries = 2 } = options;
  const cancelled = { status: 'cancelled' } as const;
  const retry = (kind: Retry['kind'], multiplier: number) => {
    const delayMs = retryDelayMs * multiplier;
    options.onRetry?.({ kind, delayMs });
    return wait(delayMs, signal);
  };

  async function fetchPage(input: Input): Promise<Page | Failure | 'cancelled'> {
    for (let retries = 0; ; retries++) {
      if (signal.aborted) return 'cancelled';
      let failure: Failure | 'cancelled';
      try {
        const result = await readPage(input, signal);
        if (signal.aborted) return 'cancelled';
        if (result.ok) return result.value;
        failure = classify(result);
      } catch {
        if (signal.aborted) return 'cancelled';
        failure = 'transient';
      }
      if (failure !== 'transient' || retries >= maxTransientRetries) return failure;
      if (!await retry('transient', 2 ** retries)) return 'cancelled';
    }
  }

  let continuationConflicts = 0;
  for (let attempts = 1; ; attempts++) {
    const threads: ThreadSummary[] = [];
    const visited = new Set<string>();
    let behind: Behind | undefined;
    let input: Input = attempts === 1 && knownRevision !== undefined ? { knownRevision } : {};
    for (let pages = 1; ; pages++) {
      const page = await fetchPage(pages === maxPages ? { ...input, countActors: true } : input);
      if (signal.aborted || page === 'cancelled') return cancelled;
      if (page === 'conflict') {
        if (input.cursor) continuationConflicts++;
        break;
      }
      if (typeof page === 'string')
        return { status: 'failed', kind: page, attempts, retryable: page === 'transient' };
      const { state, revision, next } = page;
      if (state === 'updating' || state === 'retrying') behind = behind === 'retrying' ? behind : state;
      if (state === 'unchanged') {
        if (revision !== input.knownRevision || next || page.threads.length) break;
        return { status: 'unchanged', revision };
      }
      if (input.cursor && input.cursor.revision !== revision) break;
      if (next && (next.revision !== revision || visited.has(next.afterKey))) break;
      threads.push(...page.threads);
      const truncated = next !== null;
      // If every continuation lost its revision, spend the last attempt on a fresh, bounded view.
      // Never keep rows from the conflicted reads or cache this revision as the full roster.
      const retryFull = options.firstPageOnConflict && attempts === maxAttempts && attempts > 1 &&
        continuationConflicts === attempts - 1 && pages === 1 && maxPages > 1 && truncated &&
        state === 'ready' && threads.length > 0;
      if (!truncated || pages >= maxPages || retryFull) {
        if (behind && threads.length === 0) return { status: 'busy', state: behind };
        if (behind) return { status: 'saved', state: behind, threads, truncated,
          ...(page.lastReplayGap && { lastReplayGap: page.lastReplayGap }) };
        return { status: 'complete', revision, threads, truncated, attempts, pages, ...(retryFull && { retryFull }),
          ...(page.lastReplayGap && { lastReplayGap: page.lastReplayGap }),
          ...(next && page.actorCount !== undefined && { actorCount: page.actorCount }) };
      }
      visited.add(next.afterKey);
      input = { cursor: next };
    }
    if (attempts >= maxAttempts) return { status: 'failed', kind: 'conflict', attempts, retryable: true };
    if (!await retry('conflict', attempts)) return cancelled;
  }
}
