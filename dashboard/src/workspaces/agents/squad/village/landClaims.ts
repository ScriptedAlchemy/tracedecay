import { bandRows } from '../../../../../scripts/bramblewick-index/districts.mjs';
import { avenuePitch, laneSpacing } from './avenue.ts';

// Where each project stands. A claim names bands of the coast, never another
// project. The host that remembers claims and the world that draws them share
// these rules, so every device lays out the same map.

/** Consecutive bands, each `width` avenues wide. Terraces fill one avenue of a band, then the next. */
export type Run = {
  readonly band: number; readonly bands: number; readonly width: number;
  /** The rules that shape this land: its bends, hills and avenues. Land without one was claimed under the first. */
  readonly layout?: number;
};
/** New land follows these rules. Land that is claimed keeps its own. */
export const layout = 1;
export type Estate = readonly Run[];
export type LandClaim = {
  readonly gate: number;
  /** Empty until the project's files can first be counted. Its gate stands before that. */
  readonly land: Estate;
  /** When the place was settled. The earlier claim keeps any land two of them name. */
  readonly settled: number;
};
/** The first gate and band that no claim has ever used, including claims of projects no longer listed. */
type CoastMark = { readonly gate: number; readonly band: number };

const cellsIn = (estate: Estate) => estate.reduce((sum, { bands, width }) => sum + bands * width, 0);
export const landRows = (estate: Estate) => cellsIn(estate) * bandRows;
export const estateEnd = (estate: Estate) => Math.max(1, ...estate.map(({ band, bands }) => band + bands));

// Doors reach each other along the cross street of their band, so the longest
// walk is about two widths and one depth. This shape keeps that walk shortest,
// and it grows with the square root of the project.
const blockShape = Math.sqrt(laneSpacing * (bandRows + 1) / (2 * avenuePitch));

/** The land to add so an estate holds this many terraces, or nothing if it already does. */
export function nextRun(held: Estate, rows: number, band: number): Run | undefined {
  const owned = cellsIn(held), missing = Math.ceil(rows / bandRows) - owned;
  if (missing <= 0) return;
  const cells = Math.max(missing, Math.ceil(owned / 4));
  const width = Math.max(1, Math.round(blockShape * Math.sqrt(cells)));
  return { band, bands: Math.ceil(cells / width), width, layout };
}

/** Terraces to claim for a checkout with this many files. Surveyed repositories need 0.15 to 0.7 per file. */
export function censusRows(files: number) {
  const rows = Math.ceil(files * .27);
  return rows + Math.min(rows, 24) + bandRows;
}

const natural = (value: number) => Number.isSafeInteger(value) && value >= 0;
const validRun = ({ band, bands, width, layout = 1 }: Run) =>
  natural(layout) && layout > 0 && natural(band) && band > 0 && natural(bands) && bands > 0 && natural(width) && width > 0;
const overlap = (a: Run, b: Run) => a.band < b.band + b.bands && b.band < a.band + a.bands;
const conflict = (a: LandClaim, b: LandClaim) =>
  a.gate === b.gate || a.land.some(run => b.land.some(other => overlap(run, other)));
export const validClaim = ({ gate, land }: LandClaim) => natural(gate) && land.every(validRun) &&
  !land.some((run, i) => land.slice(0, i).some(other => overlap(run, other)));

/** The claims that stand. When two of them conflict, the earlier one keeps its land. */
export function standingClaims(claims: Iterable<readonly [string, LandClaim]>) {
  const standing = new Map<string, LandClaim>();
  const order = [...claims].filter(([, claim]) => validClaim(claim))
    .sort(([a, x], [b, y]) => x.settled - y.settled || (a < b ? -1 : a > b ? 1 : 0));
  for (const [id, claim] of order)
    if (![...standing.values()].some(other => conflict(other, claim))) standing.set(id, claim);
  return standing;
}

/** Growth past the first estate stops here, however often a page asks for more. */
const maximumGrowth = 8;

/**
 * A checkout inside a project has land of its own but no gate on the quay: its
 * entrance stands on its first shore. These numbers lie past every quay lot and
 * follow the band, which no other claim holds.
 */
const innerGates = 2 ** 20;
/** The first gate and band after this claim. */
export const claimMark = ({ gate, land }: LandClaim): CoastMark =>
  ({ gate: gate < innerGates ? gate + 1 : 0, band: estateEnd(land) });

/** One coast, in the process that serves every project of an environment. */
export function landCoast() {
  // A claim that has to give way is remembered. A third one can arrive and clear its land again.
  const known = new Map<string, LandClaim>();
  let claims = new Map<string, LandClaim>();
  let mark: CoastMark = { gate: 0, band: 1 };
  function reserve(next: CoastMark) {
    mark = { gate: Math.max(mark.gate, next.gate), band: Math.max(mark.band, next.band) };
  }
  return {
    get mark() { return mark; },
    get: (id: string) => claims.get(id),
    /** Restore a remembered claim, and land that claims out of sight still hold. */
    adopt(id: string, claim: LandClaim | undefined, remembered?: CoastMark) {
      if (remembered && natural(remembered.gate) && natural(remembered.band)) reserve(remembered);
      if (!claim || !validClaim(claim)) return;
      reserve(claimMark(claim));
      claims = standingClaims(known.set(id, claim));
    },
    /** The claim a project should hold for this census. `more` adds an annex when a page did not fit. */
    propose(id: string, files: number | undefined, now: number, more = false, inner = false): LandClaim {
      const held = claims.get(id);
      if (files === undefined) return held ?? { gate: mark.gate, land: [], settled: now };
      const enough = censusRows(files), owned = landRows(held?.land ?? []);
      const rows = more && held && owned < enough * maximumGrowth ? Math.max(enough, owned + 1) : enough;
      const run = nextRun(held?.land ?? [], rows, mark.band);
      if (held) return run ? { ...held, land: [...held.land, run] } : held;
      return { gate: inner ? innerGates + mark.band : mark.gate, land: [run!], settled: now };
    },
  };
}
