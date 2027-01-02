// When a walk of uses and its word searches stop for time. T3 waits 18 seconds
// for the whole answer. plugin/t3/tla/walkDeadline.tla.ts checks followWalk()
// in engine.ts and askHost() in wordIndex.ts with these rules.

/**
 * When a round of the walk must start by. A walk that has found no user yet can only fail if it stops, so it may
 * start a round as late as the word index reads.
 */
export const roundDeadline = (asked: number, empty: boolean, { walkMs, wordMs }: { readonly walkMs: number; readonly wordMs: number }) => asked + (empty ? wordMs : walkMs);

/** How a walk ends that ran out of time. An answer that names no user would pass for one that found none. */
export const lateWalk = (empty: boolean) => empty ? 'timeout' as const : 'answered' as const;

/**
 * Whether a search that takes as long as the last one still ends in time. T3 finishes every search it starts.
 * Without a budget every search fits.
 */
export const searchFits = (began: number, asked: number, took: number, budget: number | undefined) => budget === undefined || began - asked + took <= budget;
