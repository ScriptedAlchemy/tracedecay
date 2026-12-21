import { squadHash } from '../layout.ts';
import { firstLane, laneSpacing } from './avenue.ts';

// Each band has a shore lane followed by terraces. The same band order
// repeats uphill for deeper census rows.
export const bandLanes = 8;
export const bandSpan = bandLanes + 1;
const terraceDoors = 12;
export const homeSlot = 0;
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

/** The z of a region's terrace for a census plan row. */
export function terraceLane(table: RegionTable, slot: number, row: number) {
  const band = Math.floor(row / bandLanes) * table.capacity + slot;
  return laneZ(band * bandSpan + 1 + row % bandLanes);
}

/** The shore lane at the downhill edge of a region's nth band. */
export function shoreLane(table: RegionTable, slot: number, chunk = 0) {
  return laneZ((chunk * table.capacity + slot) * bandSpan);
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
