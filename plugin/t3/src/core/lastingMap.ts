import { createHash } from 'node:crypto';
import {
  districtSurvey, lotLimit, parcelLand, squareUnit, streetDoors, type DistrictStreet, type DistrictSurvey, type Hill, type SavedDistrictSurvey,
} from '../../../../dashboard/scripts/bramblewick-index/districts.mjs';

// The lots, streets and hills of one repository in one project. Every worktree
// of that repository reads and extends this one map, so a branch and the
// checkout it merges into show a file at the same door.
//
// Paths are stored as salted digests. The salt is random and belongs to the
// map. A map is a head and three families of parts:
// - `files`: a file's plain lot, or [lot, turn]. The turn orders names that
//   were missing when the map was last saved, longest gone first.
// - `streets`: what a folder's street is, by the folder's name.
// - `ground`: the land itself, in blocks of rows: the runs that belong to a
//   street, lots given up inside one, and runs given up altogether.
//
// The format is permanent. A reader keeps every field it does not know: on the
// map, its checkout, a part, a street and a block, and past the second place of
// a file's entry. The rows of a block and the hills have no room for more. A
// change that an older reader must not write over raises `format` or `layout`.
export const mapFormat = 1;
/** The rules that placed these lots. */
export const mapLayout = 1;
/** Names one map may hold. The planner forgets departed names far earlier. */
const maxNames = 400_000;
/** T3 takes 65,536 bytes for one record. A part is split well before that, so that an edit stays small. */
const recordBytes = 65_000, partBytes = 40_000, maxParts = 1024;
const blockRows = 64;

/** `newer`: another release owns it. `damaged`: it does not add up. `limit`: it outgrew the format. */
type Refusal = 'newer' | 'damaged' | 'limit';
export class MapRefused extends Error {
  readonly reason: Refusal;
  constructor(reason: Refusal) {
    super('The saved map is ' + reason);
    this.reason = reason;
  }
}
const damaged = () => new MapRefused('damaged');
const hash = (text: string) => createHash('sha256').update(text);
const natural = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
type Fields = Readonly<Record<string, unknown>>;
const plain = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);

/** JSON with the fields of every object in code unit order, however a store returns them. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join() + ']';
  if (!plain(value)) return JSON.stringify(value);
  return '{' + Object.keys(value).filter(field => value[field] !== undefined).sort()
    .map(field => JSON.stringify(field) + ':' + canonical(value[field])).join() + '}';
}
const stamped = (text: string) => hash(text).digest('base64url').slice(0, 24);
/** The stamp of a part, or of a head without its own. */
export const stampOf = (value: unknown) => stamped(canonical(value));
/** The name a path is saved under: 96 bits of its salted digest. */
export function nameIn(salt: string) {
  // One survey names every path several times.
  const names = new Map<string, string>();
  return (path: string) => {
    let name = names.get(path);
    if (name === undefined) names.set(path, name = hash(salt + path).digest().toString('base64url', 0, 12));
    return name;
  };
}

/** A file's plain lot, or [lot, turn] and what a later release put behind them. */
type FileEntry = number | readonly [lot: number, turn: number, ...later: unknown[]];
type Street = Omit<DistrictStreet, 'runs' | 'free'>;
type Rows = { runs: readonly [from: number, to: number, street: string]; free: number; freed: readonly [from: number, to: number] };
type Block = { [Field in keyof Rows]?: Rows[Field][] };
type Field = 'files' | 'streets' | 'ground';

const letters = new Map([...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'].map((letter, i) => [letter, i] as const));
// Every name is checked against its `key` first, so it starts with two of these letters.
const byLetters = (name: string) => letters.get(name[0]!)! << 6 | letters.get(name[1]!)!;
const families: Record<Field, { readonly place: (key: string) => number; readonly key: RegExp }> = {
  files: { place: byLetters, key: /^[\w-]{16}$/ },
  streets: { place: byLetters, key: /^[\w-]{16}$/ },
  ground: { place: Number, key: /^(?:0|[1-9]\d{0,8})$/ },
};
const fields = Object.keys(families) as readonly Field[];

type Part<Entry> = {
  entries: Map<string, Entry>;
  /** What a later release saved beside the entries. */
  rest?: Fields | undefined;
  stamp?: string | undefined; value?: Fields; bytes?: number;
};

/** One family of entries in parts of a bounded size, so an edit rewrites only the parts it touches. */
class Entries<Entry> {
  readonly field: Field;
  parts: Part<Entry>[];
  constructor(field: Field, parts: Part<Entry>[] = [{ entries: new Map() }]) {
    this.field = field;
    this.parts = parts;
  }
  /** Always the index of a part, because their number is a power of two. */
  at(key: string) { return families[this.field].place(key) & this.parts.length - 1; }
  get size() { return this.parts.reduce((sum, { entries }) => sum + entries.size, 0); }
  get(key: string) { return this.parts[this.at(key)]!.entries.get(key); }
  * [Symbol.iterator](): Generator<[string, Entry], void> { for (const { entries } of this.parts) yield* entries; }
  draft() { return new Entries(this.field, [...this.parts]); }
  /** A part without a stamp is new. Copy a saved one before its first change. */
  open(key: string): Part<Entry> {
    const index = this.at(key), part = this.parts[index]!;
    return part.stamp === undefined ? part : this.parts[index] = { entries: new Map(part.entries), rest: part.rest };
  }
  set(key: string, entry: Entry) { this.open(key).entries.set(key, entry); }
  delete(key: string) { this.open(key).entries.delete(key); }
  /** Stamp new parts, and split all of them for as long as one is too large. A map never merges them again. */
  settle() {
    while (true) {
      let large = false;
      const parts = this.parts.map(part => {
        if (part.stamp !== undefined) return part;
        const value = { ...part.rest, [this.field]: Object.fromEntries(part.entries) }, text = canonical(value);
        const bytes = Buffer.byteLength(text);
        // Fields that this release does not know go with every half, so splitting never makes them smaller.
        large ||= part.entries.size > 1 && bytes - Buffer.byteLength(canonical(part.rest ?? {})) > partBytes;
        return { ...part, value, bytes, stamp: stamped(text) };
      });
      if (!large || parts.length >= maxParts) {
        this.parts = parts;
        return;
      }
      const old = this.parts;
      this.parts = Array.from({ length: 2 * old.length }, (_, i) => ({ entries: new Map(), rest: old[i & old.length - 1]!.rest }));
      for (const { entries } of old) for (const [key, entry] of entries) this.parts[this.at(key)]!.entries.set(key, entry);
    }
  }
}

const turnOf = (entry: FileEntry) => typeof entry === 'number' ? 0 : entry[1];
const lotOf = (entry: FileEntry) => typeof entry === 'number' ? entry : entry[0];
function withTurn(entry: FileEntry, turn: number): FileEntry {
  const [lot, , ...rest] = typeof entry === 'number' ? [entry] as const : entry;
  return turn || rest.length ? [lot, turn, ...rest] : lot;
}
const slotOf = (parcel: number) => parcelLand(parcel).slot;
const rowOf = (lot: number) => Math.floor(lot / streetDoors);

/** What a map says about the repository it was made for. */
type Owner = { readonly id: string; readonly commits: readonly string[] };
/** The lots, streets and hills of one repository, shared by its worktrees. */
export type LastingMap = {
  readonly layout: number; readonly salt: string;
  /** The place and the Git folder it was last read at. Neither is known of a map that a development build saved. */
  readonly home: string | undefined; readonly checkout: Owner | undefined; readonly members: readonly string[];
  readonly next: number; readonly peak: number; readonly turn: number; readonly hills: readonly Hill[];
  readonly files: Entries<FileEntry>; readonly streets: Entries<Street>; readonly ground: Entries<Block>;
  /** What a later release saved in the head. */
  readonly rest: Fields; readonly stamp: string; readonly head: MapHead;
};

type Content = Omit<LastingMap, 'stamp' | 'head'>;
/** The first record of a map. It names the parts by their stamps. What a saved one claims has to be `checked`. */
export type MapHead = Fields & Readonly<Record<Field, readonly string[]>> & { readonly stamp: string } &
  Omit<Content, Field | 'rest' | 'home' | 'checkout'> & Partial<Pick<Content, 'home' | 'checkout'>>;

const known = new Set(['format', 'layout', 'stamp', 'salt', 'home', 'checkout', 'members', 'next', 'peak', 'turn', 'hills', ...fields]);
/** Some fields of a value, so each of them can be missing. */
const without = <Value extends object>(value: Value | undefined, drop: (field: string) => boolean) =>
  Object.fromEntries(Object.entries(value ?? {}).filter(([field]) => !drop(field))) as Partial<Value>;

const isStamp = (value: unknown) => typeof value === 'string' && /^[\w-]{24}$/.test(value);
/** Why this release may not read, extend or replace a saved head: nothing, `newer` or `damaged`. */
export function problemOf(head: unknown): 'newer' | 'damaged' | undefined {
  if (!plain(head) || !natural(head.format)) return 'damaged';
  if (head.format !== mapFormat || !natural(head.layout) || head.layout > mapLayout) return 'newer';
  return isStamp(head.stamp) ? undefined : 'damaged';
}
function requireReadable(head: unknown): asserts head is MapHead {
  const problem = problemOf(head);
  if (problem) throw new MapRefused(problem);
}

const strings = (value: unknown): value is readonly string[] => Array.isArray(value) && value.every(item => typeof item === 'string');
/** Whether a head says which repository it belongs to. One that does not may belong to any. */
export const namesOwner = (head: unknown): head is MapHead & { readonly checkout: Owner } =>
  plain(head) && typeof head.salt === 'string' && strings(head.members) &&
  plain(head.checkout) && typeof head.checkout.id === 'string' && strings(head.checkout.commits);

/** The street that owns each row. */
function rowsOf(ground: Entries<Block>) {
  const rows = new Map<number, string>();
  for (const [, { runs = [] }] of ground) for (const [from, to, id] of runs) for (let row = from; row < to; row++) {
    if (rows.has(row)) throw damaged();
    rows.set(row, id);
  }
  return rows;
}

/** The types say what a saved file claims to hold. Only this makes them true. */
function checked<Claimed extends Content>(map: Claimed) {
  const { salt, home, checkout, members, next, peak, turn, hills, files, streets, ground } = map;
  if (typeof salt !== 'string' || !salt || !(home === undefined || typeof home === 'string') || !strings(members) ||
      !(checkout === undefined || plain(checkout) && typeof checkout.id === 'string' && strings(checkout.commits)) ||
      ![next, peak, turn].every(natural) || next > 2 ** 26 || !Array.isArray(hills) ||
      !hills.every(hill => Array.isArray(hill) && hill.length === 3 && hill.every(Number.isFinite))) throw damaged();
  const lots = new Set<number>();
  let taken = 0;
  /** Two files on one lot can never be told apart again, now or once a spare lot is used. Nothing may save that. */
  const take = (lot: number) => {
    if (!natural(lot) || lot >= squareUnit) throw damaged();
    lots.add(lot);
    taken++;
  };
  for (const [, entry] of files) {
    if (typeof entry !== 'number' && !Array.isArray(entry) || !natural(turnOf(entry))) throw damaged();
    take(lotOf(entry));
  }
  if (taken > maxNames) throw new MapRefused('limit');
  for (const [, street] of streets) if (!plain(street)) throw damaged();
  const run = (row: Rows['freed'] | Rows['runs'], block: number) => Array.isArray(row) && natural(row[0]) && natural(row[1]) && row[0] < row[1] && row[1] <= next &&
    Math.floor(row[0] / blockRows) === block;
  for (const [key, block] of ground) {
    if (!plain(block)) throw damaged();
    const { runs = [], free = [], freed = [] } = block, index = Number(key);
    if (![runs, free, freed].every(Array.isArray) || !runs.every(row => run(row, index) && streets.get(row[2]) !== undefined) ||
        !freed.every(row => run(row, index))) throw damaged();
    free.forEach(take);
  }
  if (lots.size !== taken) throw damaged();
  const rows = rowsOf(ground);
  for (const [, { free = [] }] of ground) for (const lot of free) if (!rows.has(rowOf(lot))) throw damaged();
  return map;
}

/** Give a map its stamp and its parts. The stamp names exactly this content. */
function sealed(map: Content): LastingMap {
  for (const field of fields) map[field].settle();
  const { salt, home, checkout, members, next, peak, turn, hills, rest } = checked(map);
  const body = { ...rest, format: mapFormat, layout: map.layout, salt, ...(home !== undefined && { home }), ...(checkout && { checkout }),
    members, next, peak, turn, hills,
    ...Object.fromEntries(fields.map(field => [field, map[field].parts.map(part => part.stamp)])) as Record<Field, string[]> };
  const head = { ...body, stamp: stampOf(body) };
  return { ...map, stamp: head.stamp, head };
}

/** Whether T3 takes every record of a map. Only a very large one, or fields of a later release, can outgrow that. */
export const fitsRecords = (map: LastingMap) => Buffer.byteLength(canonical(map.head)) <= recordBytes &&
  fields.every(field => map[field].parts.every(({ bytes = 0 }: Part<unknown>) => bytes <= recordBytes));

/** The stamps of the parts of a head that this release can read. */
export const partsOf = (head: unknown) => [...new Set(fields.flatMap(field => (head as MapHead)[field]))];

/** Read a map from its head and `part`, which returns the saved value behind a stamp. */
export function openMap(head: unknown, part: (stamp: string) => unknown): LastingMap {
  requireReadable(head);
  const { stamp, ...body } = head;
  if (stamp !== stampOf(body)) throw damaged();
  const entriesOf = <Entry>(field: Field) => {
    const stamps = head[field];
    // A power of two, so that a name finds its part.
    if (!Array.isArray(stamps) || !stamps.length || stamps.length & stamps.length - 1 || stamps.length > maxParts) throw damaged();
    const found = new Entries<Entry>(field, stamps.map((stamp: string): Part<Entry> => {
      const value = part(stamp);
      if (!plain(value) || !plain(value[field]) || stampOf(value) !== stamp) throw damaged();
      const { [field]: entries, ...rest } = value;
      return { entries: new Map(Object.entries(entries as Record<string, Entry>)), rest, value, stamp };
    }));
    found.parts.forEach(({ entries }, index) => {
      for (const key of entries.keys()) if (!families[field].key.test(key) || found.at(key) !== index) throw damaged();
    });
    return found;
  };
  const { layout, salt, home, checkout, members, next, peak, turn, hills } = head;
  return checked({ layout, salt, home, checkout, members, next, peak, turn, hills, rest: without(head as Fields, field => known.has(field)),
    files: entriesOf<FileEntry>('files'), streets: entriesOf<Street>('streets'), ground: entriesOf<Block>('ground'), stamp, head });
}

/** What changes in storage when `map` replaces `base`. */
export function changesTo(map: LastingMap, base?: LastingMap) {
  const held = new Set(base ? partsOf(base.head) : []), needed = new Set(partsOf(map.head)), puts = new Map<string, Fields | undefined>();
  // Every part of a finished map has its stamp.
  for (const field of fields) for (const { stamp, value } of map[field].parts) if (!held.has(stamp!)) puts.set(stamp!, value);
  return { base: base?.stamp ?? null, head: map.head, puts: [...puts], drops: [...held].filter(stamp => !needed.has(stamp)) };
}

/** One document with its parts, for a store without a record limit. */
export const packMap = (map: LastingMap) => JSON.stringify({ ...map.head, parts: Object.fromEntries(changesTo(map).puts) });
export function unpackMap(text: string) {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw damaged(); }
  requireReadable(value);
  const { parts, ...head } = value;
  if (!plain(parts)) throw damaged();
  return openMap(head, stamp => Object.hasOwn(parts, stamp) ? parts[stamp] : undefined);
}

/** The saved map as the planner's previous survey. All of it is departed until this census names it. */
function previousOf(map: LastingMap): SavedDistrictSurvey {
  type Closed = Street & { runs?: [number, number][]; free?: number[] };
  const closed = new Map([...map.streets].map(([id, street]): [string, Closed] => [id, { ...street }])), freed: Rows['freed'][] = [], codes = new Map<number, number>();
  for (const { square } of closed.values()) if (square) codes.set(square.row, square.code);
  /** Every door on the row of a square carries the square to the page that shows it. */
  const parcel = (lot: number) => lot + (codes.get(rowOf(lot)) ?? 0) * squareUnit;
  // `checked` found the street of every run, and a run below every free lot.
  const rows = rowsOf(map.ground);
  for (const [, block] of map.ground) {
    for (const [from, to, id] of block.runs ?? []) (closed.get(id)!.runs ??= []).push([from, to]);
    for (const lot of block.free ?? []) (closed.get(rows.get(rowOf(lot))!)!.free ??= []).push(parcel(lot));
    freed.push(...block.freed ?? []);
  }
  for (const { runs } of closed.values()) runs?.sort((a, b) => a[0] - b[0]);
  // Names that left together go by their lots. Unlike a salted name, a lot is the same on every machine.
  const gone = [...map.files].map(([name, entry]) => [name, lotOf(entry), turnOf(entry) || Infinity] as const)
    .sort((a, b) => (a[2] === b[2] ? 0 : a[2] - b[2]) || a[1] - b[1]).map(([name, lot]) => [name, parcel(lot)] as const);
  return { keyed: true, parcels: new Map(), streets: new Map(), gone: new Map(gone), closed,
    hills: map.hills, freed, next: map.next, peak: map.peak };
}

const differs = (a: unknown, b: unknown) => a !== b && (a === undefined || b === undefined || canonical(a) !== canonical(b));
const isLand = (field: string) => field === 'runs' || field === 'free';
const isGround = (field: string) => isLand(field) || field === 'freed';

/** The streets and the ground to save for these lanes, over the entries `before` them. */
function landOf(lanes: ReadonlyMap<string, DistrictStreet>, freed: DistrictSurvey['freed'], before?: Pick<LastingMap, 'streets' | 'ground'>) {
  const streets = (before?.streets ?? new Entries<Street>('streets')).draft(), ground = (before?.ground ?? new Entries<Block>('ground')).draft();
  const blocks = new Map<string, Block>();
  const add = <Field extends keyof Rows>(row: number, field: Field, value: Rows[Field]) => {
    const key = String(Math.floor(row / blockRows)), block: Block = blocks.get(key) ?? {};
    const rows: Rows[Field][] = block[field] ??= [];
    rows.push(value);
    blocks.set(key, block);
  };
  let changed = false;
  const put = <Entry>(entries: Entries<Entry>, key: string, entry?: Entry) => {
    if (!differs(entries.get(key), entry)) return;
    if (entry === undefined) entries.delete(key);
    else entries.set(key, entry);
    changed = true;
  };
  for (const [id, street] of lanes) {
    put(streets, id, without(street, isLand));
    // A run is always its first row and the one past its last.
    for (const [from, to] of (street.runs ?? []) as readonly Rows['freed'][]) add(from, 'runs', [from, to, id]);
    for (const parcel of street.free ?? []) add(rowOf(slotOf(parcel)), 'free', slotOf(parcel));
  }
  for (const [from, to] of freed as readonly Rows['freed'][]) add(from, 'freed', [from, to]);
  for (const [id] of [...streets]) if (!lanes.has(id)) put(streets, id);
  for (const key of new Set([...blocks.keys(), ...Array.from(ground, ([key]) => key)])) {
    const block = { ...without(ground.get(key), isGround), ...blocks.get(key) };
    block.runs?.sort((a, b) => a[0] - b[0]);
    block.freed?.sort((a, b) => a[0] - b[0]);
    block.free?.sort((a, b) => a - b);
    put(ground, key, Object.keys(block).length ? block : undefined);
  }
  return { streets, ground, changed };
}

/** Whether this census has to give up lots, so the caller first learns what other worktrees hold. */
export function mustGiveUp(map: LastingMap, paths: readonly string[], name: (path: string) => string) {
  let arrivals = 0;
  for (const path of paths) if (map.files.get(name(path)) === undefined) arrivals++;
  return map.files.size + arrivals > lotLimit(Math.max(paths.length, map.peak));
}

/**
 * Whether a repository whose history says nothing is still the one of this
 * map: at least three in four files, of the larger side, have the same path. A
 * wrong yes moves nothing, because the two then share a map. A wrong no would
 * move every building.
 */
export function resembles(map: LastingMap, paths: readonly string[], name = nameIn(map.salt)) {
  let standing = 0, common = 0;
  for (const [, entry] of map.files) if (!turnOf(entry)) standing++;
  for (const path of paths) if (map.files.get(name(path)) !== undefined) common++;
  return 4 * common >= 3 * Math.max(standing, paths.length);
}

/**
 * Place a census on the map. Returns the survey to show and the map to save,
 * which is `map` itself when no file, street or hill was added or given up. A
 * checkout that only shows fewer files changes nothing. `owner` is what the map
 * should say about its repository. Left out, that stays as it is.
 */
export function placeOn(map: LastingMap | undefined, paths: readonly string[], { salt, owner, history, held, name = nameIn(map?.salt ?? salt) }: {
  /** The salt of a new map. */
  readonly salt: string;
  readonly owner?: Partial<Pick<LastingMap, 'home' | 'checkout' | 'members'>> | undefined;
  readonly history?: readonly Iterable<string>[] | undefined;
  readonly held?: ((name: string) => boolean) | undefined;
  readonly name?: (path: string) => string;
}): { survey: DistrictSurvey; map: LastingMap } {
  const survey = districtSurvey(paths, {
    ...(map ? { previous: previousOf(map) } : history && { history }), key: name, ...(held && { held }) });
  const files = (map?.files ?? new Entries<FileEntry>('files')).draft();
  let changed = !map;
  const present = new Set<string>();
  for (const [path, parcel] of survey.parcels) {
    const id = name(path), entry = files.get(id), lot = slotOf(parcel);
    present.add(id);
    if (entry === undefined) files.set(id, lot);
    // The planner promises this. A file never leaves its door, so refuse to save anything else.
    else if (lotOf(entry) !== lot) throw damaged();
    else continue;
    changed = true;
  }
  for (const [id, parcel] of survey.gone) if (files.get(id) === undefined) files.set(id, slotOf(parcel));
  if (files.size !== present.size + survey.gone.size) {
    changed = true;
    for (const [id] of [...files]) if (!present.has(id) && !survey.gone.has(id)) files.delete(id);
  }
  const lanes = new Map(survey.closed);
  for (const [prefix, street] of survey.streets) lanes.set(name(prefix), street);
  const { changed: moved, ...land } = landOf(lanes, survey.freed, map);
  const { next, peak, hills } = survey;
  const said = { home: map?.home, checkout: map?.checkout, members: map?.members ?? [], ...owner };
  changed ||= moved || next !== map?.next || peak !== map.peak || differs(hills, map.hills) ||
    (['home', 'checkout', 'members'] as const).some(field => differs(said[field], map[field]));
  if (!changed && map) return { survey, map };
  // Which names are missing is only worth a write along with something else.
  let turn = map?.turn ?? 0;
  // The planner keeps those that left together in the order of their lots. Every name below has an entry by now.
  for (const id of survey.gone.keys()) if (!turnOf(files.get(id)!)) files.set(id, withTurn(files.get(id)!, ++turn));
  for (const id of present) {
    const entry = files.get(id)!;
    if (turnOf(entry)) files.set(id, withTurn(entry, 0));
  }
  return { survey, map: sealed({ rest: {}, salt, ...map, layout: mapLayout, ...said, next, peak, turn, hills, files, ...land }) };
}

/** The same map with other commits to recognise its repository by, which it has to name already. */
export const withCommits = (map: LastingMap, commits: readonly string[]) => differs(commits, map.checkout!.commits)
  ? sealed({ ...map, checkout: { ...map.checkout!, commits } }) : map;

/**
 * The map one checkout saved before maps belonged to a repository. Its salt and
 * so its names carry over, along with the names of files that had left.
 */
export function broughtMap(checkout: string, allocation: string) {
  // As those builds wrote it. `sealed` checks what comes of it.
  type Closed = readonly (readonly [id: string, street: DistrictStreet & { readonly via?: number }])[];
  let saved: readonly [rules: string, next: number, parcels: readonly (readonly [id: string, lot: number])[], streets: Closed, more: {
    readonly gone: readonly (readonly [id: string, lot: number])[]; readonly closed: Closed;
    readonly freed: DistrictSurvey['freed']; readonly peak: number; readonly hills: readonly Hill[];
  }];
  try { saved = JSON.parse(allocation); } catch { return; }
  // Earlier development builds gave folders houses. Their maps are planned once more.
  if (!Array.isArray(saved) || saved[0] !== 'folders-are-neighbourhoods') return;
  const [, next, parcels, streets, { gone, closed, freed, peak, hills }] = saved;
  const short = (id: string) => Buffer.from(id.slice(0, 24), 'hex').toString('base64url');
  const files = new Entries<FileEntry>('files'), lanes = new Map<string, DistrictStreet>();
  let turn = 0;
  for (const [id, lot] of parcels) files.set(short(id), slotOf(lot));
  for (const [id, lot] of gone) files.set(short(id), [slotOf(lot), ++turn]);
  // Those builds kept the gate that a folder of folders shares under a name of its own.
  for (const [id, { via, gate = via, ...street }] of [...closed, ...streets])
    lanes.set(short(id), gate === undefined ? street : { ...street, gate });
  const { changed: _, ...land } = landOf(lanes, freed);
  return sealed({ layout: mapLayout, salt: checkout, home: undefined, checkout: undefined, members: [], next, peak, turn, hills, files, ...land, rest: {} });
}
