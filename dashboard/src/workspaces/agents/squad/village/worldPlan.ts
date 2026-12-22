import { bandRows } from '../../../../../scripts/bramblewick-index/districts.mjs';
import { retainAssignments } from '../layout.ts';
import { firstLane, laneSpacing } from './avenue.ts';

// The coast is one line of bands, each a shore lane and eight terraces between
// two creeks. The first band holds a gate for every project. Behind it, each
// project owns one unbroken estate, claimed when its census is first read.
export const bandLanes = bandRows;
export const bandSpan = bandLanes + 1;
const laneDoors = 12;
const bandGates = laneDoors * bandSpan;
const shoreHomes = laneDoors - 1;
export function homeParcel(home: number) {
  return { chunk: Math.floor(home / shoreHomes), parcel: 1 + home % shoreHomes };
}

export type Run = { readonly band: number; readonly bands: number };
export type Estate = readonly Run[];
/**
 * Gates and estates only ever get added. Nothing here depends on which project
 * is active, how many are listed or in what order. There is no replan: land
 * moves only if this table is lost, and is then claimed again from the census.
 */
export type RegionTable = {
  readonly gates: ReadonlyMap<string, number>;
  readonly land: ReadonlyMap<string, Estate>;
};
export const noRegions: RegionTable = { gates: new Map(), land: new Map() };
/** Holds the bands that further gates occupy once the first is full. No project has an empty ID. */
export const gateLand = '';

const bandsIn = (estate: Estate) => estate.reduce((sum, { bands }) => sum + bands, 0);
function coastEnd({ gates, land }: RegionTable) {
  return Math.max(gates.size ? 1 : 0, ...[...land.values()].flatMap(estate => estate.map(({ band, bands }) => band + bands)));
}

/** Give a project enough unbroken land for these terraces, or an annex if it has outgrown its estate. */
export function claimLand(table: RegionTable, id: string, rows: number): RegionTable {
  const held = table.land.get(id) ?? [];
  const owned = bandsIn(held), missing = Math.ceil(rows / bandLanes) - owned;
  if (missing <= 0) return table;
  const run = { band: coastEnd(table), bands: Math.max(missing, Math.ceil(owned / 4)) };
  return { gates: table.gates, land: new Map(table.land).set(id, [...held, run]) };
}

/** Terraces to claim for a checkout with this many files. Surveyed repositories need 0.15 to 0.7 per file. */
export function censusRows(files: number) {
  const rows = Math.ceil(files * .35);
  return rows + Math.min(rows, 24) + bandLanes;
}

export function regionTable(ids: Iterable<string>, previous = noRegions): RegionTable {
  const projects = new Set(ids);
  const kept = retainAssignments(projects, previous.gates);
  const arrivals = [...projects].filter(id => !kept.has(id)).sort();
  if (!arrivals.length && kept === previous.gates) return previous;
  const gates = new Map(kept);
  const occupied = new Set(gates.values());
  let vacant = 0;
  for (const id of arrivals) {
    while (occupied.has(vacant)) vacant++;
    gates.set(id, vacant);
    occupied.add(vacant);
  }
  const land = new Map([...previous.land].filter(([id]) => id === gateLand || gates.has(id)));
  const bands = Math.ceil((Math.max(-1, ...gates.values()) + 1) / bandGates) - 1;
  return claimLand({ gates, land }, gateLand, bands * bandLanes);
}

/** A project's land. A checkout without a claim borrows vacant coast that no listed project owns. */
export function estateOf(table: RegionTable, id?: string): Estate {
  return id && table.land.get(id) || [{ band: coastEnd(table), bands: 2 ** 32 }];
}

export const laneZ = (index: number) => firstLane + laneSpacing * index;
export const laneIndex = (z: number) => Math.round((z - firstLane) / laneSpacing);

function bandAt(estate: Estate, chunk: number) {
  for (const { band, bands } of estate) {
    if (chunk < bands) return band + chunk;
    chunk -= bands;
  }
}
export function terraceLane(estate: Estate, row: number) {
  const band = bandAt(estate, Math.floor(row / bandLanes));
  return band === undefined ? undefined : laneZ(band * bandSpan + 1 + row % bandLanes);
}
export function shoreLane(estate: Estate, chunk = 0) {
  const band = bandAt(estate, chunk);
  return band === undefined ? undefined : laneZ(band * bandSpan);
}
export function gateLot({ gates, land }: RegionTable, id: string) {
  const lot = gates.get(id);
  if (lot === undefined) return;
  const band = bandAt([{ band: 0, bands: 1 }, ...land.get(gateLand) ?? []], Math.floor(lot / bandGates));
  if (band === undefined) return;
  return { parcel: lot % laneDoors, lane: laneZ(band * bandSpan + Math.floor(lot % bandGates / laneDoors)) };
}

/** The estate that holds a lane. `row` is absent on a shore, where only homes stand. */
export function laneOwner(estates: Iterable<readonly [string, Estate]>, index: number): { id: string; row?: number } | undefined {
  const band = Math.floor(index / bandSpan), lane = index % bandSpan;
  for (const [id, estate] of estates) {
    let chunk = 0;
    for (const run of estate) {
      if (band >= run.band && band < run.band + run.bands)
        return { id, ...(lane && { row: (chunk + band - run.band) * bandLanes + lane - 1 }) };
      chunk += run.bands;
    }
  }
}

export const nestingDepth = (path: string) => path.split('/').length - 1;
/** Height gained by a terrace for each directory level, capped for a walkable ramp. */
export const nestingRise = 0.3;
export const maximumLift = 1.2;
/** Run of the cobbled ramp from the avenue's lip up to a raised terrace. */
export const rampRun = 3.5;
export const terraceLift = (depth: number) => Math.min(maximumLift, Math.max(0, depth) * nestingRise);
