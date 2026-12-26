import { randomUUID } from 'node:crypto';
import type { ThreadSummary } from './schema.ts';

const pageRows = 32;
const maxPageBytes = 56_000;
export const maxMembershipReads = 64;
/** Removed threads to remember. A reader from before the oldest of them reads the whole roster again. */
const maxGone = 256;
/** An ID in a JSON list costs its quotes and a comma. */
const idBytes = 3;

/** What decides how many rows fit on a page, and which rows show one another. */
export type RowShape = { readonly bytes: number; readonly references: ReadonlySet<string> };
type Row = RowShape & {
  /** The revision that last wrote this row, and the one that added it. */
  readonly changed: number; readonly appeared: number;
  /** The latest revision at which a reader was told that T3 no longer lists this thread. */
  withheld: number;
};
type Change = { readonly type: 'put'; readonly key: string; readonly value: unknown }
  | { readonly type: 'delete'; readonly key: string } | { readonly type: 'clear' };
/** Whether T3 still lists a saved thread. Absent while the worker is current, because its rows are the answer. */
type Confirmed = ((id: string) => boolean) | undefined;

/** The threads whose membership decides what this row can show. */
export function referencesOf(thread: Pick<ThreadSummary, 'threadId' | 'actors' | 'operations' | 'deliveries'>): Set<string> {
  const references = new Set<string>();
  // Check live operations before historical actors if one row exceeds the read budget.
  for (const row of [...thread.operations, ...thread.actors])
    if (row.childThreadId !== undefined) references.add(row.childThreadId);
  for (const { senderThreadId, recipientThreadId } of thread.deliveries ?? [])
    if (recipientThreadId === thread.threadId && senderThreadId !== thread.threadId) references.add(senderThreadId);
  return references;
}

/** Fills one page. A row whose references exceed the budget gets a page of its own. */
export function pagePacker(bytes = 0) {
  let references = new Set<string>();
  let rows = 0;
  return {
    references: () => references,
    add(row: RowShape) {
      bytes += row.bytes;
      const candidates = new Set([...references, ...row.references]);
      if (bytes > maxPageBytes || (rows > 0 && candidates.size > maxMembershipReads)) return false;
      references = candidates;
      rows++;
      return true;
    },
  };
}

/**
 * When each saved row last changed, so that a reader gets only what is new to it. One worker keeps this in memory
 * for its own project. It holds no thread content, and the roster and `maxGone` bound its size.
 */
export function rosterLedger(prefix: string, byteLength: (value: unknown) => number) {
  let rows: Map<string, Row> | undefined;
  let order: string[] | undefined;
  /** Removed threads and the revision that removed them, oldest first. */
  const gone = new Map<string, number>();
  let revision = -1;
  /** The earliest revision that this ledger can compare with. */
  let start = 0;
  let log = '';

  const shape = (value: unknown): RowShape =>
    ({ bytes: byteLength(value), references: referencesOf(value as ThreadSummary) });
  function begin(at: number) {
    rows = new Map();
    order = undefined;
    gone.clear();
    start = revision = at;
    // Another worker cannot know which threads this one withheld, so its readers start over.
    log = randomUUID();
    return rows;
  }
  function forget(at: number) {
    rows = undefined;
    revision = at;
  }
  const sorted = () => order ??= [...rows?.keys() ?? []].sort();
  const omitted = (id: string, confirmed: Confirmed) => confirmed !== undefined && !confirmed(id);

  return {
    log: () => log,
    threads: sorted,
    loaded: () => rows !== undefined,
    changedAt: (id: string) => rows?.get(id)?.changed ?? -1,
    isAt: (at: number) => rows !== undefined && revision === at,
    /** False when a commit has overtaken these records. */
    load(at: number, records: Iterable<{ readonly key: string; readonly value: unknown }>) {
      if (revision > at) return false;
      const next = begin(at);
      for (const { key, value } of records)
        next.set(key.slice(prefix.length), { ...shape(value), changed: at, appeared: at, withheld: -1 });
      return true;
    },
    /** The worker starts from this revision. Any other one means that a commit went unrecorded. */
    expect(at: number) {
      if (revision !== at) forget(at);
    },
    record(from: number, to: number, changes: readonly Change[]) {
      if (!rows || revision !== from) return forget(to);
      revision = to;
      for (const change of changes) {
        if (change.type === 'clear') {
          rows = begin(to);
          continue;
        }
        if (!change.key.startsWith(prefix)) continue;
        const id = change.key.slice(prefix.length);
        const previous = rows.get(id);
        if (!previous || change.type === 'delete') order = undefined;
        if (change.type === 'put') {
          rows.set(id, { ...shape(change.value), changed: to, appeared: previous?.appeared ?? to, withheld: previous?.withheld ?? -1 });
          gone.delete(id);
        } else if (rows.delete(id)) gone.set(id, to);
      }
      for (const [id, at] of gone) {
        if (gone.size <= maxGone) break;
        gone.delete(id);
        start = at;
      }
    },
    /** Readers at this revision did not see these threads. */
    withhold(ids: Iterable<string>, at: number) {
      for (const id of ids) {
        const row = rows?.get(id);
        if (row) row.withheld = Math.max(row.withheld, at);
      }
    },
    /** The last thread within this many pages, or nothing when they hold the whole roster. */
    lastShown(pages: number, confirmed?: Confirmed) {
      const ids = sorted();
      let at = 0;
      for (let page = 0; page < pages && at < ids.length; page++) {
        const packer = pagePacker();
        const end = at + pageRows;
        for (; at < ids.length && at < end; at++)
          if (!omitted(ids[at]!, confirmed) && !packer.add(rows!.get(ids[at]!)!)) break;
      }
      return at < ids.length ? ids[at - 1] : undefined;
    },
    /** What a reader of revision `since` lacks, up to `last`. Nothing when this ledger cannot tell. */
    changes({ since, held, last, after = '', confirmed }: {
      since: number; held?: string | undefined; last?: string | undefined; after?: string | undefined; confirmed?: Confirmed;
    }) {
      if (!rows || since < start || since > revision) return;
      // Whether a thread is listed decides what the rows that name it can show.
      const membership = new Set<string>();
      const removed: string[] = [];
      const known = (id: string) => held === undefined || id <= held;
      for (const [id, at] of gone) if (at > since) {
        membership.add(id);
        if (known(id)) removed.push(id);
      }
      for (const [id, { appeared, withheld }] of rows) {
        const missing = omitted(id, confirmed);
        if (missing || appeared > since || withheld >= since) membership.add(id);
        if (missing && known(id)) removed.push(id);
      }
      const changed = sorted().filter(id => {
        if (id <= after || (last !== undefined && id > last) || omitted(id, confirmed)) return false;
        const row = rows!.get(id)!;
        return row.changed > since || !known(id) || membership.has(id) || [...row.references].some(reference => membership.has(reference));
      });
      const bytes = removed.reduce((sum, id) => sum + id.length + idBytes, 0);
      // A whole read is cheaper than this many removals, and it always fits.
      return bytes > maxPageBytes / 2 ? undefined : { changed, removed, bytes };
    },
  };
}
