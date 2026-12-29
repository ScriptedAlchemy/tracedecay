// Check with `node plugin/t3/tla/checkModels.mjs`.
//
// What T3 said about one tracked file in a search, kept for later questions. `begin`, `search` and `keep` are recall()
// and askHost() in wordIndex.mjs. The file changes at any moment, and each content has a stamp of its own. Being
// deleted is one of these contents.
type Content = 0 | 1 | 2;
type Kept = 'none' | Content;

let disk: Content = 0;
let phase: 'idle' | 'begun' | 'searched' = 'idle';
let before: Content = 0;
let said: Content = 0;
let answer: { stamp: Kept; content: Kept } = { stamp: 'none', content: 'none' };

export const edit = () => {
  if (disk !== 2) disk = (disk + 1) as Content;
};

/** A question with an answer for the file as it is now does not search. */
export const begin = () => {
  if (phase !== 'idle' || answer.stamp === disk) return;
  before = disk;
  phase = 'begun';
};

export const search = () => {
  if (phase !== 'begun') return;
  said = disk;
  phase = 'searched';
};

export const keep = () => {
  if (phase !== 'searched') return;
  answer = { stamp: before, content: said };
  phase = 'idle';
};

export const whatT3SaidHoldsForTheSameStamp = () => answer.stamp !== disk || answer.content === disk;
