// Check with `node plugin/t3/tla/checkModels.mjs`.
//
// When followWalk() in engine.mjs and askHost() in wordIndex.mjs stop for time. The clock counts seconds from the
// question. T3 has searched once for the declaration when the walk starts. Each round takes some searches and then adds
// its files to the graph. T3 finishes every search that it starts, and here each takes as long as the first. A user can
// already stand in the first sample. T3 waits 18 seconds, and needs up to 2 of them for its own checks of the answer.
// Both stop by the rules of walkTime.mjs.
import { roundDeadline, searchFits } from '../src/core/walkTime.mjs';

type Clock = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 | 16 | 17 | 18 | 19 | 20 | 21 | 22 | 23 | 24;
type Index = 0 | 1 | 2;
const walkSeconds = 11, wordSeconds = 14, waits = 18, checks = 2;

let took: 1 | 2 | 3 | 5;
let userInSample: boolean;
let clock: Clock = 0;
let rounds: 0 | 1 | 2 = 0;
let phase: 'declaration' | 'walk' | 'searching' | 'answered' | 'timeout' = 'declaration';
let latest: Clock = 0; // when the last look at the clock let a walk with a user go on

const empty = () => rounds === 0 && !userInSample;
const late = () => clock > roundDeadline(0, empty(), { walkMs: walkSeconds, wordMs: wordSeconds });
const stop = () => {
  phase = empty() ? 'timeout' : 'answered';
};

export const begin = () => {
  if (phase !== 'declaration') return;
  clock = took;
  phase = 'walk';
};

export const round = () => {
  if (phase !== 'walk') return;
  if (rounds === 2 || late()) { stop(); return; }
  if (!empty()) latest = clock;
  phase = 'searching';
};

export const search = () => {
  if (phase !== 'searching') return;
  if (!searchFits(clock, 0, took, wordSeconds)) { stop(); return; }
  clock = (clock + took) as Clock;
};

export const index = (seconds: Index) => {
  if (phase !== 'searching') return;
  if (late()) { stop(); return; }
  if (!empty()) latest = clock;
  clock = (clock + seconds) as Clock;
  rounds = (rounds + 1) as 0 | 1 | 2;
  phase = 'walk';
};

/** An answer that names no user must not pass for one that found none. */
export const noAnswerWithoutLooking = () => phase !== 'answered' || !empty();
/** A question fails only when T3 had no time left for another search. */
export const onlyALateWalkFails = () => phase !== 'timeout' || clock + took > wordSeconds;
/** A longer wait could turn an answer that T3 would still have taken into none. */
export const aWalkWithAUserEndsEarly = () => latest <= walkSeconds;
export const everyReplyIsInTime = () => (phase !== 'answered' && phase !== 'timeout') || clock + checks <= waits;
