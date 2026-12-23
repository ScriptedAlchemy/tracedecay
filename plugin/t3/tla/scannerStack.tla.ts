// Check with `npx tla@0.0.22 plugin/t3/tla/scannerStack.tla.ts`.
//
// Kotlin's scanner keeps every open string on a stack and aborts when it is full. `kept` is what fit_kotlin() in
// grammar_limits.rs counts. A template that is closed gives its string back. A malformed one never does.
// Room for 4 strings stands for 1,024, and 3 templates for 1,000. The file has up to 7 strings.
const room = 4;
const maxTemplates = 3;

let left: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;
let stack = 0; // the grammar's open strings, which only it can see
let depth = 0; // the templates open around this point in the text
let kept = 0;
let aborted = false;

const push = () => {
  if (stack === room) aborted = true;
  else stack += 1;
};

/** A string holding a template, which holds whatever comes next. */
export const open = () => {
  if (left === 0 || aborted) return;
  left = (left - 1) as typeof left;
  if (kept === maxTemplates) return;
  kept += 1;
  depth += 1;
  push();
};

export const close = () => {
  if (depth === 0 || aborted) return;
  depth -= 1;
  stack -= 1;
};

/** Error recovery drops the end of the string, so the scanner never sees it. */
export const breakOff = () => {
  if (depth === 0 || aborted) return;
  depth -= 1;
};

/** A string without a template is always closed where it ends. */
export const plain = () => {
  if (left === 0 || aborted) return;
  left = (left - 1) as typeof left;
  if (stack === room) aborted = true;
};

export const theScannerNeverAborts = () => !aborted;
export const openStringsAreBoundedByTemplates = () => stack <= kept;
