import type { RepositorySurvey } from '../model.ts';
import { surveySize } from './coastalDistrict.ts';
import { avenueDistance, avenuePosition } from './streetDistance.ts';
import type { WalkPose } from './walkRoad.ts';
import { laneIndex, laneOwner, terraceLane } from './worldPlan.ts';

/** Streets load within this many inhabited lanes of the walker and stay until they leave the wider band. */
export const reach = 3, retention = 5;
/** Directory pages held at once, over every project. */
export const pageBudget = 24;
/** New directories read for one stretch of road before the walker has to move on. */
export const discoveryBudget = 24;
const addressBudget = 4096;

export type PageAddress = { readonly directory: string; readonly offset: number };
type Span = { low: number; high: number };

const pageKey = ({ directory, offset }: PageAddress) => JSON.stringify([directory, offset]);
const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const depth = (directory: string) => directory ? directory.split('/').length : 0;
const byAddress = (a: PageAddress, b: PageAddress) => depth(a.directory) - depth(b.directory) ||
  order(a.directory + '/', b.directory + '/') || a.offset - b.offset;

/** The census lots of a page. Readers without a census have no permanent address to stream. */
export function pageRows({ entries }: Pick<RepositorySurvey, 'entries'>) {
  const rows = new Set<number>();
  for (const { parcel } of entries) {
    if (parcel === undefined || !Number.isSafeInteger(parcel) || parcel < 0) return;
    rows.add(Math.floor(parcel / surveySize));
  }
  return rows;
}

export function rowDistance(slot: number, rows: Iterable<number>, centre: number) {
  let nearest = Infinity;
  for (const row of rows) nearest = Math.min(nearest, Math.abs(laneIndex(terraceLane(slot, row)) - centre));
  return nearest;
}

/** The lane a walker stands beside, or -1 on the civic quay. */
export function walkerLane(pose: WalkPose, site?: { lane: number }) {
  if (!site) return -1;
  const distance = pose.distance * 16;
  return Math.max(-1, laneIndex(distance < avenueDistance(site.lane) ? avenuePosition(distance) : site.lane));
}

/**
 * The terraces of each project around a lane. Land known to be empty does not
 * count, so a gap between two bands can never hide the next street.
 * `extent` is the last row a project can occupy: Infinity while pages remain unread.
 */
export function rowsNear(centre: number, distance: number, extent: (slot: number) => number, slots: Iterable<number>) {
  const spans = new Map<number, Span>();
  let end = -1;
  for (const slot of slots) {
    const last = extent(slot);
    if (last >= 0) end = last === Infinity ? Infinity : Math.max(end, laneIndex(terraceLane(slot, last)));
    if (end === Infinity) break;
  }
  function scan(from: number, step: 1 | -1) {
    let left = distance;
    for (let index = from; index >= 0 && index <= end && left > 0; index += step) {
      const owner = laneOwner(index);
      if (owner?.row === undefined || owner.row > extent(owner.slot)) continue;
      left--;
      const span = spans.get(owner.slot);
      spans.set(owner.slot, { low: Math.min(span?.low ?? owner.row, owner.row), high: Math.max(span?.high ?? owner.row, owner.row) });
    }
  }
  scan(Math.max(0, centre), 1);
  scan(Math.min(end, centre - 1), -1);
  return spans;
}

// A street page says which terraces it occupies, but no reader can say which
// directory owns a terrace. Remember where visited pages stand and which
// directories they name. The census lays directories out in this same
// breadth-first order, so discovery meets the terrace ahead of the walker.
export function streetIndex() {
  const pages = new Map<string, PageAddress & { rows: ReadonlySet<number> }>();
  const frontier = new Map<string, PageAddress>([[pageKey({ directory: '', offset: 0 }), { directory: '', offset: 0 }]]);
  function expect(address: PageAddress) {
    const key = pageKey(address);
    if (!pages.has(key) && pages.size + frontier.size < addressBudget) frontier.set(key, address);
  }
  return {
    record(address: PageAddress, survey: RepositorySurvey, rows: ReadonlySet<number>) {
      const key = pageKey(address);
      frontier.delete(key);
      pages.set(key, { ...address, rows });
      const next = address.offset + survey.entries.length;
      if (survey.entries.length && next < survey.total) expect({ directory: address.directory, offset: next });
      for (const entry of survey.entries) if (entry.folder) expect({ directory: entry.path, offset: 0 });
    },
    /** The last terrace this project can occupy, or Infinity while some of its pages are unread. */
    get extent() {
      if (frontier.size) return Infinity;
      return Math.max(-1, ...[...pages.values()].flatMap(({ rows }) => [...rows]));
    },
    near({ low, high }: Span) {
      return [...pages.values()].filter(({ rows }) => [...rows].some(row => row >= low && row <= high));
    },
    /** The next unread page that could stand on these terraces. */
    unread(span: Span): PageAddress | undefined {
      const { low, high } = span;
      for (const { directory } of this.near(span)) {
        const next = [...frontier.values()].find(page => page.directory === directory && page.offset > 0);
        if (!next) continue;
        const last = [...pages.values()].filter(page => page.directory === directory)
          .reduce((a, b) => a.offset > b.offset ? a : b);
        if (Math.min(...last.rows) <= high) return next;
      }
      const settled = new Set([...pages.values()].flatMap(({ rows }) => [...rows]));
      let target = low;
      while (target <= high && settled.has(target)) target++;
      if (target > high) return;
      // Terraces follow directory order, so pages already read bracket the
      // target. Halve the gap to reach a distant terrace in a few reads.
      const known = [...pages.values()].sort(byAddress);
      const below = known.filter(({ rows }) => rows.size && Math.max(...rows) < target).at(-1);
      const above = known.find(page => page.rows.size && Math.min(...page.rows) > target && (!below || byAddress(page, below) > 0));
      const ahead = [...frontier.values()].sort(byAddress);
      const between = ahead.filter(page => (!below || byAddress(page, below) > 0) && (!above || byAddress(page, above) < 0));
      if (!between.length) return ahead[0]; // Later growth can stand out of order.
      return between[below?.rows.has(target - 1) || !below ? 0 : Math.floor((between.length - 1) / 2)];
    },
  };
}
