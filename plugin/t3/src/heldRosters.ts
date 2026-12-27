import { createHash, randomUUID } from 'node:crypto';
import type { ThreadSummary } from './schema.ts';

/** Digests of the threads that a reader holds, by ID. */
type Digests = ReadonlyMap<string, string>;
const maxAnswers = 32;
const nothing: Digests = new Map();
/** What each recent answer left its reader with. A reader whose answer is no longer here reads everything again. */
const answers = new Map<string, { readonly project: string; readonly digests: Digests }>();

/** What a reader of this project holds after the answer it names. An empty name means that it holds nothing. */
export function heldAfter(project: string, name: string): Digests | undefined {
  if (name === '') return nothing;
  const answer = answers.get(name);
  if (answer?.project !== project) return;
  // A panel that sees no change keeps its answer for as long as it asks.
  answers.delete(name);
  answers.set(name, answer);
  return answer.digests;
}

export function rememberAnswer(project: string, digests: Digests) {
  const name = randomUUID();
  answers.set(name, { project, digests });
  for (const oldest of answers.keys()) {
    if (answers.size <= maxAnswers) break;
    answers.delete(oldest);
  }
  return name;
}

/** The threads of these pages that differ from what the reader holds, and the ones it holds that left. */
export function rosterDifference(held: Digests) {
  const digests = new Map(held);
  const threads: ThreadSummary[] = [];
  const removed: string[] = [];
  let bytes = 0;
  return {
    digests, threads, removed,
    bytes: () => bytes,
    /** Compare the page of threads after `after`, up to `end`. False, and nothing is added, when it exceeds `room`. */
    add(page: readonly ThreadSummary[], after: string, end: string | undefined, room: number) {
      const changed = page.flatMap(thread => {
        const json = JSON.stringify(thread);
        const digest = createHash('sha256').update(json).digest('base64');
        return digests.get(thread.threadId) === digest ? [] : [{ thread, digest, size: Buffer.byteLength(json) }];
      });
      const shown = new Set(page.map(thread => thread.threadId));
      const gone = [...digests.keys()].filter(id => id > after && (end === undefined || id <= end) && !shown.has(id));
      const size = changed.reduce((sum, row) => sum + row.size, 0) + gone.reduce((sum, id) => sum + id.length + 3, 0);
      if (size > room) return false;
      bytes += size;
      for (const { thread, digest } of changed) {
        threads.push(thread);
        digests.set(thread.threadId, digest);
      }
      for (const id of gone) digests.delete(id);
      removed.push(...gone);
      return true;
    },
  };
}
