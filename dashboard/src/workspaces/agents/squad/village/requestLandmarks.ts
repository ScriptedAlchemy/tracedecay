import * as T from 'three';
import type { Gate } from './coastalResidents.ts';
import { batch, box, dispose, group } from './models.ts';
import type { Resident } from './residents.ts';

export const requestLandmarkHeight = 2.55;

/** The marker belongs to a doorway even if its resident is working elsewhere. */
export function requestLandmarks(parent: T.Group) {
  let markers: T.Group | undefined;
  let previous = new Set<Gate>();
  return (rows: readonly Resident[], doors: ReadonlyMap<string, Gate>) => {
    const marked = new Map<string, Gate>();
    for (const row of rows) {
      if (!row.requests || !row.requestIds?.length) continue;
      const gate = doors.get(row.actor.id);
      if (gate) marked.set(row.actor.id, gate);
    }
    const gates = new Set(marked.values());
    if (gates.size === previous.size && [...gates].every(gate => previous.has(gate))) return marked;

    if (markers) dispose(markers);
    previous = gates;
    if (!gates.size) {
      markers = undefined;
      return marked;
    }
    markers = group(parent);
    markers.name = 'request-landmarks';
    for (const { at, facing } of gates) {
      const sign = group(markers, at.x, at.y + requestLandmarkHeight, at.z);
      // A high enamel diamond leaves the threshold, building sign and walker clear.
      sign.rotation.y = facing;
      box(sign, '!#ffcc70', 0, 0, 0, .52, .52, .105).rotation.z = Math.PI / 4;
      for (const side of [-1, 1]) {
        box(sign, '!#704022', 0, 0, side * .056, .42, .42, .018).rotation.z = Math.PI / 4;
        box(sign, '!#fff2c6', 0, .058, side * .07, .068, .184, .016);
        box(sign, '!#fff2c6', 0, -.111, side * .07, .068, .058, .016);
      }
    }
    batch(markers);
    return marked;
  };
}
