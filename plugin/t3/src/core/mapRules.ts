// The two decisions that no later release can take back. They are pure, so that
// a model can check them in every order of events.

/**
 * Whether the repository at a map's place is the one the map was made for. It
 * holds a commit saved with the map, or it is another one. Where there is no
 * history to tell, its files decide: `ask`. A shallow clone lacks commits, and
 * one that is still being cloned has none, so they stay `unknown`.
 */
export function verdictOf(holds: boolean, hasCommits: boolean, shallow: boolean): 'same' | 'unknown' | 'ask' {
  if (holds) return 'same';
  return !hasCommits || shallow ? 'unknown' : 'ask';
}

/**
 * What a save may do to the head in storage. `problem` says that this release
 * cannot read it. `based` says that it is the one the save grew from, or for a
 * new map that nobody saved anything since the reader looked.
 */
export function saveOver(problem: 'newer' | 'damaged' | undefined, done: boolean, based: boolean): 'newer' | 'damaged' | 'saved' | 'again' | 'write' {
  if (problem) return problem;
  if (done) return 'saved';
  return based ? 'write' : 'again';
}
