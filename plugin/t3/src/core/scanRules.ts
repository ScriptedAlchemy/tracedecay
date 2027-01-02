// The decisions of one project's worker: where a restart goes on, what a save may claim and whom it may answer.
// The models in test/model run these functions, so this file must import nothing at runtime.

/** How far a scan got. Threads up to `after`, in T3's order, owe only the changes since `cursor`. */
export type Scan = {
  readonly cursor: string; readonly watermark: number; readonly rowFormat: number;
  /** Null when that is true of every thread. */
  readonly after: string | null;
};

/** What a saved checkpoint lets a restart do: follow from `cursor`, or else finish `unfinished`, or else start over. */
export function savedStart(
  saved: { readonly cursor: string | null; readonly rowFormat?: number; readonly scan?: Scan } | undefined,
  rowFormat: number,
): { cursor: string | null; unfinished?: Scan } {
  // Rows in an older format need a rebuild.
  if (saved && saved.cursor !== null) return { cursor: saved.rowFormat === rowFormat ? saved.cursor : null };
  const scan = saved?.scan?.rowFormat === rowFormat ? saved.scan : undefined;
  if (!scan) return { cursor: null };
  return scan.after === null ? { cursor: scan.cursor } : { cursor: null, unfinished: scan };
}

/**
 * The window that goes on after the last saved thread, at the first boundary of the scan. `owed` is what T3 answers for
 * the changes since that boundary, or nothing when it refuses the cursor. T3 can have deleted those events, and then
 * only a new scan finds every change.
 */
export function resumedWindow(scan: Scan, owed: { readonly completeness: string } | undefined) {
  if (!owed || owed.completeness === 'resync-required') return;
  return {
    page: { cursor: scan.cursor, watermark: scan.watermark, completeness: 'resync-required' as const },
    after: scan.after ?? '',
  };
}

/**
 * The position that a partial save may claim, and how many threads of `present` are done from its start. A rebuild claims
 * none until every departed thread is done, because a later attempt does not look for them again.
 */
export function partialPosition(pass: {
  readonly rebuild: boolean;
  /** Where this pass began to replay, or the window that it reads. */
  readonly cursor: string | null; readonly window: { readonly cursor: string; readonly watermark: number };
  readonly watermark: number | undefined; readonly rowFormat: number;
  readonly present: readonly string[]; readonly departed: readonly string[];
  readonly done: { has(threadId: string): boolean };
  /** The count from the last call, and the last thread that an earlier attempt saved. */
  readonly ordered: number; readonly after: string | undefined;
}): { ordered: number; scan?: Scan } {
  const { rowFormat, present, done } = pass;
  let { ordered } = pass;
  if (!pass.rebuild) return pass.cursor === null ? { ordered } : { ordered,
    scan: { cursor: pass.cursor, watermark: pass.watermark ?? pass.window.watermark, rowFormat, after: null } };
  if (!pass.departed.every(id => done.has(id))) return { ordered };
  while (ordered < present.length && done.has(present[ordered]!)) ordered++;
  const after = ordered > 0 ? present[ordered - 1]! : pass.after ?? '';
  return { ordered, scan: { cursor: pass.window.cursor, watermark: pass.window.watermark, rowFormat, after } };
}

/** What a saved row tells about the read that wrote it. */
export type SavedRow = {
  /** The last event in the thread's revision, and the last event that the read could see. */
  readonly sequence: number; readonly through: number;
  /** The thread that delegated this one. The row holds facts from the parent's record. */
  readonly parent: string | null;
  /** False when something in the row waits for another read. */
  readonly whole: boolean;
};

/** A safety net for changes that no event and no check shows. All rows are read again this often. */
export const rebuildEveryMs = 7 * 24 * 60 * 60 * 1000;

/**
 * The event up to which every saved row is current, or nothing when a rebuild must read every thread. A finished pass
 * read all changes up to its watermark, and rows saved since then are newer.
 */
export function rowsHoldThrough(saved: {
  readonly readable: boolean; readonly savedFormat: number | undefined; readonly rowFormat: number;
  readonly watermark: number | undefined; readonly rebuiltAt: number | undefined;
}, window: { readonly watermark: number }, now: number) {
  const { readable, savedFormat, rowFormat, watermark, rebuiltAt } = saved;
  if (!readable || savedFormat !== rowFormat || watermark === undefined || rebuiltAt === undefined) return;
  const age = now - rebuiltAt;
  // A lower watermark means another event history.
  return window.watermark >= watermark && age >= 0 && age < rebuildEveryMs ? watermark : undefined;
}

/** T3 raises a revision with every event of the thread or its project. Any other form of revision proves nothing. */
export const revisionSequence = (revision: string) => Number(/^core:\d+:(\d+)$/.exec(revision)?.[1] ?? Infinity);

/** A parent that changed after the child's read can have changed the delegation. */
export const parentHolds = (child: SavedRow, parent: SavedRow | undefined) =>
  parent !== undefined && parent.sequence <= child.through;

/** A saved read, or a finished pass, speaks for a thread unless it could not be read. `null` is the whole roster. */
export const threadCurrent = (threadId: string | null, unread: { has(threadId: string): boolean; readonly size: number }) =>
  threadId === null ? unread.size === 0 : !unread.has(threadId);

/** A thread that the window does not name is as current as the window. */
export const currentOutsideWindow = (
  threadId: string | null, members: { has(threadId: string): boolean },
  unread: { has(threadId: string): boolean; readonly size: number },
) => threadId !== null && !members.has(threadId) && threadCurrent(threadId, unread);

/** What was read at `readAt` answers a request only if the request was there before the read began. */
const answers = (
  want: { readonly threadId: string | null; readonly at: number }, readAt: number,
  current: (threadId: string | null) => boolean,
) => want.at <= readAt && current(want.threadId);

/** The requests that a read at `readAt` answers. */
export const answered = <Want extends { readonly threadId: string | null; readonly at: number }>(
  wants: Iterable<Want>, readAt: number, current: (threadId: string | null) => boolean,
) => [...wants].filter(want => answers(want, readAt, current));

/** Nobody has asked for a while, so the worker reads nothing. */
export const isUnattended = (until: number, now: number) => until <= now;

/**
 * What the roster claims once the worker stops waiting. Nobody reads the rows of a paused worker, so they can fall behind.
 * After a change there is something that it has not read.
 */
export const stateAfter = (woke: 'unattended' | 'asked' | 'changed' | 'due') =>
  woke === 'asked' || woke === 'due' ? 'ready' as const : 'updating' as const;

/** An older request that is still open waits for a thread that could not be read. Its retry answers that one. */
export const askedSince = (wants: Iterable<{ readonly at: number }>, windowAt: number) => {
  for (const want of wants) if (want.at > windowAt) return true;
  return false;
};

/** Why the worker looks again at once, if it does. Otherwise it waits for a change, a request or a retry that is due. */
export const lookAgain = (
  demand: { readonly until: number; readonly wants: Iterable<{ readonly at: number }> }, now: number, windowAt: number,
) => isUnattended(demand.until, now) ? 'unattended' as const
  : askedSince(demand.wants, windowAt) ? 'asked' as const : undefined;
