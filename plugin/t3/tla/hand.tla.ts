// Check with `node plugin/t3/tla/checkModels.mjs`.
//
// One mounted world with a thread in hand. The host moves the world between the thread's project and another one,
// swaps the thread for a second one of the same project, or takes it away. Each move to a project begins a stay, and
// each stay reads its roster again. On the way home T3 says `returning` while the world still stands in the other
// project, and the trip can fail. The hand after every render is nextHand(). A reply carries the stay that asked
// for it, as the setters of useScopedState() do in client.tsx, so one from an ended stay is dropped.
import { nextHand } from '../src/hand.ts';

type Project = 'home' | 'away';
type Roster = 'unread' | 'read' | 'refused';
type At = 'none' | 'here' | 'elsewhere' | 'returning';
type Thread = 'none' | 'first' | 'second';

let place: Project = 'home';
let thread: Thread = 'first';
/** T3 is taking the world back to the thread's project. */
let homeward = false;
let stay = 0;
let roster: Roster = 'unread';
let hand: At = 'here';
/** The stay that a read still under way belongs to. It can outlive that stay. */
let asked: number | 'none' = 0;
/** The last stay that T3 admitted, which is the truth the tools have to follow. */
let admitted: number | 'none' = 'none';
/** The thread has been away since a roster of its project was last read. */
let owesRoster = false;
let changes = 0;

const held = () => thread === 'none' ? 'none' : place === 'home' ? 'here' : homeward ? 'returning' : 'elsewhere';
const render = () => {
  hand = nextHand(hand, held(), roster);
};

export const move = (to: Project) => {
  if (to === place || stay === 3) return;
  place = to;
  homeward = false;
  stay += 1;
  roster = 'unread';
  owesRoster = thread !== 'none';
  render();
};
export const setOut = () => {
  if (thread === 'none' || place === 'home') return;
  homeward = true;
  render();
};
export const tripFails = () => {
  homeward = false;
  render();
};
export const take = (next: Thread) => {
  if (next === thread || changes === 2) return;
  changes += 1;
  if (next === 'none') owesRoster = false;
  // A thread taken up during a visit has not been home either.
  else if (place === 'away') owesRoster = true;
  thread = next;
  homeward = false;
  render();
};
export const ask = () => {
  asked = stay;
};
export const answer = (reply: 'read' | 'refused') => {
  if (asked === 'none') return;
  const current = asked === stay;
  asked = 'none';
  // The truth, which no reply from an ended stay can change.
  if (current) admitted = reply === 'read' ? stay : 'none';
  if (current && reply === 'read' && place === 'home') owesRoster = false;
  if (!current) return;
  roster = reply;
  render();
};

export const noThreadNoHand = () => (hand === 'none') === (thread === 'none');
export const toolsOnlyInTheThreadsProject = () => hand !== 'here' || (thread !== 'none' && place === 'home');
export const noToolsAfterAVisitWithoutARoster = () => hand !== 'here' || !owesRoster;
export const aVisitAlwaysShowsAsOne = () => (hand === 'elsewhere') === (thread !== 'none' && place === 'away');
export const aRosterAlwaysBringsTheThreadBack = () => hand !== 'returning' || admitted !== stay;
