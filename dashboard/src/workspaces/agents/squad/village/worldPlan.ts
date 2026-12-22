import { retainAssignments, squadHash } from '../layout.ts';
import { firstLane, laneSpacing } from './avenue.ts';

export const bandLanes = 8;
export const bandSpan = bandLanes + 1;
const terraceDoors = 12;
export const gateParcel = 0;
const shoreHomes = terraceDoors - 1;
export function homeParcel(home: number) {
  return { chunk: Math.floor(home / shoreHomes), parcel: 1 + home % shoreHomes };
}

export type RegionTable = {
  readonly reservations: ReadonlyMap<string, number>;
  readonly slots: ReadonlyMap<string, number>;
};

const boardBands = 3;

// Every project keeps one band whichever project is active. Selecting a
// workspace changes what its doors can do, never where they stand.
export function regionTable(ids: Iterable<string>, previous?: RegionTable): RegionTable {
  const projects = new Set(ids);
  const reservations = new Map(retainAssignments(projects, previous?.reservations ?? new Map()));
  const occupied = new Set(reservations.values());
  const arrivals = [...projects].filter(id => !reservations.has(id)).sort();
  let vacant = 1;
  for (const id of arrivals) {
    while (occupied.has(vacant)) vacant++;
    const preferred = 1 + squadHash(id) % boardBands;
    const slot = occupied.has(preferred) ? vacant : preferred;
    reservations.set(id, slot);
    occupied.add(slot);
  }
  return { reservations, slots: new Map([...projects].map(id => [id, reservations.get(id)!])) };
}

/** The active checkout's band. A checkout outside the registry takes land no listed project owns. */
export function activeSlot({ slots }: RegionTable, project?: string) {
  const reserved = project === undefined ? undefined : slots.get(project);
  if (reserved !== undefined) return reserved;
  const occupied = new Set(slots.values());
  let vacant = 1;
  while (occupied.has(vacant)) vacant++;
  return vacant;
}

export const laneZ = (index: number) => firstLane + laneSpacing * index;

export const laneIndex = (z: number) => Math.round((z - firstLane) / laneSpacing);

// Each block holds three bands. Odd-numbered blocks serve the first three
// projects, twice-odd blocks the next six, and so on. Registry size never
// enters a lane coordinate.
function bandIndex(slot: number, chunk: number) {
  const board = Math.floor((slot - 1) / boardBands);
  const group = 2 ** Math.floor(Math.log2(board + 1));
  const within = board + 1 - group;
  const block = group * (2 * (chunk * group + within) + 1) - 1;
  return boardBands * block + (slot - 1) % boardBands;
}

/** The band that owns a lane. `row` is absent on the shore, where only gates and homes stand. */
export function laneOwner(index: number): { slot: number; chunk: number; row?: number } | undefined {
  if (!Number.isSafeInteger(index) || index < 0) return;
  const band = Math.floor(index / bandSpan), lane = index % bandSpan;
  const block = Math.floor(band / boardBands) + 1;
  let group = 1;
  while (block % (group * 2) === 0) group *= 2;
  const turn = (block / group - 1) / 2;
  const chunk = Math.floor(turn / group);
  const slot = (group - 1 + turn % group) * boardBands + band % boardBands + 1;
  return { slot, chunk, ...(lane && { row: chunk * bandLanes + lane - 1 }) };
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
