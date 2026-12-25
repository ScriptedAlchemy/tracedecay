import { parcelLand } from '../../../../../scripts/bramblewick-index/districts.mjs';
import type { Entrance, RepositorySurvey } from '../model.ts';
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

/**
 * The census lots of a page, and its folder's gate on the first one. A subfolder stands on its own
 * page's rows. Readers without a census have no permanent address to stream.
 */
export function pageRows({ entries, neighbourhood }: Pick<RepositorySurvey, 'entries' | 'neighbourhood'>, offset = 0) {
  const rows = new Set<number>(neighbourhood && !offset ? [neighbourhood.row] : []);
  for (const { parcel, entrance } of entries) {
    if (entrance) continue;
    if (parcel === undefined || !Number.isSafeInteger(parcel) || parcel < 0) return;
    rows.add(Math.floor(parcelLand(parcel).slot / surveySize));
  }
  return rows;
}

/** The terraces a project must own before this page can stand on its land. */
export function landNeeded({ directory, offset }: PageAddress, survey: RepositorySurvey, first: number) {
  const rows = pageRows(survey, offset);
  return Math.max(directory ? 0 : censusRows(survey.count), rows ? 0 : Math.ceil((first + survey.entries.length) / surveySize),
    ...[...rows ?? [], ...known(survey).map(({ row }) => row)].map(row => row + 1));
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

/** Every street a page names: its subfolders, the ones its gate points to, and those before and after it. */
function known({ entries, neighbourhood }: Pick<RepositorySurvey, 'entries' | 'neighbourhood'>): Entrance[] {
  const { ways = [], previous, next } = neighbourhood ?? {};
  return [...entries, ...ways].flatMap(({ entrance }) => entrance ?? []).concat(previous ?? [], next ?? []);
}

/** Terraces beyond a page that hold a street: the rest of its folder on either side, and every street it names. */
export function awaitedRows(survey: RepositorySurvey, offset: number, rows: ReadonlySet<number>) {
  const waiting = new Set(known(survey).map(({ row }) => row));
  if (rows.size && offset) waiting.add(Math.min(...rows) - 1);
  if (rows.size && offset + survey.entries.length < survey.total) waiting.add(Math.max(...rows) + 1);
  return [...waiting].filter(row => row >= 0 && !rows.has(row));
}

// A page says which terraces it occupies and which streets begin near it, each
// with its first terrace. Remember both. The street that begins last before a
// terrace owns it, or an annex does, which only reading on can tell.
export function streetIndex() {
  type Page = PageAddress & { rows: ReadonlySet<number> };
  const pages = new Map<string, Page>();
  // `folders` marks a directory listing that goes on with more subfolders.
  const frontier = new Map<string, PageAddress & { row: number; folders?: boolean }>();
  let settled: Set<number> | undefined;
  function expect(address: PageAddress, row: number, folders = false) {
    const key = pageKey(address);
    if (!pages.has(key) && pages.size + frontier.size < addressBudget) frontier.set(key, { ...address, row, folders });
  }
  expect({ directory: '', offset: 0 }, 0);
  /** Where a street goes on past the pages already read, while those still hold files. */
  function onward(directory: string) {
    const next = [...frontier.values()].find(page => page.directory === directory && page.offset > 0);
    const last = next && [...pages.values()].filter(page => page.directory === directory).reduce((a, b) => a.offset > b.offset ? a : b);
    return last?.rows.size ? { next: next!, reached: Math.max(...last.rows) } : undefined;
  }
  return {
    record(address: PageAddress, survey: RepositorySurvey, rows: ReadonlySet<number>) {
      const key = pageKey(address);
      frontier.delete(key);
      pages.set(key, { ...address, rows });
      settled = undefined;
      const next = address.offset + survey.entries.length;
      const start = survey.neighbourhood?.row ?? survey.entrance?.row ?? Math.min(...rows, Infinity);
      if (survey.entries.length && next < survey.total) expect({ directory: address.directory, offset: next }, start,
        !!survey.entries.at(-1)!.entrance);
      for (const { path, row } of known(survey)) expect({ directory: path, offset: 0 }, row);
    },
    settled: (row: number) => (settled ??= new Set([...pages.values()].flatMap(({ rows }) => [...rows]))).has(row),
    /** Whether anyone lives on a terrace: a street that was read, or one that another street names. */
    inhabited(row: number) {
      return this.settled(row) || [...frontier.values()].some(page => !page.offset && page.row === row);
    },
    get complete() { return !frontier.size; },
    near({ low, high }: Span) {
      return [...pages.values()].filter(({ rows }) => [...rows].some(row => row >= low && row <= high));
    },
    /** The next unread page that could stand on these terraces. */
    unread(span: Span): PageAddress & { guess: boolean } | undefined {
      const { low, high } = span;
      const page = ({ directory, offset }: PageAddress, guess = false) => ({ directory, offset, guess });
      for (const { directory } of this.near(span)) {
        const more = onward(directory);
        if (more && more.reached <= high) return page(more.next);
      }
      const read = [...pages.values()].filter(({ offset, rows }) => !offset && rows.size)
        .map(({ directory, rows }) => ({ directory, row: Math.min(...rows) }));
      const gates = [...frontier.values()].filter(({ offset }) => !offset);
      let unexplained = false;
      for (let target = low; target <= high; target++) {
        if (this.settled(target)) continue;
        const last = <R extends { row: number }>(rows: readonly R[]) =>
          rows.reduce<R | undefined>((best, item) => item.row <= target && !(best && best.row >= item.row) ? item : best, undefined);
        const ahead = last(gates), owner = last(read);
        // After a long jump the rest of a folder list leads there sooner than street after street.
        const list = last([...frontier.values()].filter(({ folders }) => folders));
        if (list && target - Math.max(ahead?.row ?? -Infinity, owner?.row ?? -Infinity) > bandLanes) return page(list);
        if (ahead && !(owner && owner.row >= ahead.row)) return page(ahead);
        const more = owner && onward(owner.directory);
        if (more && more.reached < target) return page(more.next);
        unexplained = true;
      }
      // Spare land, or an annex of a street that is still to be read.
      const first = [...frontier.values()].sort((a, b) => a.row - b.row || a.offset - b.offset)[0];
      return unexplained && first ? page(first, true) : undefined;
    },
  };
}
