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
  /** Keeps the threads between reads, so that each read asks only for what differs. */
  held?: HeldRoster;
  onRetry?: (retry: Retry) => void;
  wait?: typeof waitForRetry;
  maxAttempts?: number;
  maxPages?: number;
  maxTransientRetries?: number;
  retryDelayMs?: number;
}

/** The threads that the server knows this reader holds. Only a whole pass at one revision is a roster to show. */
export type HeldRoster = { name: string; readonly threads: Map<string, ThreadSummary>; since: number };
export const heldRoster = (): HeldRoster => ({ name: '', threads: new Map(), since: performance.now() });
/** Read everything again this often, so that no mistake can last. */
const maxHeldMs = 10 * 60_000;
/** However often the roster changes while it is read, a read ends. */
const maxProgress = 64;

type Outcome =
  | { status: 'complete'; revision: number; threads: ThreadSummary[]; truncated: boolean; actorCount?: number; lastReplayGap?: Page['lastReplayGap']; attempts: number; pages: number }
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
  const { signal, readPage, knownRevision, held, wait = waitForRetry, retryDelayMs = 250,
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

  function forget() {
    if (held) Object.assign(held, { name: '', since: performance.now() }).threads.clear();
  }
  if (held && performance.now() - held.since > maxHeldMs) forget();
  /** The last attempt that brought new threads. What it brought is kept, so a conflict after it loses nothing. */
  let progress = 0;
  for (let attempts = 1; ; attempts++) {
    const threads: ThreadSummary[] = [];
    const visited = new Set<string>();
    let behind: Behind | undefined;
    let input: Input = attempts === 1 && knownRevision !== undefined ? { knownRevision } : {};
    for (let pages = 1; ; pages++) {
      const page = await fetchPage(held ? { ...input, held: held.name, pages: maxPages - pages + 1 }
        : pages === maxPages ? { ...input, countActors: true } : input);
      if (signal.aborted || page === 'cancelled') return cancelled;
      if (page === 'conflict') break;
      if (page === 'denied' || page === 'terminal') forget();
      if (typeof page === 'string')
        return { status: 'failed', kind: page, attempts, retryable: page === 'transient' };
      const { state, revision, next } = page;
      // An evicted reader gets a new first page, even when it asked for a continuation.
      // The old pass no longer contributes rows, cursor history or freshness.
      if (held && page.held?.restarted) {
        forget();
        visited.clear();
        behind = undefined;
        pages = 0;
        if (input.cursor) {
          if (next && attempts >= maxAttempts)
            return { status: 'failed', kind: 'conflict', attempts, retryable: true };
          attempts++;
        }
      }
      if (state === 'updating' || state === 'retrying') behind = behind === 'retrying' ? behind : state;
      if (state === 'unchanged') {
        if (revision !== input.knownRevision || next || page.threads.length) break;
        return { status: 'unchanged', revision };
      }
      if (input.cursor && !page.held?.restarted && input.cursor.revision !== revision) break;
      if (next && (next.revision !== revision || visited.has(next.afterKey))) break;
      if (held && page.held) {
        const { name, removed, count, restarted } = page.held;
        for (const id of removed) held.threads.delete(id);
        for (const thread of page.threads) held.threads.set(thread.threadId, thread);
        held.name = name;
        pages += page.held.pages - (restarted ? 0 : 1);
        if (held.threads.size !== count) {
          forget();
          break;
        }
        if (page.threads.length) progress = Math.min(attempts, maxProgress);
      } else threads.push(...page.threads);
      const truncated = next !== null;
      if (!truncated || pages >= maxPages) {
        if (page.held && held) threads.push(...[...held.threads.values()].sort((a, b) => a.threadId < b.threadId ? -1 : 1));
        if (behind && threads.length === 0) return { status: 'busy', state: behind };
        if (behind) return { status: 'saved', state: behind, threads, truncated,
          ...(page.lastReplayGap && { lastReplayGap: page.lastReplayGap }) };
        return { status: 'complete', revision, threads, truncated, attempts, pages,
          ...(page.lastReplayGap && { lastReplayGap: page.lastReplayGap }),
          ...(next && page.actorCount !== undefined && { actorCount: page.actorCount }) };
      }
      visited.add(next.afterKey);
      input = { cursor: next };
    }
    if (attempts - progress >= maxAttempts) return { status: 'failed', kind: 'conflict', attempts, retryable: true };
    if (!await retry('conflict', attempts - progress)) return cancelled;
  }
}
