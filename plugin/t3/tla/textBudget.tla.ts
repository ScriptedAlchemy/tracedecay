// Check with `node plugin/t3/tla/checkModels.mjs`.
//
// The text budget of one file, for three rooms drawn in order. `spend` is spend() in syntaxFlow.mjs, called by site()
// before it keeps a step. `finish` is the end of drawRoom. `TooLarge` empties the room in graph.mjs draw().
// Limit 3 stands for 5 MiB. Every room wants 0 to 5 units, one step at a time. `withinText` and `textAfterRoom` are the
// rules of textBudget.mjs that syntaxInteriors() keeps the total with.
import { textAfterRoom, withinText } from '../../../dashboard/scripts/bramblewick-index/textBudget.mjs';

type Size = 0 | 1 | 2 | 3 | 4 | 5;
type State = 'waiting' | 'drawn' | 'emptied';
const limit = 3;

let wants: [Size, Size, Size];
let states: [State, State, State] = ['waiting', 'waiting', 'waiting'];
let reasons: [boolean, boolean, boolean] = [false, false, false];
let kept: [number, number, number] = [0, 0, 0];
let room: 0 | 1 | 2 | 3 = 0;
let text = 0; // the file's running total
let spent = 0; // the total when this room began
let peak = 0;

export const spend = () => {
  if (room === 3 || kept[room] >= wants[room]) return;
  if (!withinText(text + 1, limit)) {
    states[room] = 'emptied';
    reasons[room] = true;
    kept[room] = 0;
    text = textAfterRoom(text, spent, false);
    room = (room + 1) as 0 | 1 | 2 | 3;
    spent = text;
    return;
  }
  text += 1;
  kept[room] += 1;
  if (text > peak) peak = text;
};

export const finish = () => {
  if (room === 3 || kept[room] < wants[room]) return;
  states[room] = 'drawn';
  text = textAfterRoom(text, spent, true);
  spent = text;
  room = (room + 1) as 0 | 1 | 2 | 3;
};

const total = () => kept[0] + kept[1] + kept[2];
const before = (i: number) => (i === 0 ? 0 : i === 1 ? kept[0] : kept[0] + kept[1]);
const fits = (i: 0 | 1 | 2) => before(i) + wants[i] <= limit;
const settled = (i: 0 | 1 | 2) => states[i] === 'waiting' || (states[i] === 'drawn') === fits(i);

export const memoryStaysWithinTheLimit = () => peak <= limit;
export const theTotalCountsOnlyWhatIsKept = () => text === total();
export const anEmptiedRoomSaysWhy = () =>
  (states[0] === 'emptied') === reasons[0] && (states[1] === 'emptied') === reasons[1] && (states[2] === 'emptied') === reasons[2];
export const aRoomIsWholeOrEmpty = () =>
  (states[0] !== 'drawn' || kept[0] === wants[0]) && (states[1] !== 'drawn' || kept[1] === wants[1]) &&
  (states[2] !== 'drawn' || kept[2] === wants[2]) && (states[0] !== 'emptied' || kept[0] === 0) &&
  (states[1] !== 'emptied' || kept[1] === 0) && (states[2] !== 'emptied' || kept[2] === 0);
/** A room is emptied only when it does not fit beside what is kept, never because an emptied one came before it. */
export const noOtherRoomIsLost = () => settled(0) && settled(1) && settled(2);
export const everyRoomIsSettled = () => room !== 3 || (states[0] !== 'waiting' && states[1] !== 'waiting' && states[2] !== 'waiting');
