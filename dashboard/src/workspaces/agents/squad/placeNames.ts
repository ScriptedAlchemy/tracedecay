import type { TravelPlace } from './model.ts';

/** Names that tell projects apart. Projects that share a label are numbered in the order of their IDs. */
export function placeNames(places: readonly Pick<TravelPlace, 'id' | 'label'>[]): ReadonlyMap<string, string> {
  const sharing = new Map<string, string[]>();
  for (const { id, label } of places) sharing.set(label, [...sharing.get(label) ?? [], id]);
  const names = new Map<string, string>();
  for (const [label, ids] of sharing) {
    let number = 0;
    for (const id of ids.sort()) {
      let name = label;
      if (ids.length > 1) do { name = `${label} (${++number})`; } while (sharing.has(name));
      names.set(id, name);
    }
  }
  return names;
}
