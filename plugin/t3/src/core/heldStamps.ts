// A kept answer about a file holds while the file has the stamp it had before
// the answer was read. A file without a stamp, such as one written in the last
// two seconds, may have changed. plugin/t3/tla/heldSearch.tla.ts and
// heldWords.tla.ts check what wordIndex.ts keeps with this rule.
export const stampHolds = (kept: string | null | undefined, now: string | null | undefined) => Boolean(now) && now === kept;
