// Check with `node plugin/t3/tla/checkModels.mjs`.
//
// What a hosted reader keeps from one question for the next, in wordIndex.mjs. Two files change at any moment, and each
// content has a stamp of its own. `ask`, `read` and `index` are readWordSources() and openWords(), with room for one file
// in a question. The addon can evict one hosted row or replace it with an editor buffer. readWordSources() reuses a
// kept version without asking T3 only while stampHolds().
import { stampHolds } from '../src/core/heldStamps.mjs';

type Content = 0 | 1 | 2;
type Kept = 'none' | Content;
type Replacement = 'none' | 'editor';
type Row = Content | Replacement;
type File = 0 | 1;

let disk: [Content, Content] = [0, 0];
let edits = 0;

let stamps: [Kept, Kept] = ['none', 'none']; // `versions` in the reader
let words: [Row, Row] = ['none', 'none']; // the rows of the addon
let step: 'idle' | 'asked' | 'read' = 'idle';
let target: File = 0;
let noted: Content = 0;
let sent: Kept = 0;
let stopped = 0; // questions that ended without an answer
let lost = 0; // files that the addon dropped
let servedStale = false; // a question answered from words that no longer match the file

const holds = (file: File) => stamps[file] === disk[file];
const stampOf = (content: Kept) => (content === 'none' ? undefined : `stamp ${content}`);
/** What the reader believes, as opposed to what holds. */
const reused = (file: File) => stampHolds(stampOf(stamps[file]), stampOf(disk[file]));

export const edit = (file: File) => {
  if (disk[file] === 2) return;
  disk[file] = (disk[file] + 1) as Content;
  edits += 1;
};

export const ask = () => {
  if (step !== 'idle' || stopped === 6) return;
  if (reused(0) && reused(1)) {
    servedStale ||= words[0] !== disk[0] || words[1] !== disk[1];
    return;
  }
  target = reused(0) ? 1 : 0;
  noted = disk[target];
  step = 'asked';
};

/** T3 leaves out the text of a version that the reader already has. */
export const read = () => {
  if (step !== 'asked') return;
  sent = stamps[target] === disk[target] ? 'none' : disk[target];
  step = 'read';
};

export const index = () => {
  if (step !== 'read') return;
  if (sent !== 'none') words[target] = sent;
  stamps[target] = noted;
  stopped += 1;
  step = 'idle';
};

export const forget = (file: File, replacement: Replacement) => {
  if (step !== 'idle' || lost === 1 || words[file] === 'none') return;
  words[file] = replacement;
  stamps[file] = 'none';
  lost += 1;
};

export const aFileWithItsStampHasItsWords = () =>
  (!holds(0) || words[0] === disk[0]) && (!holds(1) || words[1] === disk[1]);
export const reusedWordsMatchTheFiles = () => !servedStale;
export const everyQuestionBringsTheAnswerCloser = () => stopped <= Number(holds(0)) + Number(holds(1)) + edits + lost;
