// Check with `node plugin/t3/tla/checkModels.mjs`.
//
// What T3 said about one tracked file in a search, kept for later questions. `begin`, `search` and `keep` are recall()
// and askHost() in wordIndex.mjs, which reuse an answer only while stampHolds(). The file changes at any moment, and
// each content has a stamp of its own, which a file written in the last two seconds lacks. Being deleted is one of
// these contents.
import { stampHolds } from '../src/core/heldStamps.mjs';

type Content = 0 | 1 | 2;
type Kept = 'none' | Content;

let disk: Content = 0;
let fresh = false; // written too recently to have a stamp
let phase: 'idle' | 'begun' | 'searched' = 'idle';
let before: Kept = 'none';
let said: Content = 0;
let answer: { stamp: Kept; content: Kept } = { stamp: 'none', content: 'none' };
let used: Kept = 'none'; // what a question that did not search took from the kept answer
let usedFor: Content = 0; // the file when it did

const stampOf = (content: Kept) => (content === 'none' ? undefined : `stamp ${content}`);
const now = (): Kept => (fresh ? 'none' : disk);

export const edit = () => {
  if (disk === 2) return;
  disk = (disk + 1) as Content;
  fresh = true;
};

export const settle = () => {
  fresh = false;
};

/** A question with an answer for the file as it is now does not search. */
export const begin = () => {
  if (phase !== 'idle') return;
  if (stampHolds(stampOf(answer.stamp), stampOf(now()))) {
    used = answer.content;
    usedFor = disk;
    return;
  }
  before = now();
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
export const aQuestionWithoutSearchUsesWhatHolds = () => used === 'none' || used === usedFor;
