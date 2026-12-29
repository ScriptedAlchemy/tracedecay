// Check with `node plugin/t3/tla/checkModels.mjs`.
// TraceDecay and T3 Code share three places for heavy suites on one Linux machine.
// The xyOps bridge fills them in turns, as AT_ONCE and `settle` do in
// .github/tools/xyops/bridge.py. One of T3 Code's tests may hang.
let tracedecay = 0;
let otherT3 = 0;
let t3: 'wanted' | 'running' | 'hung' | 'passed' | 'failed' = 'wanted';
let starts = 0;

const running = () => tracedecay + otherT3 + (t3 === 'running' || t3 === 'hung' ? 1 : 0);

export const tracedecayStarts = () => { if (tracedecay < 2 && running() < 3) tracedecay += 1; };
export const tracedecayEnds = () => { if (tracedecay > 0) tracedecay -= 1; };
export const otherT3Starts = () => { if (running() < 3) otherT3 += 1; };
export const otherT3Ends = () => { if (otherT3 > 0) otherT3 -= 1; };
export const t3Starts = () => {
  if (t3 !== 'wanted' || starts > 1 || running() >= 3) return;
  t3 = 'running';
  starts += 1;
};
export const t3Passes = () => { if (t3 === 'running') t3 = 'passed'; };
export const t3Hangs = () => { if (t3 === 'running') t3 = 'hung'; };
export const timeLimitStopsT3 = () => { if (t3 === 'hung') t3 = 'failed'; };

export const atMostThreeRun = () => running() <= 3;
export const tracedecayLeavesAPlace = () => tracedecay < 3;
export const aHungTestDoesNotStartAgain = () => starts <= 1;
