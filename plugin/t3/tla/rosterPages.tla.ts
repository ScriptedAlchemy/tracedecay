// Run production readPages against a bounded server. The first two pages can
// disagree, repeat a cursor or lose authorization. A conflict gets one fresh
// pass. Only thread IDs matter here. The scheduler models time and unmount.
import { readPages } from '../src/readPages.ts';
import type { readSquad, ThreadSummary } from '../src/schema.ts';

type First = 'ready' | 'updating' | 'retrying';
type Second = 'ready' | 'updating' | 'denied' | 'abort' | 'moved' | 'repeated';
type Retry = 'none' | 'cancel' | 'recover' | 'conflict';
let first: First = 'ready';
let second: Second = 'ready';
let retry: Retry = 'none';
let status = 'idle';
let fastPath = '';
let wanted = '';
let rows = '';
let calls = 0;
let waits = 0;
let knownOnRetry = false;

// Project and collection identity are constant across all pages.
type Cursor = NonNullable<typeof readSquad.input.Type.cursor>;
const cursor = (revision: number, afterKey: string): Cursor => ({
  revision, afterKey, pluginId: 'tracedecay', collectionId: 'roster',
  environmentId: 'environment' as Cursor['environmentId'], prefix: '',
});
const thread = (threadId: string) => ({ threadId }) as ThreadSummary;
export async function read(start: First, end: Second, again: Retry) {
  if (status !== 'idle') return;
  first = start;
  second = end;
  retry = again;
  const signal = { aborted: false };
  const result = await readPages({
    signal: signal as AbortSignal, knownRevision: 0, maxAttempts: again === 'none' ? 1 : 2,
    wait: async () => {
      waits++;
      return again !== 'cancel';
    },
    readPage: async input => {
      calls++;
      if (waits) {
        knownOnRetry = input.knownRevision !== undefined || !!input.cursor;
        return { ok: true, value: { revision: 3, state: 'ready', threads: [thread('c')],
          next: again === 'conflict' ? cursor(4, 'c') : null } };
      }
      if (!input.cursor) return { ok: true, value: { revision: 1, state: start, threads: [thread('a')],
        next: cursor(1, 'a') } };
      if (end === 'denied') return { ok: false, code: 'forbidden', retryable: false };
      if (end === 'abort') signal.aborted = true;
      return { ok: true, value: { revision: end === 'moved' ? 2 : 1,
        state: end === 'updating' ? 'updating' : 'ready', threads: [thread('b')],
        next: end === 'repeated' ? cursor(1, 'a') : null } };
    },
  });
  status = result.status === 'failed' ? result.kind : result.status;
  if ('threads' in result) rows = result.threads.map(row => row.threadId).join('');
}

const conflict = () => second === 'moved' || second === 'repeated';
export const wholePass = () => {
  if (status === 'idle' || status === 'fast' || conflict()) return true;
  if (second === 'denied' || second === 'abort')
    return rows === '' && status === (second === 'denied' ? 'denied' : 'cancelled');
  return rows === 'ab' && status === (first === 'ready' && second === 'ready' ? 'complete' : 'saved');
};
export const freshRetry = () => {
  if (status === 'idle' || !conflict()) return true;
  if (retry === 'recover') return rows === 'c' && status === 'complete' && !knownOnRetry;
  return rows === '' && status === (retry === 'cancel' ? 'cancelled' : 'conflict');
};
export const boundedRequests = () => status === 'idle' || status === 'fast' ||
  (waits === Number(conflict() && retry !== 'none') && calls === 2 + Number(conflict() && retry !== 'none' && retry !== 'cancel'));

// A server may not use the unchanged fast path to supply new data or to
// skip a first read. A saved roster always restarts without a revision.
export async function unchanged(known: boolean, matches: boolean, data: boolean, more: boolean) {
  if (status !== 'idle') return;
  const result = await readPages({
    signal: { aborted: false } as AbortSignal, maxAttempts: 1,
    ...(known && { knownRevision: 1 }),
    readPage: async () => ({ ok: true, value: {
      state: 'unchanged', revision: matches ? 1 : 2,
      threads: data ? [thread('a')] : [], next: more ? cursor(1, 'a') : null,
    } }),
  });
  fastPath = result.status === 'failed' ? result.kind : result.status;
  wanted = known && matches && !data && !more ? 'unchanged' : 'conflict';
  status = 'fast';
}
export const unchangedNeedsExactBase = () => fastPath === wanted;
