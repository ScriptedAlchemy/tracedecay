import { parcelLand } from '../../../../../scripts/bramblewick-index/districts.mjs';
import type { RepositorySurvey } from '../model.ts';
import { surveySize } from './coastalDistrict.ts';
import { avenueDistance, avenuePosition } from './streetDistance.ts';
import type { WalkPose } from './walkRoad.ts';
import { bandSpan, censusRows, laneIndex, laneOwner, terraceLane, type Estate } from './worldPlan.ts';

/** Streets load within this many inhabited lanes of the walker and stay until they leave the wider band. */
export const reach = 3, retention = 5;
/** Directory pages held at once, over every project. */
export const pageBudget = 24;
/** New directories read for one stretch of road before the walker has to move on. */
export const discoveryBudget = 24;
/** The share of that budget one read out of order uses. */
export const guessCost = 6;
const addressBudget = 4096;

export type PageAddress = { readonly directory: string; readonly offset: number };
type Span = { low: number; high: number };

const pageKey = ({ directory, offset }: PageAddress) => JSON.stringify([directory, offset]);
const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const prefix = ({ directory }: PageAddress) => directory && directory + '/';
const byAddress = (a: PageAddress, b: PageAddress) => order(prefix(a), prefix(b)) || a.offset - b.offset;

/** The census lots of a page. Readers without a census have no permanent address to stream. */
export function pageRows({ entries }: Pick<RepositorySurvey, 'entries'>) {
  const rows = new Set<number>();
  for (const { parcel } of entries) {
    if (parcel === undefined || !Number.isSafeInteger(parcel) || parcel < 0) return;
    rows.add(Math.floor(parcelLand(parcel).slot / surveySize));
  }
  return rows;
}

/** The terraces a project must own before this page can stand on its land. */
export function landNeeded({ directory }: PageAddress, survey: RepositorySurvey, first: number) {
  return Math.max(directory ? 0 : censusRows(survey.count), Math.ceil((first + survey.entries.length) / surveySize),
    ...[...pageRows(survey) ?? []].map(row => row + 1));
}

export function rowDistance(estate: Estate, rows: Iterable<number>, centre: number) {
  let nearest = Infinity;
  for (const row of rows) {
    const lane = terraceLane(estate, row);
    if (lane !== undefined) nearest = Math.min(nearest, Math.abs(laneIndex(lane) - centre));
  }
  return nearest;
}

/** The lane a walker stands beside, or -1 on the civic quay. */
export function walkerLane(pose: WalkPose, site?: { lane: number }) {
  if (!site) return -1;
  const distance = pose.distance * 16;
  return Math.max(-1, laneIndex(distance < avenueDistance(site.lane) ? avenuePosition(distance) : site.lane));
}

/**
 * The terraces of each project around a lane. Land without a street does not
 * count, so spare rows at the end of an estate never hide the next project.
 */
export function rowsNear(centre: number, distance: number, estates: ReadonlyMap<string, Estate>,
  inhabited: (id: string, row: number) => boolean) {
  const spans = new Map<string, Span>();
  // A borrowed estate has no far edge. Stop well past any gap between streets.
  const end = Math.min(centre + 2 ** 16, Math.max(0, ...[...estates.values()].flat().map(({ band, bands }) => (band + bands) * bandSpan)));
  function scan(from: number, step: 1 | -1) {
    let left = distance;
    for (let index = from; index >= 0 && index < end && left > 0; index += step) {
      const owner = laneOwner(estates, index);
      if (owner?.row === undefined || !inhabited(owner.id, owner.row)) continue;
      left--;
      const span = spans.get(owner.id);
      spans.set(owner.id, { low: Math.min(span?.low ?? owner.row, owner.row), high: Math.max(span?.high ?? owner.row, owner.row) });
    }
  }
  scan(Math.max(0, centre), 1);
  scan(Math.min(end, centre) - 1, -1);
  return spans;
}

// A street page says which terraces it occupies, but no reader can say which
// directory owns a terrace. Remember where visited pages stand and which
// directories they name. A package lays its folders out in this same
// depth-first order, so the pages already read point to the terrace ahead.
export function streetIndex() {
  const pages = new Map<string, PageAddress & { rows: ReadonlySet<number> }>();
  const frontier = new Map<string, PageAddress>([[pageKey({ directory: '', offset: 0 }), { directory: '', offset: 0 }]]);
  let settled: Set<number> | undefined;
  function expect(address: PageAddress) {
    const key = pageKey(address);
    if (!pages.has(key) && pages.size + frontier.size < addressBudget) frontier.set(key, address);
  }
  return {
    record(address: PageAddress, survey: RepositorySurvey, rows: ReadonlySet<number>) {
      const key = pageKey(address);
      frontier.delete(key);
      pages.set(key, { ...address, rows });
      settled = undefined;
      const next = address.offset + survey.entries.length;
      if (survey.entries.length && next < survey.total) expect({ directory: address.directory, offset: next });
      for (const entry of survey.entries) if (entry.folder) expect({ directory: entry.path, offset: 0 });
    },
    settled: (row: number) => (settled ??= new Set([...pages.values()].flatMap(({ rows }) => [...rows]))).has(row),
    get complete() { return !frontier.size; },
    near({ low, high }: Span) {
      return [...pages.values()].filter(({ rows }) => [...rows].some(row => row >= low && row <= high));
    },
    /** The next unread page that could stand on these terraces. */
    unread(span: Span): PageAddress & { guess: boolean } | undefined {
      const { low, high } = span;
      for (const { directory } of this.near(span)) {
        const next = [...frontier.values()].find(page => page.directory === directory && page.offset > 0);
        if (!next) continue;
        const last = [...pages.values()].filter(page => page.directory === directory)
          .reduce((a, b) => a.offset > b.offset ? a : b);
        if (Math.min(...last.rows) <= high) return { ...next, guess: false };
      }
      const known = [...pages.values()].filter(({ rows }) => rows.size).sort(byAddress);
      const ahead = [...frontier.values()].sort(byAddress);
      let unexplained = false;
      for (let target = low; target <= high; target++) {
        if (this.settled(target)) continue;
        // Pages already read bracket the target. Halve the gap to reach a
        // distant terrace in a few reads. An empty gap is spare land.
        const below = known.filter(({ rows }) => Math.max(...rows) < target).at(-1);
        const above = known.find(page => Math.min(...page.rows) > target && (!below || byAddress(page, below) > 0));
        const between = ahead.filter(page => (!below || byAddress(page, below) > 0) && (!above || byAddress(page, above) < 0));
        if (between.length)
          return { ...between[below?.rows.has(target - 1) || !below ? 0 : Math.floor((between.length - 1) / 2)]!, guess: false };
        unexplained = true;
      }
      // Nested packages and later growth stand out of order.
      return unexplained && ahead[0] ? { ...ahead[0], guess: true } : undefined;
    },
  };
}
