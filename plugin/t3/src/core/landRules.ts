// Which land a repository inside a project has. Its saved map decides whose it
// is (mapDesk.mjs), so land never judges history, copies or moves by itself.
// This is pure, so that a model can check it in every order of events.

/** One saved record. `map` names the repository's map, `checkout` the Git folder that last stood on it. */
export type Holding = { readonly map?: string | undefined; readonly checkout?: string | undefined };

/**
 * The record of the repository with this map. A record from before land followed
 * maps names a Git folder only, and joins the map of that folder. Without a map,
 * as for a linked worktree, the Git folder has to do.
 *
 * A record that names another map is not this repository's, even if this Git
 * folder stood on it last: the map can have passed to a new clone since.
 */
export function recordOf(records: Iterable<readonly [string, Holding]>, checkout: string, map: string | undefined) {
  const rows = [...records];
  return (map !== undefined && rows.find(([, row]) => row.map === map) ||
    rows.find(([, row]) => row.checkout === checkout && (map === undefined || row.map === undefined)))?.[0];
}
