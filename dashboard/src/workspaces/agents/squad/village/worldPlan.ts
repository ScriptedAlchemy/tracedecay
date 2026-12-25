import { bandRows, type Hill } from '../../../../../scripts/bramblewick-index/districts.mjs';
import { retainAssignments } from '../layout.ts';
import { avenueColumn, bandSpan, firstLane, laneSpacing } from './avenue.ts';
import { estateEnd, nextRun, standingClaims, type Estate, type LandClaim } from './landClaims.ts';

// The coast avenue runs inland through bands. Each band is a shore lane and
// eight terraces between two creeks. Side avenues repeat the same nine lanes to
// the east, and the shore lane of each joins it to the avenue before it. The
// first band holds a gate for every project. Behind it, each project owns one
// unbroken block of bands and avenues.
export const bandLanes = bandRows;
export { bandSpan };
const laneDoors = 12;
const bandGates = laneDoors * bandSpan;
const shoreHomes = laneDoors - 1;
export function homeParcel(home: number) {
  return { chunk: Math.floor(home / shoreHomes), parcel: 1 + home % shoreHomes };
}

export type { Estate } from './landClaims.ts';
/** A lane, by its order inland and the avenue it opens from. */
export type Place = { readonly index: number; readonly column: number };
export type LaneSite = { readonly lane: number; readonly column: number };
/**
 * Gates and estates only ever get added. Nothing here depends on which project
 * is active, how many are listed or in what order. There is no replan.
 */
export type RegionTable = {
  readonly gates: ReadonlyMap<string, number>;
  readonly land: ReadonlyMap<string, Estate>;
  /** The host remembers these claims. A project without one has no land yet and does not borrow any. */
  readonly shared?: boolean;
};
const noRegions: RegionTable = { gates: new Map(), land: new Map() };

const coastEnd = (land: Iterable<Estate>) => Math.max(1, ...[...land].map(estateEnd));

/** Give a project enough unbroken land for these terraces, or an annex if it has outgrown its estate. */
export function claimLand(table: RegionTable, id: string, rows: number): RegionTable {
  const held = table.land.get(id) ?? [];
  const run = nextRun(held, rows, coastEnd(table.land.values()));
  return run ? { ...table, land: new Map(table.land).set(id, [...held, run]) } : table;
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
  return { gates, land: new Map([...previous.land].filter(([id]) => gates.has(id))) };
}

/** Lay out the claims a host returned. Every device that reads the same claims gets the same world. */
export function sharedRegions(claims: Iterable<readonly [string, LandClaim]>, refused: readonly string[] = []): RegionTable {
  const standing = standingClaims(claims);
  const gates = new Map([...standing].map(([id, { gate }]) => [id, gate]));
  // The host can fail to return a listed project's place. Give that project a temporary
  // lot at the far end of town, which claims reach last, so its gate can show the error.
  const taken = new Set(gates.values());
  let lot = bandGates - 1;
  for (const id of [...refused].sort()) {
    if (gates.has(id)) continue;
    while (taken.has(lot)) lot--;
    if (lot < 0) break;
    gates.set(id, lot--);
  }
  return { gates, land: new Map([...standing].map(([id, { land }]) => [id, land])), shared: true };
}

function landWidth({ land }: RegionTable) {
  const runs = [...land.values()].flat();
  return (band: number) => runs.find(run => band >= run.band && band < run.band + run.bands)?.width ?? 1;
}

/** A project's land. Without shared claims, an unlisted checkout borrows vacant coast that no project owns. */
export function estateOf(table: RegionTable, id?: string): Estate {
  return id && table.land.get(id) || (table.shared ? [] : [{ band: table.gates.size ? coastEnd(table.land.values()) : 0, bands: 2 ** 32, width: 1 }]);
}

export const laneZ = (index: number) => firstLane + laneSpacing * index;
export const laneIndex = (z: number) => Math.round((z - firstLane) / laneSpacing);
export const placeAt = (x: number, z: number): Place => ({ index: laneIndex(z), column: avenueColumn(x, z) });
/** The cross street that joins a side avenue to the one before it. */
export const crossLane = (lane: number) => laneZ(laneIndex(lane) - laneIndex(lane) % bandSpan);

export function terracePlace(estate: Estate, row: number): Place | undefined {
  let cell = Math.floor(row / bandLanes);
  for (const { band, bands, width } of estate) {
    if (cell < bands * width)
      return { index: (band + Math.floor(cell / width)) * bandSpan + 1 + row % bandLanes, column: cell % width };
    cell -= bands * width;
  }
}
const siteOf = (place: Place | undefined): LaneSite | undefined => place && { lane: laneZ(place.index), column: place.column };
export const terraceLane = (estate: Estate, row: number) => siteOf(terracePlace(estate, row));
/** Homes line the shore lane of each avenue in turn. */
export const shoreLane = (estate: Estate, chunk = 0) => {
  const place = terracePlace(estate, chunk * bandLanes);
  return place && siteOf({ ...place, index: place.index - 1 });
};
/** A gate in the first band, or the free lot on the project's own shore once that is full. */
export function gateLot({ gates, land }: RegionTable, id: string) {
  const lot = gates.get(id);
  if (lot === undefined) return;
  if (lot < bandGates) return { parcel: lot % laneDoors, lane: laneZ(Math.floor(lot / laneDoors)), column: 0 };
  const shore = shoreLane(land.get(id) ?? []);
  return shore && { parcel: 0, ...shore };
}

/** The estate that holds a lane. `row` is absent on a shore, where only homes stand. */
export function laneOwner(estates: Iterable<readonly [string, Estate]>, { index, column }: Place): { id: string; row?: number } | undefined {
  const band = Math.floor(index / bandSpan), lane = index % bandSpan;
  for (const [id, estate] of estates) {
    let cells = 0;
    for (const run of estate) {
      if (band >= run.band && band < run.band + run.bands && column < run.width)
        return { id, ...(lane && { row: (cells + (band - run.band) * run.width + column) * bandLanes + lane - 1 }) };
      cells += run.bands * run.width;
    }
  }
}

/** How far the ground of a block rises, and which hill it belongs to. */
export type Rise = { readonly height: number; readonly hill: string };
export type LandShape = {
  /** How many avenues the plan carries through a band. */
  readonly width: (band: number) => number;
  readonly rise: (band: number, column: number) => Rise | undefined;
  /** Lanes, as `laneKey` writes them, whose street is known but not loaded. */
  readonly awaited?: ReadonlySet<string>;
};
export const laneKey = (column: number, lane: number) => column + ',' + lane;
/** The coast avenue keeps to the valley. A hill's side avenues climb from it. */
export function riseOf(hills: readonly Hill[] | undefined, row: number, column: number) {
  const cell = Math.floor(row / bandLanes);
  return column ? hills?.find(([first, end]) => cell >= first && cell < end)?.[2] ?? 0 : 0;
}
export function landShape(table: RegionTable, hills: ReadonlyMap<string, readonly Hill[]> = new Map()): LandShape {
  const known = new Map<string, Rise | undefined>();
  return {
    width: landWidth(table),
    rise(band, column) {
      const key = band + ',' + column;
      if (!column || known.has(key)) return known.get(key);
      const owner = laneOwner(table.land, { index: band * bandSpan + 1, column });
      const cell = owner && Math.floor(owner.row! / bandLanes);
      const hill = owner && hills.get(owner.id)?.find(([first, end]) => cell! >= first && cell! < end);
      const rise = hill && { height: hill[2], hill: owner.id + ':' + hill[0] };
      known.set(key, rise);
      return rise;
    },
  };
}
