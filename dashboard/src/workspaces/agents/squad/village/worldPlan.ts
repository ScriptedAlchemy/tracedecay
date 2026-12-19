import { squadHash } from '../layout.ts';
import { firstLane, laneSpacing } from './avenue.ts';

// One plan places every authorized project on the same climbing spine.
//
// The spine is cut into bands. Each band starts with a shore lane, where a
// creek crosses under the avenue, followed by `bandLanes` terraces that belong
// to exactly one region. A region keeps its first band for as long as it is in
// the registry, so its gate, root terrace and top-level districts stay
// together. Deeper streets continue in that region's later bands, one band
// per `capacity` along the spine.
//
// Placement depends only on the set of authorized project ids and on each
// entry's census parcel. Registry order, the active resident roster, survey
// paging, the viewport and which neighbours are loaded never move a band.
// Adding or removing a project moves another region only when the two
// probe for the same band, or when the registry crosses a capacity tier.
export const bandLanes = 8;
export const bandSpan = bandLanes + 1;
/** Doors per terrace: six parcels on either side of the lane. */
export const terraceDoors = 12;
/** The active checkout always occupies the coastal band beside the square. */
export const homeSlot = 0;
/**
 * A project's gate stands on the shore of its own first band, so reaching a
 * project by road means walking to its land. The active project's gate opens
 * the coastal shore, where resident homes line the remaining parcels.
 */
export const gateParcel = 0;
const shoreHomes = terraceDoors - 1;
export function homeParcel(home: number) {
  return { chunk: Math.floor(home / shoreHomes), parcel: 1 + home % shoreHomes };
}

export type RegionTable = {
  readonly capacity: number;
  readonly slots: ReadonlyMap<string, number>;
};

/**
 * The active project keeps its own band reserved but lives in the coastal
 * band, so switching the active project never moves another region.
 */
export function regionTable(ids: Iterable<string>, current?: string): RegionTable {
  const unique = [...new Set(ids)];
  let capacity = 4;
  // Keep at least half of the bands vacant so a newcomer rarely displaces anyone.
  while (capacity - 1 < 2 * unique.length) capacity *= 2;
  const taken = new Set<number>([homeSlot]);
  const slots = new Map<string, number>();
  // Sorting by hash, then id, makes the probe order independent of the
  // registry's order. Each id probes from its own preferred band.
  const order = unique.map(id => [squadHash(id), id] as const)
    .sort(([a, x], [b, y]) => a - b || (x < y ? -1 : x > y ? 1 : 0));
  for (const [hash, id] of order) {
    let slot = 1 + hash % (capacity - 1);
    while (taken.has(slot)) slot = slot % (capacity - 1) + 1;
    taken.add(slot);
    slots.set(id, id === current ? homeSlot : slot);
  }
  return { capacity, slots };
}

export const laneZ = (index: number) => firstLane + laneSpacing * index;
export const laneIndex = (z: number) => Math.round((z - firstLane) / laneSpacing);

/** The z of a region's terrace for a census plan row. */
export function terraceLane(table: RegionTable, slot: number, row: number) {
  const band = Math.floor(row / bandLanes) * table.capacity + slot;
  return laneZ(band * bandSpan + 1 + row % bandLanes);
}

/** The shore lane at the downhill edge of a region's nth band. */
export function shoreLane(table: RegionTable, slot: number, chunk = 0) {
  return laneZ((chunk * table.capacity + slot) * bandSpan);
}

export function isShore(z: number) {
  const index = laneIndex(z);
  return index >= 0 && index % bandSpan === 0;
}

/** Which band, and therefore which region slot, owns a lane. */
export function bandOf(table: RegionTable, z: number) {
  const band = Math.floor(laneIndex(z) / bandSpan);
  return { band, slot: band % table.capacity, chunk: Math.floor(band / table.capacity) };
}

// Census plans list each directory's children on their own rows, ordered
// from the coast uphill. Every door on one row therefore shares the depth of
// the directory that owns it.
export const nestingDepth = (path: string) => path.split('/').length - 1;
/** Height gained by a terrace for each directory level, capped for a walkable ramp. */
export const nestingRise = 0.3;
export const maximumLift = 1.2;
/** Run of the cobbled ramp from the avenue's lip up to a raised terrace. */
export const rampRun = 3.5;
export const terraceLift = (depth: number) => Math.min(maximumLift, Math.max(0, depth) * nestingRise);
