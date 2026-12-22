import { bandRows } from '../../../../../scripts/bramblewick-index/districts.mjs';
import { retainAssignments, squadHash } from '../layout.ts';
import { firstLane, laneSpacing } from './avenue.ts';

export const bandLanes = bandRows;
export const bandSpan = bandLanes + 1;
const terraceDoors = 12;
export const homeSlot = 0;
export const gateParcel = 0;
const shoreHomes = terraceDoors - 1;
export function homeParcel(home: number) {
  return { chunk: Math.floor(home / shoreHomes), parcel: 1 + home % shoreHomes };
}

export type RegionTable = {
  readonly reservations: ReadonlyMap<string, number>;
  readonly slots: ReadonlyMap<string, number>;
};

const visitingBands = 3;

export function regionTable(ids: Iterable<string>, current?: string, previous?: RegionTable): RegionTable {
  const projects = new Set(ids);
  const reservations = new Map(retainAssignments(projects, previous?.reservations ?? new Map()));
  const occupied = new Set(reservations.values());
  const arrivals = [...projects].filter(id => !reservations.has(id)).sort();
  let vacant = 1;
  for (const id of arrivals) {
    while (occupied.has(vacant)) vacant++;
    const preferred = 1 + squadHash(id) % visitingBands;
    const slot = occupied.has(preferred) ? vacant : preferred;
    reservations.set(id, slot);
    occupied.add(slot);
  }
  const slots = new Map([...projects].map(id => [id, id === current ? homeSlot : reservations.get(id)!]));
  return { reservations, slots };
}

export const laneZ = (index: number) => firstLane + laneSpacing * index;

// Each block starts with a coastal band and has three visiting bands.
// Odd-numbered blocks serve the first three visitors, twice-odd blocks
// the next six, and so on. Registry size never enters a lane coordinate.
function bandIndex(slot: number, chunk: number) {
  const stride = visitingBands + 1;
  if (slot === homeSlot) return stride * chunk;
  const board = Math.floor((slot - 1) / visitingBands);
  const group = 2 ** Math.floor(Math.log2(board + 1));
  const within = board + 1 - group;
  const block = group * (2 * (chunk * group + within) + 1) - 1;
  return stride * block + (slot - 1) % visitingBands + 1;
}

export function terraceLane(slot: number, row: number) {
  const band = bandIndex(slot, Math.floor(row / bandLanes));
  return laneZ(band * bandSpan + 1 + row % bandLanes);
}

export function shoreLane(slot: number, chunk = 0) {
  return laneZ(bandIndex(slot, chunk) * bandSpan);
}

export const nestingDepth = (path: string) => path.split('/').length - 1;
/** Height gained by a terrace for each directory level, capped for a walkable ramp. */
export const nestingRise = 0.3;
export const maximumLift = 1.2;
/** Run of the cobbled ramp from the avenue's lip up to a raised terrace. */
export const rampRun = 3.5;
export const terraceLift = (depth: number) => Math.min(maximumLift, Math.max(0, depth) * nestingRise);
