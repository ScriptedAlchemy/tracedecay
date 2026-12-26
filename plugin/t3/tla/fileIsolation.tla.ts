// Check with `node plugin/t3/tla/checkModels.mjs`.
// Three independent files cover a failed middle file and both neighbors.
// For each file, explore success with no work or exactly the available work,
// one unit too much work, a parser failure, or more facts than a file may
// have. `finish_extraction` in extract.rs keeps the first facts of such a file.
type Input = 'empty' | 'at limit' | 'over limit' | 'parse failed' | 'facts limit';
type Slot = 0 | 1 | 2;
type Outcome = 'pending' | 'indexed' | 'indexed in part' | 'parse failed' | 'work limit';
let left: Input;
let middle: Input;
let right: Input;
let spent: [number, number, number] = [0, 0, 0];
let result: [Outcome, Outcome, Outcome] = ['pending', 'pending', 'pending'];
let saved: [boolean, boolean, boolean] = [false, false, false];
let sealed = false;
const limit = 2;

const step = (i: Slot, input: Input) => {
  if (sealed || result[i] !== 'pending') return;
  const work = input === 'empty' ? 0 : input === 'at limit' ? 2 : input === 'over limit' ? 3 : 1;
  if (spent[i] < work) {
    if (spent[i] === limit) result[i] = 'work limit';
    else spent[i] += 1;
    return;
  }
  if (input === 'parse failed') result[i] = input;
  else result[i] = input === 'facts limit' ? 'indexed in part' : 'indexed';
};
const hasFacts = (i: Slot) => result[i] === 'indexed' || result[i] === 'indexed in part';
export const first = () => step(0, left);
export const second = () => step(1, middle);
export const third = () => step(2, right);
export const publish = () => {
  if (sealed || result[0] === 'pending' || result[1] === 'pending' || result[2] === 'pending') return;
  saved = [hasFacts(0), hasFacts(1), hasFacts(2)];
  sealed = true;
};

const survives = (i: Slot, input: Input) => saved[i] === (input !== 'over limit' && input !== 'parse failed');
const explained = (i: Slot, input: Input) => result[i] ===
  (input === 'parse failed' ? input : input === 'over limit' ? 'work limit' : input === 'facts limit' ? 'indexed in part' : 'indexed');
export const oneFailureCannotLoseAnotherFile = () =>
  !sealed || (survives(0, left) && survives(1, middle) && survives(2, right));
export const eachOmissionHasAReason = () =>
  !sealed || (explained(0, left) && explained(1, middle) && explained(2, right));
export const workStaysBounded = () => spent[0] <= limit && spent[1] <= limit && spent[2] <= limit;
