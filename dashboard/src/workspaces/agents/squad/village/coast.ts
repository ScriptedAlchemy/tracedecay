import { actorLabel } from '../model.ts';
import type { HomeGate } from './coastalDistrict.ts';
import { completed, fileWorkshop, homeFor, observations } from './history.ts';
import type { Resident } from './residents.ts';
import type { Address } from './coastalRoutes.ts';

export function doorstepFile(row: Resident) {
  const file = observations(row.actor).filter(completed).at(-1);
  if (!file?.checkoutId || file.checkoutId !== row.actor.checkout?.id) return;
  const current = row.home?.resolved?.get(file);
  return current === undefined ? file.path : current ?? undefined;
}

// A street belongs to one checkout. The workshop follows the resident chosen
// on entry. A refresh may change the file at that door, never its owner.
export function streetResidents(people: readonly Resident[], id: string | undefined) {
  const owner = people.find(r => r.actor.id === id && r.actor.threadId);
  const checkout = owner?.actor.checkout;
  const neighbors = people.filter(r => r.actor.threadId && r !== owner && checkout &&
    r.actor.checkout?.id === checkout.id && r.actor.checkout.branch === checkout.branch);
  const doors = new Map<Address, Resident[]>();
  if (owner) doors.set('workshop', [owner]);
  for (const row of neighbors) {
    const path = doorstepFile(row);
    const site = path ? fileWorkshop(path) : 'hall';
    const rows = doors.get(site) ?? [];
    rows.push(row);
    doors.set(site, rows);
  }
  return { owner, checkout, doors, neighbors };
}

// The first occupant of each civic house uses its existing front walk.
// Further occupants of the same style need separate doors, even if the two
// threads belong to different worktrees. Only draw this checkout's signs.
/**
 * A home never takes a lot a landing holds. A landing keeps its lot for good, so a thread that starts later
 * takes the next free one instead of pushing the landing to another.
 */
export function homeGates(people: readonly Resident[], local: readonly Resident[], names: ReadonlyMap<string, string>,
  landed: ReadonlySet<number> = new Set()) {
  const claimed = new Set<string>();
  const doors = new Map<string, string>();
  const homes: HomeGate[] = [];
  const visible = new Set(local);
  const occupants = [...people].sort((a, b) =>
    (a.lot ?? 0) - (b.lot ?? 0) || a.place - b.place || a.actor.id.localeCompare(b.actor.id));
  let slot = 0;
  for (const row of occupants) {
    const actor = row.actor;
    const style = (row.home ?? homeFor(actor)).style;
    if (!claimed.has(style)) {
      claimed.add(style);
      if (visible.has(row)) doors.set(actor.id, style);
      continue;
    }
    const id = JSON.stringify(['home', actor.checkout?.id, actor.id]);
    while (landed.has(slot)) slot++;
    if (visible.has(row)) {
      doors.set(actor.id, id);
      homes.push({ id, slot, style, label: 'Home · ' + actorLabel(actor, names) });
    }
    slot++;
  }
  return { doors, homes };
}
