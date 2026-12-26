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
  /** The current roster that the caller shows. */
  knownRevision?: number;
  /** Names the project. Later reads with the same name continue from what this one learned. */
  scope?: string;
  onRetry?: (retry: Retry) => void;
  wait?: typeof waitForRetry;
  maxAttempts?: number;
  /** Read only the threads that fit on this many pages. */
  pages?: number;
  maxTransientRetries?: number;
  retryDelayMs?: number;
}

type Outcome =
  | { status: 'complete'; revision: number; threads: ThreadSummary[]; truncated: boolean; actorCount?: number; lastReplayGap?: Page['lastReplayGap']; attempts: number; pages: number }
  /** Threads saved before the server caught up. Newer threads and activity can be missing. */
  | { status: 'saved'; state: Behind; threads: ThreadSummary[]; truncated: boolean; lastReplayGap?: Page['lastReplayGap'] }
  | { status: 'unchanged'; revision: number }
  | { status: 'busy'; state: Behind }
  | { status: 'cancelled' }
  | { status: 'failed'; kind: Failure; attempts: number; retryable: boolean };

/** The threads read so far. Only a pass that began and ended at one revision is a roster to show. */
type Held = {
  readonly log: string | undefined;
  readonly threads: Map<string, ThreadSummary>;
  /** Set once a whole pass was read. Every thread up to `last` is at least this new. */
  since?: Input['since'];
  /** The pass in progress. */
  pass?: { readonly revision: number; readonly behind?: Behind | undefined; readonly cursor: NonNullable<Input['cursor']> };
};
const maxHeld = 8;
/** A page past this many means that the server never ends the roster. */
const maxTrips = 200;
// A panel that opens again asks for what changed. Nothing here is shown until the server has answered.
const rosters = new Map<string, Held>();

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
  const { signal, readPage, knownRevision, scope, pages: size, wait = waitForRetry, retryDelayMs = 250,
    maxAttempts = 4, maxTransientRetries = 2 } = options;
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

  const name = scope === undefined ? undefined : JSON.stringify([scope, size]);
  const kept = name === undefined ? undefined : rosters.get(name);
  const nothing = (log?: string): Held => ({ log, threads: new Map() });
  // Two panels can read one project at once, so each works on its own copy.
  let held = kept ? { ...kept, threads: new Map(kept.threads) } : nothing();
  const keep = () => {
    if (name === undefined || held.log === undefined) return;
    rosters.delete(name);
    rosters.set(name, held);
    for (const oldest of rosters.keys()) {
      if (rosters.size <= maxHeld) break;
      rosters.delete(oldest);
    }
  };
  const forget = () => {
    for (const key of rosters.keys()) if (JSON.parse(key)[0] === scope) rosters.delete(key);
  };

  let failures = 0, attempts = 1, checked = false, continues = false, visited = new Set<string>();
  for (let pages = 1; ; pages++) {
    const { log, since, pass } = held;
    const input: Input = {
      ...(pass ? { cursor: pass.cursor } : pages === 1 && knownRevision !== undefined && { knownRevision }),
      ...(log !== undefined && { log }), ...(since && { since }), ...(continues && { continues }), ...(size !== undefined && { pages: size }),
    };
    const page = await fetchPage(input);
    if (page === 'denied' || page === 'terminal') forget();
    else if (page !== 'conflict') keep();
    if (signal.aborted || page === 'cancelled') return cancelled;
    if (typeof page === 'string' && page !== 'conflict')
      return { status: 'failed', kind: page, attempts, retryable: page === 'transient' };
    let usable = page !== 'conflict' && pages <= maxTrips;
    if (page !== 'conflict' && usable) {
      const { state, revision, next } = page;
      const waiting = state === 'updating' || state === 'retrying' ? state : undefined;
      if (page.unconfirmed) {
        continues = true;
        continue;
      }
      continues = next !== null;
      if (state === 'unchanged') {
        if (revision === input.knownRevision && !next && !page.threads.length) return { status: 'unchanged', revision };
        usable = false;
      } else if (waiting && page.log === undefined && !page.threads.length && !next) {
        // The worker has no rows to serve yet. What is held stays good until its log says otherwise.
        return { status: 'busy', state: waiting };
      } else {
        const first = !held.pass || page.restarted;
        if (page.restarted || (first && page.log !== log)) held = nothing(page.log);
        if (first) visited = new Set();
        // Only a log says what changed between two pages.
        usable = page.log === held.log && (page.log !== undefined || first || pass?.revision === revision) &&
          (!next || (next.revision === revision && !visited.has(next.afterKey)));
        if (usable) {
          failures = page.log === undefined ? failures : 0;
          for (const id of page.removed ?? []) held.threads.delete(id);
          for (const thread of page.threads) held.threads.set(thread.threadId, thread);
          const began = first ? revision : pass?.revision ?? revision;
          const before = first ? undefined : pass?.behind;
          const behind = before === 'retrying' ? before : waiting ?? before;
          if (next) {
            visited.add(next.afterKey);
            held.pass = { revision: began, behind, cursor: next };
            continue;
          }
          const { last } = page;
          if (last !== undefined) for (const id of held.threads.keys()) if (id > last) held.threads.delete(id);
          delete held.pass;
          held.since = { revision: began, ...(last !== undefined && { last }) };
          keep();
          // Commits moved the roster while it was read. Ask for what they changed.
          if (began !== revision) continue;
          // Until the worker catches up, threads can leave the project without a commit. Check the earlier pages again.
          if (behind && !first && page.log !== undefined && !checked) {
            checked = true;
            continue;
          }
          const threads = [...held.threads.values()];
          if (held.log !== undefined) threads.sort((a, b) => a.threadId < b.threadId ? -1 : 1);
          const truncated = last !== undefined;
          const gap = page.lastReplayGap && { lastReplayGap: page.lastReplayGap };
          if (behind && threads.length === 0) return { status: 'busy', state: behind };
          if (behind) return { status: 'saved', state: behind, threads, truncated, ...gap };
          return { status: 'complete', revision, threads, truncated, attempts, pages, ...gap,
            ...(truncated && page.actorCount !== undefined && { actorCount: page.actorCount }) };
        }
      }
    }
    // A conflict keeps what a log can still continue. Anything else starts over.
    if (page !== 'conflict' || held.log === undefined) {
      continues = false;
      forget();
      held = nothing();
    }
    if (++failures >= maxAttempts || pages > maxTrips) return { status: 'failed', kind: 'conflict', attempts, retryable: true };
    attempts++;
    if (!await retry('conflict', failures)) return cancelled;
  }
}
