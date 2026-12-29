// Check with `node plugin/t3/tla/checkModels.mjs`.
// A release and a pull request test share one Mac. The xyOps bridge acts between
// their steps, as `put_releases_first` does in .github/tools/xyops/bridge.py.
let release: 'none' | 'waiting' | 'building' | 'done' = 'none';
let test: 'wanted' | 'testing' | 'nearly done' | 'passed' = 'wanted';
let seen = false;
let overtaken = false;

export const releaseArrives = () => { if (release === 'none') release = 'waiting'; };
export const bridgeTurn = () => {
  seen = release === 'waiting' || release === 'building';
  if (seen && test === 'testing') test = 'wanted';
};
export const testStarts = () => {
  if (test !== 'wanted' || seen || release === 'building') return;
  test = 'testing';
};
export const testNearsItsEnd = () => { if (test === 'testing') test = 'nearly done'; };
export const testPasses = () => { if (test === 'nearly done') test = 'passed'; };
export const releaseBuilds = () => {
  if (release !== 'waiting' || test === 'testing' || test === 'nearly done') return;
  release = 'building';
};
export const releaseEnds = () => { if (release === 'building') release = 'done'; };
export const lateStart = () => {
  if (test === 'testing' && seen && release === 'waiting') overtaken = true;
};

export const theReleaseBuildsAlone = () => release !== 'building' || (test !== 'testing' && test !== 'nearly done');
export const noTestStartsBeforeAReleaseTheBridgeSaw = () => !overtaken;
