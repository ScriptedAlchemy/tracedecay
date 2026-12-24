// Check with node plugin/t3/tla/checkFileIsolation.mjs.
// One facts read over a sealed generation of three files. A file has 1, 2 or 4
// units of facts, or could not be read when it was captured. Limit 4 stands for
// the 8 MiB transfer. `take` is one step of fitting() in facts.rs, which admits
// the smallest remaining file, and `finish` is the end of read().
type Size = 'unread' | 1 | 2 | 4;
type State = 'waiting' | 'kept' | 'left out';
let sizes: [Size, Size, Size];
let states: [State, State, State] = ['waiting', 'waiting', 'waiting'];
let named: [boolean, boolean, boolean] = [false, false, false];
let used = 0;
let done = false;
const limit = 4;

const cost = (size: Size) => size === 'unread' ? 0 : size;
const open = (i: 0 | 1 | 2) => states[i] === 'waiting' && sizes[i] !== 'unread';
const smallest = (i: 0 | 1 | 2) => open(i) &&
  (!open(0) || cost(sizes[i]) <= cost(sizes[0])) &&
  (!open(1) || cost(sizes[i]) <= cost(sizes[1])) &&
  (!open(2) || cost(sizes[i]) <= cost(sizes[2]));
const take = (i: 0 | 1 | 2) => {
  if (done || !smallest(i)) return;
  if (used + cost(sizes[i]) <= limit) {
    used += cost(sizes[i]);
    states[i] = 'kept';
  } else {
    states[i] = 'left out';
    named[i] = true;
  }
};
export const first = () => take(0);
export const second = () => take(1);
export const third = () => take(2);
export const finish = () => {
  if (done || open(0) || open(1) || open(2)) return;
  if (sizes[0] === 'unread') named[0] = true;
  if (sizes[1] === 'unread') named[1] = true;
  if (sizes[2] === 'unread') named[2] = true;
  done = true;
};

export const transferStaysBounded = () => used <= limit;
/** Every file is either present in full or named, even when none could be read. */
export const everyFileIsKeptOrNamed = () => !done ||
  ((states[0] === 'kept') !== named[0] && (states[1] === 'kept') !== named[1] && (states[2] === 'kept') !== named[2]);
/** A file is never left out while one with more facts is kept. */
const fair = (i: 0 | 1 | 2, j: 0 | 1 | 2) =>
  states[i] !== 'left out' || states[j] !== 'kept' || cost(sizes[j]) <= cost(sizes[i]);
export const aLargeFileCannotEvictASmallerOne = () =>
  fair(0, 1) && fair(0, 2) && fair(1, 0) && fair(1, 2) && fair(2, 0) && fair(2, 1);
