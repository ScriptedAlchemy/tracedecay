// Check with `node plugin/t3/tla/checkModels.mjs`.
//
// Two deliveries of one native event, each with its text or without it, each killed or sent again at any point.
// `admit` is the body of `attempt` in captureHistory() (standaloneHistory.ts), which holds the writer lock. `commit` is
// the end of historyTransaction(). `giveUp` is savedElsewhere(). `row` is what a reopened history holds. A draft is lost
// with its process. `move` stands for a changed Git topology or history file. Git cannot be locked, so a change in the
// instant between the last check and COMMIT is outside this model. admit() and giveUp() judge a saved row by settles(),
// which savedElsewhere() applies to what another delivery saved. admit() may write only over a replaceable() row.
import { ownerHolds, replaceable, settles } from '../src/captureSettled.ts';

type Input = 'text' | 'damaged';
type Who = 0 | 1;
type Phase = 'idle' | 'checked' | 'written' | 'committed';
type Answer = 'none' | 'saved' | 'stale' | 'conflict' | 'refused';

let phase: [Phase, Phase] = ['idle', 'idle'];
let input: [Input, Input] = ['text', 'text'];
let answer: [Answer, Answer] = ['none', 'none'];
let moved: [boolean, boolean] = [false, false]; // ownership changed since this delivery checked it
let row: 'none' | 'gap' | 'text' | 'redacted' = 'none';
let cursor = 0;
let everText = false;
let everRedacted = false;
let foreignWrite = false;

const locked = () => phase[0] === 'written' || phase[1] === 'written';

/** The first ownership check. A resend is a new delivery. */
export const deliver = (who: Who, sent: Input) => {
  if (phase[who] !== 'idle') return;
  phase[who] = 'checked';
  input[who] = sent;
  answer[who] = 'none';
  moved[who] = false;
};

export const admit = (who: Who) => {
  if (phase[who] !== 'checked' || locked()) return;
  // The writer is given the revision of a replaceable row and no other, so any other row refuses it.
  if (row === 'none' || (input[who] === 'text' && replaceable(row))) {
    phase[who] = 'written';
  } else {
    phase[who] = 'idle';
    answer[who] = 'stale';
  }
};

export const commit = (who: Who) => {
  if (phase[who] !== 'written') return;
  const owner = { project: 'checked', identity: 'file' };
  if (!ownerHolds(owner, { ...owner, project: moved[who] ? 'another' : 'checked' })) {
    phase[who] = 'idle';
    // Rolled back. The hook prints `stale` here too, and STANDALONE.md tells the sender to check capture-status.
    answer[who] = 'refused';
    return;
  }
  if (moved[who]) foreignWrite = true;
  phase[who] = 'committed';
  row = input[who] === 'text' ? 'text' : 'gap';
  cursor += 1;
  if (input[who] === 'text') everText = true;
};

export const acknowledge = (who: Who) => {
  if (phase[who] !== 'committed') return;
  phase[who] = 'idle';
  answer[who] = 'saved';
};

/** The wait for the lock ended. A reader can still see what is saved. */
export const giveUp = (who: Who) => {
  if (phase[who] !== 'checked' || !locked()) return;
  const settled = settles(row === 'none' ? undefined : row, input[who] === 'text');
  phase[who] = 'idle';
  answer[who] = settled ? 'stale' : 'conflict';
};

export const kill = (who: Who) => {
  phase[who] = 'idle';
  answer[who] = 'none';
};

export const move = () => {
  moved = [true, true];
};

export const redact = () => {
  if (locked() || row === 'none') return;
  row = 'redacted';
  everRedacted = true;
};

const kept = () => row === 'text' || row === 'redacted';
export const savedTextIsNeverLost = () => !everText || kept();
export const aRedactionIsFinal = () => !everRedacted || row === 'redacted';
/** `saved` and a `stale` duplicate both tell the sender to stop, so its text must be settled by then. */
export const theSenderStopsOnlyWhenItsTextIsSettled = () =>
  (answer[0] !== 'saved' && answer[0] !== 'stale') || input[0] !== 'text' || kept();
export const aDamagedDeliveryStopsOnlyWhenItsGapIsSettled = () =>
  (answer[0] !== 'saved' && answer[0] !== 'stale') || row !== 'none';
/** One gap and one correction at most, however often either is sent. */
export const resendsWriteNothing = () => cursor <= 2;
export const onlyTheCheckedOwnerIsWritten = () => !foreignWrite;
export const oneWriter = () => phase[0] !== 'written' || phase[1] !== 'written';
