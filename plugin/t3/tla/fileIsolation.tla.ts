// Check with node plugin/t3/tla/checkFileIsolation.mjs.
// Three independent files cover a failed middle file and both neighbors.
// For each file, explore success with no work or exactly the available work,
// one unit too much work, or a parser or facts failure within budget.
type Input = 'empty' | 'at limit' | 'over limit' | 'parse failed' | 'facts limit';
type Slot = 0 | 1 | 2;
type Outcome = 'pending' | 'indexed' | 'parse failed' | 'work limit' | 'facts limit';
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
  if (input === 'parse failed' || input === 'facts limit') result[i] = input;
  else result[i] = 'indexed';
};
export const first = () => step(0, left);
export const second = () => step(1, middle);
export const third = () => step(2, right);
export const publish = () => {
  if (sealed || result[0] === 'pending' || result[1] === 'pending' || result[2] === 'pending') return;
  saved = [result[0] === 'indexed', result[1] === 'indexed', result[2] === 'indexed'];
  sealed = true;
};

const survives = (i: Slot, input: Input) => saved[i] === (input === 'empty' || input === 'at limit');
const explained = (i: Slot, input: Input) => result[i] ===
  (input === 'parse failed' || input === 'facts limit' ? input : input === 'over limit' ? 'work limit' : 'indexed');
export const oneFailureCannotLoseAnotherFile = () =>
  !sealed || (survives(0, left) && survives(1, middle) && survives(2, right));
export const eachOmissionHasAReason = () =>
  !sealed || (explained(0, left) && explained(1, middle) && explained(2, right));
export const workStaysBounded = () => spent[0] <= limit && spent[1] <= limit && spent[2] <= limit;
