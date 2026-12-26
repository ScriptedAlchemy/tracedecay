// Check with `npx tla@0.0.22 plugin/t3/test/model/scanResume.tla.ts -noTE`.
//
// The first history scan of one project with two threads, read in ID order, one thread per commit. `follow` in server.ts:
// `begin` takes the boundary, `read` is readThread(), `save` is a partial publish(), `finish` is the last one and `replay`
// is a later pass over the changes since the cursor. The worker or T3 can stop anywhere. Rows and progress commit
// together. Several threads per commit, unread threads and retries inside one read are outside this model.
type Thread = 0 | 1;
type Flags = [boolean, boolean];

/** What is on disk. `boundary` is where the scan began, or the cursor once it is done. */
let saved: { state: 'none' | 'partial' | 'done'; after: 0 | 1 | 2; row: ['absent' | 'old' | 'current', 'absent' | 'old' | 'current'] } =
  { state: 'none', after: 0, row: ['absent', 'absent'] };
/** Threads with a change event behind the saved boundary, and whether T3 still has those events. */
let feed: { changed: Flags; pruned: boolean } = { changed: [false, false], pruned: false };
let worker: { phase: 'down' | 'scan' | 'follow'; next: 0 | 1 | 2; held: 'none' | 'old' | 'current'; changed: Flags; fresh: boolean } =
  { phase: 'down', next: 0, held: 'none', changed: [false, false], fresh: false };
let repeated = false;
let events: 0 | 1 | 2 | 3 = 0;

/** The thread changes. Its row, saved or just read, is now out of date, and T3 records the event. */
export const change = (id: Thread) => {
  if (events === 3) return;
  events = (events + 1) as 1 | 2 | 3;
  if (saved.row[id] === 'current') saved.row[id] = 'old';
  if (worker.phase === 'scan' && worker.next === id && worker.held === 'current') worker.held = 'old';
  feed.changed[id] = true;
  worker.changed[id] = true;
};

/** T3 deletes old events. Whoever still owed them can no longer learn which threads changed. */
export const prune = () => {
  if (saved.state !== 'none') feed = { changed: [false, false], pruned: true };
};

export const begin = () => {
  if (worker.phase !== 'down') return;
  const usable = saved.state !== 'none' && !feed.pruned;
  if (usable && saved.state === 'done') worker = { phase: 'follow', next: 2, held: 'none', changed: [false, false], fresh: false };
  // A resumed scan keeps the boundary of the first one, so it still owes every change since then.
  else if (usable) worker = { phase: 'scan', next: saved.after, held: 'none', changed: [feed.changed[0], feed.changed[1]], fresh: false };
  else worker = { phase: 'scan', next: 0, held: 'none', changed: [false, false], fresh: true };
};

export const read = () => {
  if (worker.phase !== 'scan' || worker.next === 2 || worker.held !== 'none') return;
  if (!worker.fresh && saved.state === 'partial' && worker.next < saved.after) repeated = true;
  worker.held = 'current';
};

const commit = (state: 'partial' | 'done') => {
  const id = worker.next as Thread;
  saved.row[id] = worker.held === 'old' ? 'old' : 'current';
  saved.state = state;
  saved.after = (id + 1) as 1 | 2;
  feed = { changed: [worker.changed[0], worker.changed[1]], pruned: worker.fresh ? false : feed.pruned };
  worker.fresh = false;
  worker.held = 'none';
  worker.next = (id + 1) as 1 | 2;
};

export const save = () => {
  if (worker.phase !== 'scan' || worker.held === 'none' || worker.next !== 0) return;
  commit('partial');
};

export const finish = () => {
  if (worker.phase !== 'scan' || worker.held === 'none' || worker.next !== 1) return;
  commit('done');
  worker.phase = 'follow';
};

/** Reads one changed thread again. T3 refuses a cursor behind its pruned events. */
export const replay = () => {
  if (worker.phase !== 'follow') return;
  if (feed.pruned) {
    worker.phase = 'down';
    return;
  }
  for (const id of [0, 1] as const) if (feed.changed[id]) saved.row[id] = 'current';
  feed.changed = [false, false];
};

export const stop = () => {
  worker = { phase: 'down', next: 0, held: 'none', changed: [false, false], fresh: false };
};

/** The rule that matters: a finished scan never hides an out-of-date or missing thread. */
export const nothingIsSkipped = () => saved.state !== 'done' || feed.pruned ||
  ([0, 1] as const).every(id => saved.row[id] === 'current' || feed.changed[id]);
export const savedProgressIsTrue = () => saved.state !== 'partial' || feed.pruned ||
  ([0, 1] as const).every(id => id >= saved.after || saved.row[id] === 'current' || feed.changed[id]);
export const aSavedThreadIsNotReadAgain = () => !repeated;
