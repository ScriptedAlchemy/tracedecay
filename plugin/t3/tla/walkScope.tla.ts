// Check with `node plugin/t3/tla/checkModels.mjs`.
//
// Two readers of one checkout answer the same code questions in the same order. Reader A is also asked the impact
// tool, whose walk may or may not index a generation of its own. After each question a reader's generation records
// the selector that production recordedSelector() in src/core/walkScope.ts picks: the sample's, a code walk's or a
// tool walk's, or none, which keeps what the generation had. Later questions, freshness among them, describe the generation by that record.
import { recordedSelector, type WalkSource } from '../src/core/walkScope.ts';

type Record = 'built' | 'code' | 'tool';
type Question = 'code' | 'plain' | 'tool';

let aGeneration = 0;
let aRecord: Record = 'built';
let aToolIndexed = false;
let bGeneration = 0;
let bRecord: Record = 'built';
let asked = 0;
let lastQuestion: Question | 'none' = 'none';
let lastWalked = false;
let lastIndexes = false;
// Whether any tool question indexed a generation of reader A.
let toolIndexedEver = false;

const recorded = (question: Question, walked: boolean, indexes: boolean): Record | undefined => {
  const source: WalkSource = question === 'tool' ? 'tool' : walked ? 'code' : 'none';
  const walkedRecord: Record = !walked ? 'built' : question === 'tool' ? 'tool' : 'code';
  return recordedSelector<Record>(walkedRecord, source, indexes);
};

/** A question to both readers, or a tool question to reader A alone. Up to three questions. */
export const ask = (question: Question, walked: boolean, indexes: boolean) => {
  if (asked === 3 || (question === 'plain' && walked)) return;
  asked += 1;
  lastQuestion = question;
  lastWalked = walked;
  lastIndexes = indexes;
  aRecord = recorded(question, walked, indexes) ?? aRecord;
  if (indexes) aGeneration += 1;
  if (question !== 'tool' || indexes) aToolIndexed = question === 'tool' && indexes;
  if (question === 'tool') {
    if (indexes) toolIndexedEver = true;
    return;
  }
  bRecord = recorded(question, walked, indexes) ?? bRecord;
  if (indexes) bGeneration += 1;
};

/** A tool walk that indexed nothing leaves no trace: both readers describe their generations alike. */
export const toolWalksDoNotLeak = () => toolIndexedEver || (aRecord === bRecord && aGeneration === bGeneration);
/** A generation says a tool walk chose its files only when that walk indexed it. */
export const toolRecordsOnlyItsOwnGeneration = () => aRecord !== 'tool' || aToolIndexed;
/** A tool walk that indexed a generation describes it. */
export const anIndexedToolWalkIsRecorded = () =>
  lastQuestion !== 'tool' || !lastWalked || !lastIndexes || aRecord === 'tool';
/** A code walk is recorded so that the next question about the same declaration can resume it. */
export const codeWalksResume = () =>
  lastQuestion !== 'code' || !lastWalked || (aRecord === 'code' && bRecord === 'code');
