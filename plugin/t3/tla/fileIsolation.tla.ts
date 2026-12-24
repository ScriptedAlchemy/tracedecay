// Check with npx tla@0.0.22 plugin/t3/tla/fileIsolation.tla.ts
// Each slot stands for a file in snapshot order. A worker can finish any
// pending slot. The seal publishes the whole roster after all workers settle.
type Work = 0 | 1 | 2 | 3;
type Slot = 0 | 1 | 2;
type Outcome = 'pending' | 'indexed' | 'parse failed' | 'work limit' | 'facts limit';
let work: [Work, Work, Work];
let fails: [boolean, boolean, boolean];
let oversized: [boolean, boolean, boolean];
let spent: [number, number, number] = [0, 0, 0];
let result: [Outcome, Outcome, Outcome] = ['pending', 'pending', 'pending'];
let saved: [boolean, boolean, boolean] = [false, false, false];
let sealed = false;
const limit = 2;

const step = (i: Slot) => {
  if (sealed || result[i] !== 'pending') return;
  if (spent[i] < work[i]) {
    if (spent[i] === limit) result[i] = 'work limit';
    else spent[i] += 1;
    return;
  }
  if (fails[i]) result[i] = 'parse failed';
  else if (oversized[i]) result[i] = 'facts limit';
  else result[i] = 'indexed';
};
export const first = () => step(0);
export const second = () => step(1);
export const third = () => step(2);
export const publish = () => {
  if (sealed || result[0] === 'pending' || result[1] === 'pending' || result[2] === 'pending') return;
  saved = [result[0] === 'indexed', result[1] === 'indexed', result[2] === 'indexed'];
  sealed = true;
};

const survives = (i: Slot) => saved[i] === (work[i] <= limit && !fails[i] && !oversized[i]);
const explained = (i: Slot) => saved[i] || result[i] === 'parse failed' ||
  result[i] === 'work limit' || result[i] === 'facts limit';
export const oneFailureCannotLoseAnotherFile = () => !sealed || (survives(0) && survives(1) && survives(2));
export const eachOmissionHasAReason = () => !sealed || (explained(0) && explained(1) && explained(2));
export const workStaysBounded = () => spent[0] <= limit && spent[1] <= limit && spent[2] <= limit;
