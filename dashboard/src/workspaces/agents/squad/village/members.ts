import type { RepositoryEntry, TravelPlace } from '../model.ts';

// A project can be made of several checkouts. Each one is a place with its own
// address, revision and land. `within` names the place whose files hold its entrance.

const closedReasons: Record<NonNullable<RepositoryEntry['closed']>, string> = {
  missing: 'Its folder isn’t there.',
  outside: 'It’s a link that leaves this project.',
  'not-initialised': 'This submodule isn’t checked out here.',
  unproven: 'Its Git folder doesn’t name this folder, so it can’t be trusted.',
  worktree: 'It’s a worktree of another repository.',
  unreadable: 'Git can’t read it.',
  limit: 'This project has more repositories than can be opened.',
  bare: 'It’s a bare repository, with no files checked out.',
  'not-listed': 'This project doesn’t include it.',
};

type Entrance = Pick<RepositoryEntry, 'path' | 'repository' | 'checkoutId'>;
/** The place behind an entrance. The address has to match too, so a repository that was replaced is not entered. */
export function memberPlace(places: readonly TravelPlace[] | undefined, within: string | undefined, entry: Entrance) {
  if (!entry.repository) return;
  return places?.find(place => !place.closed && place.within !== undefined && place.within === within && place.path === entry.path &&
    (!place.checkoutId || !entry.checkoutId || place.checkoutId === entry.checkoutId));
}

export function closedReason(places: readonly TravelPlace[] | undefined, within: string | undefined, entry: RepositoryEntry) {
  if (!entry.repository || memberPlace(places, within, entry)) return;
  const known = places?.find(place => place.within === within && place.path === entry.path);
  const closed = entry.closed ?? known?.closed;
  if (closed) return closedReasons[closed];
  return known ? 'It belongs to another checkout of this project.' : 'It hasn’t been read yet.';
}

/**
 * The checkout that owns a path, however deeply it is nested, and the path inside it.
 * `checkoutId` is where the path was seen. Another worktree of the same project has its own members.
 */
export function ownerOf(places: readonly TravelPlace[] | undefined, within: string | undefined, path: string, checkoutId?: string) {
  if (checkoutId !== undefined && places?.find(place => place.id === within)?.checkoutId !== checkoutId) return;
  let found: { place: TravelPlace; path: string } | undefined;
  for (let id = within; id !== undefined;) {
    const rest: string = found?.path ?? path;
    const next = places?.filter(place => place.within === id && place.path !== undefined && rest.startsWith(place.path + '/'))
      .sort((a, b) => b.path!.length - a.path!.length)[0];
    if (!next) break;
    found = { place: next, path: rest.slice(next.path!.length + 1) };
    id = next.id;
  }
  return found;
}
