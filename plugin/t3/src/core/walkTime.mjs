// When a walk of uses and its word searches stop for time. T3 waits 18 seconds
// for the whole answer. plugin/t3/tla/walkDeadline.tla.ts checks followWalk()
// in engine.mjs and askHost() in wordIndex.mjs with these rules.

/**
 * When a round of the walk must start by. A walk that has found no user yet can only fail if it stops, so it may
 * start a round as late as the word index reads.
 */
export const roundDeadline = (asked, empty, { walkMs, wordMs }) => asked + (empty ? wordMs : walkMs);

/**
 * Whether a search that takes as long as the last one still ends in time. T3 finishes every search it starts.
 * Without a budget every search fits.
 */
export const searchFits = (began, asked, took, budget) => budget === undefined || began - asked + took <= budget;
