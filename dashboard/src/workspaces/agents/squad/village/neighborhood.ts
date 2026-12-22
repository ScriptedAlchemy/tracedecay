import { parcelLand } from '../../../../../scripts/bramblewick-index/districts.mjs';
import type { RepositorySurvey } from '../model.ts';
import { surveySize } from './coastalDistrict.ts';
import { avenuePitch, laneSpacing } from './avenue.ts';
import { censusRows } from './landClaims.ts';
import { bandLanes, bandSpan, terracePlace, type Estate, type Place } from './worldPlan.ts';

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

/** Lanes walked between two places. Another avenue is reached along the cross street of its band. */
function laneDistance(a: Place, b: Place) {
  const inland = a.index % bandSpan, other = b.index % bandSpan;
  if (a.column === b.column && a.index - inland === b.index - other) return Math.abs(inland - other);
  const across = avenuePitch / laneSpacing;
  if (a.index - inland === b.index - other) return inland + other + Math.abs(a.column - b.column) * across;
  return Math.abs((a.column ? a.index - inland : a.index) - (b.column ? b.index - other : b.index)) +
    (a.column && inland + a.column * across) + (b.column && other + b.column * across);
}

export function rowDistance(estate: Estate, rows: Iterable<number>, centre: Place) {
  let nearest = Infinity;
  for (const row of rows) {
    const place = terracePlace(estate, row);
    if (place) nearest = Math.min(nearest, laneDistance(place, centre));
  }
  return nearest;
}

/** The civic quay, before the first lane. */
export const quayPlace: Place = { index: -1, column: 0 };

/**
 * The terraces of each project around a place, in the order their doors follow
 * one another. Land without a street does not count, so spare rows at the end
 * of an estate never hide the next project.
 */
export function rowsNear(centre: Place, distance: number, estates: ReadonlyMap<string, Estate>,
  inhabited: (id: string, row: number) => boolean) {
  const spans = new Map<string, Span>();
  const blocks = [...estates].flatMap(([id, estate]) => {
    let first = 0;
    return estate.map(run => {
      const block = { id, run, first, rows: run.bands * run.width * bandLanes };
      first += block.rows;
      return block;
    });
  }).sort((a, b) => a.run.band - b.run.band);
  const band = Math.floor(Math.max(0, centre.index) / bandSpan), lane = Math.max(0, centre.index) % bandSpan;
  let at = blocks.findIndex(({ run }) => band < run.band + run.bands);
  if (at < 0) at = blocks.length;
  const here = blocks[at]?.run;
  const from = here && band >= here.band
    ? ((band - here.band) * here.width + Math.min(centre.column, here.width - 1)) * bandLanes + Math.max(0, lane - 1) : 0;
  function scan(step: 1 | -1) {
    let left = distance, seen = 0;
    for (let i = step > 0 ? at : from > 0 ? at : at - 1; i >= 0 && i < blocks.length && left > 0; i += step) {
      const { id, first, rows } = blocks[i]!;
      // A borrowed estate has no upper limit. Stop well past any gap between streets.
      for (let row = i === at ? step > 0 ? from : from - 1 : step > 0 ? 0 : rows - 1;
        row >= 0 && row < rows && left > 0 && seen < 2 ** 16; row += step, seen++) {
        const own = first + row;
        if (!inhabited(id, own)) continue;
        left--;
        const span = spans.get(id);
        spans.set(id, { low: Math.min(span?.low ?? own, own), high: Math.max(span?.high ?? own, own) });
      }
    }
  }
  scan(1);
  scan(-1);
  return spans;
}

// A street page says which terraces it occupies, but no reader can say which
// directory owns a terrace. Remember where visited pages stand and which
// directories they name. A package lays its folders out in this same
// depth-first order, so the pages already read point to the terrace ahead.
export function streetIndex() {
  const pages = new Map<string, PageAddress & { rows: ReadonlySet<number> }>();
  const frontier = new Map<string, PageAddress>();
  let settled: Set<number> | undefined;
  function expect(address: PageAddress) {
    const key = pageKey(address);
    if (!pages.has(key) && pages.size + frontier.size < addressBudget) frontier.set(key, address);
  }
  expect({ directory: '', offset: 0 });
  return {
    record(address: PageAddress, survey: RepositorySurvey, rows: ReadonlySet<number>) {
      const key = pageKey(address);
      frontier.delete(key);
      pages.set(key, { ...address, rows });
      settled = undefined;
      const next = address.offset + survey.entries.length;
      if (survey.entries.length && next < survey.total) expect({ directory: address.directory, offset: next });
      // The streets behind another repository's entrance are read through that repository.
      for (const entry of survey.entries) if (entry.folder && !entry.repository) expect({ directory: entry.path, offset: 0 });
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
