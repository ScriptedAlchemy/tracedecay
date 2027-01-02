// projectSummarySearch in lcm/projectRead.ts. Four ranked matches, limit two,
// maxChecked scaled from 40 to three. The first two may share a thread.
// A fixed summary revision pins rank across pages. At most two changes
// per traversal. Archives and digest mismatches only remove visibility,
// so cached negatives stay negative, even on the unfenced empty path.
// The fence and the continuation are those of summaryPage.ts.
import { continuation, continues, fenceStep, touchedBy } from '../src/lcm/summaryPage.ts';

type Row = 0 | 1 | 2 | 3;
type Flags = [boolean, boolean, boolean, boolean];
type Check = 'pending' | 'visible' | 'hidden';

// TLA-ts enumerates both initial values of an uninitialized boolean.
let shared!: boolean;
let live: Flags = [true, true, true, true];
let events = 0;
let dirty: Flags = [false, false, false, false];
let project = false;
// Record affected row identities independently of the feed's thread keys.
let touched: Flags = [false, false, false, false];
let phase: 'fill' | 'ready' | 'conflict' = 'fill';
let offset = 0;
let requested = 0;
let checked: [Check, Check, Check, Check] = ['pending', 'pending', 'pending', 'pending'];
let used = 0;
let first = -1;
let second = -1;
let pass = 0;
let hidden = 0;
let next = -1;
let required: 'fill' | 'ready' | 'conflict' = 'fill';

const thread = (i: number) => shared && i === 1 ? 0 : i;
const full = () => second !== -1;
const done = () => full() || used === 3 || offset + used === 4;

// A project-wide notification may stand in for a targeted feed item.
// An edit invalidates one citation, an archive every citation of its thread.
export const change = (row: Row, archive: boolean, broad: boolean) => {
  if (phase !== 'fill' || events === 2 || !live[row]) return;
  live[row] = false;
  if (archive && shared && row < 2) {
    live[0] = false;
    live[1] = false;
  }
  touched[row] = true;
  if (shared && row < 2) {
    touched[0] = true;
    touched[1] = true;
  }
  if (broad) touched = [true, true, true, true];
  if (broad) project = true;
  else dirty[thread(row)] = true;
  events++;
};

// One evidence read per pending thread in the group. Consuming the
// cached answer needs no further read. Changes can race the next read.
export const verify = () => {
  if (phase !== 'fill' || done()) return;
  const i = offset + used;
  if (checked[i] === 'pending') {
    checked[i] = live[i] ? 'visible' : 'hidden';
    if (shared && i === 0 && checked[1] === 'pending') {
      checked[1] = live[1] ? 'visible' : 'hidden';
    }
  }
  if (checked[i] === 'visible') {
    if (first === -1) first = i;
    else second = i;
  }
  used++;
};

// The listings of the page, and the feed since it began, as T3 reports them.
const listed = () => [first, second].filter(i => i !== -1).map(i => ({ row: i, threadId: `thread ${thread(i)}` }));
const feed = () => (project ? [{ subject: 'project' }]
  : [0, 1, 2, 3].filter(t => dirty[t]).map(t => ({ subject: 'thread', threadId: `thread ${t}` })));
export const fence = (complete: boolean) => {
  if (phase !== 'fill' || !done()) return;
  // The feed contract applies only to nonempty pages. A change to a
  // sibling citation still counts, even when the listing remains live.
  const relevant = (first !== -1 && touched[first]) || (second !== -1 && touched[second]);
  touched = [false, false, false, false];
  if (first === -1) required = 'ready';
  else if (!complete || (pass === 1 && relevant)) required = 'conflict';
  else required = relevant ? 'fill' : 'ready';

  if (first !== -1) {
    const affected = touchedBy(listed(), feed());
    const step = fenceStep(complete, affected.length, pass);
    if (step === 'conflict') {
      phase = 'conflict';
      return;
    }
    if (step === 'refill') {
      for (const { row } of affected) checked[row] = 'pending';
      dirty = [false, false, false, false];
      project = false;
      pass++;
      first = -1;
      second = -1;
      used = 0;
      return;
    }
  }
  const rest = continuation(offset, used, first === -1 ? 0 : full() ? 2 : 1, 4);
  hidden = rest.hidden;
  next = rest.next === null ? -1 : rest.next;
  phase = 'ready';
};

export const resume = (staleRevision: boolean) => {
  if (phase !== 'ready' || next === -1) return;
  required = staleRevision ? 'conflict' : 'fill';
  if (!continues({ revision: 0 }, staleRevision ? 1 : 0)) {
    phase = 'conflict';
    return;
  }
  requested = next;
  offset = next;
  used = 0;
  pass = 0;
  first = -1;
  second = -1;
  checked = ['pending', 'pending', 'pending', 'pending'];
  dirty = [false, false, false, false];
  project = false;
  phase = 'fill';
};

// Direct selection from the live slice at publication, independent of
// read order, cache, feed, retry and the implementation's consumed count.
const visible = (i: number) => i < 4 && live[i];
const a = () => visible(offset);
const b = () => visible(offset + 1);
const c = () => visible(offset + 2);
const expectedFirst = () => a() ? offset : b() ? offset + 1 : c() ? offset + 2 : -1;
const expectedSecond = () => a() && b() ? offset + 1 : (a() || b()) && c() ? offset + 2 : -1;
const boundary = () => a() && b() ? offset + 2 : offset === 0 ? 3 : 4;
const count = () => expectedFirst() === -1 ? 0 : expectedSecond() === -1 ? 1 : 2;

export const feedAndRevisionDecideTheOutcome = () => phase === required && pass <= 1;
export const noStaleOrSkippedMatches = () =>
  phase !== 'ready' || (first === expectedFirst() && second === expectedSecond());
export const continuationAccountsForEveryCandidate = () =>
  requested === offset && (phase !== 'ready' ||
    (next === (boundary() === 4 ? -1 : boundary()) && hidden === boundary() - offset - count()));
