// Check with `node plugin/t3/tla/checkModels.mjs plugin/t3/test/model/scanResume.tla.ts`.
//
// The history scan of one project with two threads and two events, through a first scan, later replays, departures,
// pruned events and a new row format. The worker or T3 can stop anywhere. Where a restart goes on and what each save claims are the real
// functions of scanRules.ts; the actions stand for follow() in server.ts around them. Rows and progress commit together.
// Unread threads and retries inside one read are outside this model.
import { partialPosition, resumedWindow, rowsHoldThrough, savedStart, type Scan } from '../../src/core/scanRules.ts';

type Id = 'a' | 'b';
const ids: readonly Id[] = ['a', 'b'];
type Seq = 0 | 1 | 2;
type Set2 = { a: boolean; b: boolean };
/** A saved row: the thread as of this event, in this row format. */
type Row = { at: Seq; format: 1 | 2 };
type Pass = {
  rebuild: boolean; cursor: string | null; window: { cursor: string; watermark: number };
  present: Set2; departed: Set2; done: Set2;
  /** Read and not saved. `null` removes the row. */
  unsaved: { a: Row | null | 'none'; b: Row | null | 'none' };
  ordered: number; after: string | undefined; resumed: boolean;
  /** Rows that this attempt has nothing more to do for. */
  kept: Set2;
};

/** T3's side. A cursor is the last event it covers, and T3 refuses one older than the events it kept. */
let t3: { head: Seq; kept: Seq; changed: { a: Seq; b: Seq }; here: { a: boolean; b: boolean }; format: 1 | 2 } =
  { head: 0, kept: 0, changed: { a: 0, b: 0 }, here: { a: true, b: true }, format: 1 };
let disk: {
  checkpoint: { cursor: string | null; rowFormat?: number; scan?: Scan } | null;
  rows: { a: Row | null; b: Row | null };
  /** The last pass that finished. A partial save carries it on. */
  finished: { watermark: Seq; format: 1 | 2 } | null;
} = { checkpoint: null, rows: { a: null, b: null }, finished: null };
let worker: { phase: 'down' | 'follow' | 'pass'; cursor: string | null; pass: Pass | null } =
  { phase: 'down', cursor: null, pass: null };
/**
 * How many threads at the start of T3's order one attempt at the running scan has saved, and whether a resumed one read
 * any of them again.
 */
let history: { prefix: number; repeated: boolean; blind: boolean } = { prefix: 0, repeated: false, blind: false };

const event = (id: Id) => {
  // After an upgrade the threads stay as they are, to keep the state space small.
  if (t3.head === 2 || t3.format === 2) return false;
  t3.head = (t3.head + 1) as Seq;
  t3.changed[id] = t3.head;
  return true;
};
export const change = (id: Id) => {
  if (t3.here[id]) event(id);
};
export const depart = (id: Id) => {
  if (t3.here[id] && event(id)) t3.here[id] = false;
};
export const prune = () => {
  t3.kept = t3.head;
};
/** A release with a new row format restarts the worker. */
export const upgrade = () => {
  if (worker.phase !== 'down' || t3.format === 2) return;
  t3.format = 2;
};

const changedSince = (cursor: string) => ids.filter(id => t3.changed[id] > Number(cursor));
const setOf = (has: (id: Id) => boolean): Set2 => ({ a: has('a'), b: has('b') });
const listed = (set: Set2) => ids.filter(id => set[id]);
const nothingRead = () => ({ a: 'none' as const, b: 'none' as const });

/** A replay of the changes since `cursor`, or a new scan when there is none or T3 refuses it. */
const readWindow = (cursor: string | null) => {
  const window = { cursor: String(t3.head), watermark: t3.head };
  if (cursor !== null && Number(cursor) >= t3.kept) {
    const members = changedSince(cursor);
    if (members.length === 0) {
      worker = { phase: 'follow', cursor, pass: null };
      return;
    }
    worker = { phase: 'pass', cursor, pass: {
      rebuild: false, cursor, window, present: setOf(id => members.includes(id) && t3.here[id]),
      departed: setOf(id => members.includes(id) && !t3.here[id]), done: setOf(() => false), unsaved: nothingRead(),
      ordered: 0, after: undefined, resumed: false, kept: setOf(() => false),
    } };
    return;
  }
  history.prefix = 0;
  const present = setOf(id => t3.here[id]);
  const departed = setOf(id => !t3.here[id] && disk.rows[id] !== null);
  worker = { phase: 'pass', cursor: null, pass: {
    rebuild: true, cursor: null, window, present, departed, done: setOf(() => false), unsaved: nothingRead(), ordered: 0,
    after: undefined, resumed: false, kept: setOf(id => !present[id] && !departed[id]),
  } };
};

/** `refusal` is how T3 says that it no longer has the events behind a cursor. */
export const begin = (refusal: 'error' | 'resync') => {
  if (worker.phase !== 'down') return;
  const start = disk.checkpoint === null ? { cursor: null, unfinished: undefined }
    : savedStart(disk.checkpoint, t3.format);
  if (start.unfinished) {
    const owed = Number(start.unfinished.cursor) >= t3.kept ? { completeness: 'complete', cursor: String(t3.head) }
      : refusal === 'resync' ? { completeness: 'resync-required', cursor: String(t3.head) } : undefined;
    const resumed = resumedWindow(start.unfinished, owed);
    if (resumed) {
      const present = setOf(id => t3.here[id] && id > resumed.after);
      if (listed(present).some(id => ids.indexOf(id) < history.prefix)) history.repeated = true;
      if (Number(start.unfinished.cursor) < t3.kept) history.blind = true;
      worker = { phase: 'pass', cursor: null, pass: {
        rebuild: true, cursor: null, window: resumed.page, present, departed: setOf(() => false), done: setOf(() => false),
        unsaved: nothingRead(), ordered: 0, after: resumed.after, resumed: true, kept: setOf(id => !present[id]),
      } };
      return;
    }
  }
  readWindow(start.cursor);
};

/** Any owed thread can be next, because a reader can ask for it or it can be running. */
export const read = (id: Id) => {
  const pass = worker.pass;
  if (!pass || pass.done[id] || !(pass.present[id] || pass.departed[id])) return;
  pass.unsaved[id] = pass.present[id] && t3.here[id] ? { at: t3.changed[id], format: t3.format } : null;
  pass.done[id] = true;
};

/** A rebuild leaves a row as it is when T3 confirms that nothing changed its thread. A prune can hide which event was last. */
export const keep = (id: Id) => {
  const pass = worker.pass;
  if (!pass || !pass.rebuild || pass.done[id] || !pass.present[id] || !t3.here[id] || !disk.rows[id] || !disk.finished) return;
  const through = rowsHoldThrough({ readable: true, savedFormat: disk.finished.format, rowFormat: t3.format,
    watermark: disk.finished.watermark, rebuiltAt: 0 }, pass.window, 0);
  if (through === undefined || Math.max(t3.changed[id], t3.kept) > through) return;
  pass.done[id] = true;
  pass.kept[id] = true;
};

const commit = (checkpoint: NonNullable<typeof disk.checkpoint>) => {
  const pass = worker.pass!;
  for (const id of ids) {
    const row = pass.unsaved[id];
    if (row === 'none') continue;
    disk.rows[id] = row;
    pass.kept[id] = true;
  }
  pass.unsaved = nothingRead();
  // No position can be claimed while a departed thread still has its row.
  if (listed(pass.departed).every(id => pass.kept[id]))
    while (history.prefix < ids.length && pass.kept[ids[history.prefix]!]) history.prefix++;
  disk.checkpoint = checkpoint;
};

export const save = () => {
  const pass = worker.pass;
  if (!pass || listed(pass.done).length === 0) return;
  const claim = partialPosition({
    rebuild: pass.rebuild, cursor: pass.cursor, window: pass.window, watermark: undefined, rowFormat: t3.format,
    present: listed(pass.present), departed: listed(pass.departed), done: new Set(listed(pass.done)), ordered: pass.ordered, after: pass.after,
  });
  pass.ordered = claim.ordered;
  commit({ cursor: null, scan: claim.scan });
};

export const finish = () => {
  const pass = worker.pass;
  if (!pass || ids.some(id => !pass.done[id] && (pass.present[id] || pass.departed[id]))) return;
  commit({ cursor: pass.window.cursor, rowFormat: t3.format });
  const { window, resumed } = pass;
  disk.finished = { watermark: window.watermark as Seq, format: t3.format };
  worker = { phase: 'follow', cursor: window.cursor, pass: null };
  // A resumed scan still owes the changes since it first began.
  if (resumed) readWindow(window.cursor);
};

export const replay = () => {
  if (worker.phase === 'follow') readWindow(worker.cursor);
};

export const stop = () => {
  worker = { phase: 'down', cursor: null, pass: null };
};

/** A saved row is right, or the changes since `cursor` will say otherwise. */
const covered = (id: Id, cursor: string) => t3.changed[id] > Number(cursor) ||
  (t3.here[id] ? disk.rows[id]?.at === t3.changed[id] && disk.rows[id]?.format === t3.format : disk.rows[id] === null);

/** The rule that matters: a finished scan never hides an out-of-date, missing or departed thread. */
export const nothingIsSkipped = () => {
  const saved = disk.checkpoint;
  if (!saved || saved.cursor === null || saved.rowFormat !== t3.format || Number(saved.cursor) < t3.kept) return true;
  return ids.every(id => covered(id, saved.cursor!));
};
/** Threads up to the saved one, and every departed thread, owe only the changes since the saved boundary. */
export const savedProgressIsTrue = () => {
  const scan = disk.checkpoint?.cursor === null ? disk.checkpoint.scan : undefined;
  if (!scan || scan.rowFormat !== t3.format || Number(scan.cursor) < t3.kept) return true;
  return ids.every(id => (t3.here[id] && scan.after !== null && id > scan.after) || covered(id, scan.cursor));
};
export const aSavedThreadIsNotReadAgain = () => !history.repeated;
/** T3 deleted events that the scan owes, so only a new scan finds every change. */
export const aScanIsResumedOnlyWithItsEvents = () => !history.blind;
/** Following only the changes would leave an old row as it is for good. */
export const aFollowedRosterHasNoOldRows = () => worker.phase !== 'follow' ||
  ids.every(id => disk.rows[id] === null || disk.rows[id]!.format === t3.format);
