import { completed, fileWorkshop, observations } from './history.ts';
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
export function streetResidents(people: readonly Resident[], id: string) {
  const owner = people.find(r => r.actor.id === id && r.actor.threadId);
  const checkout = owner?.actor.checkout;
  const neighbors = people.filter(r => r.actor.threadId && r !== owner && checkout &&
    r.actor.checkout?.id === checkout.id && r.actor.checkout.branch === checkout.branch);
  const doors = new Map<Address, Resident[]>();
  if (owner) doors.set('workshop', [owner]);
  for (const row of neighbors) {
    const path = doorstepFile(row);
    const style = path && fileWorkshop(path);
    const site = style === 'observatory' || style === 'library' || style === 'glasshouse' ||
      style === 'cottage' ? style : 'hall';
    const rows = doors.get(site) ?? [];
    rows.push(row);
    doors.set(site, rows);
  }
  return { owner, checkout, doors, neighbors };
}
