import { createHash } from 'node:crypto';
import { districtSurvey, lotLimit, parcelLand } from '../../../../dashboard/scripts/bramblewick-index/districts.mjs';

// The lots, streets and hills of one repository in one project. Every worktree
// of that repository reads and extends this one map, so a branch and the
// checkout it merges into show a file at the same door.
//
// Paths are stored as salted digests. The salt belongs to the map, never to a
// checkout. A file's entry is its lot, or [lot, turn]: the turn orders names
// that were missing when the map was last saved, longest gone first.
//
// The format is permanent. A reader keeps every field it does not know: on the
// map, on a part, on a street, and past the second place of a file's entry. A
// change that an older reader must not write over raises `format` or `layout`.
export const mapFormat = 1;
/** The rules that placed these lots. */
export const mapLayout = 1;
/** Names one map may hold. The planner forgets departed names far earlier. */
const maxNames = 400_000;
const namesPerPart = 512, maxParts = 1024;

export class MapRefused extends Error {
  /** `newer`: another release owns it. `damaged`: it does not add up. `limit`: it outgrew the format. */
  constructor(reason) {
    super('The saved map is ' + reason);
    this.reason = reason;
  }
}
const damaged = () => new MapRefused('damaged');
const hash = text => createHash('sha256').update(text);
export const stampOf = value => hash(JSON.stringify(value)).digest('base64url').slice(0, 24);
/** The name a path is saved under: 96 bits of its salted digest. */
export function nameIn(salt) {
  // One survey names every path several times.
  const names = new Map();
  return path => {
    let name = names.get(path);
    if (name === undefined) names.set(path, name = hash(salt + path).digest().toString('base64url', 0, 12));
    return name;
  };
}

const natural = value => Number.isSafeInteger(value) && value >= 0;
const plain = value => typeof value === 'object' && value !== null && !Array.isArray(value);
const letters = new Map([...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'].map((letter, i) => [letter, i]));

/** Names in evenly filled parts, so an edit rewrites only the parts it touches. */
class Names {
  constructor(parts = [{ entries: new Map() }]) {
    this.parts = parts;
  }
  at(name) {
    return (letters.get(name[0]) << 6 | letters.get(name[1])) & this.parts.length - 1;
  }
  get size() { return this.parts.reduce((sum, { entries }) => sum + entries.size, 0); }
  get(name) { return this.parts[this.at(name)].entries.get(name); }
  * [Symbol.iterator]() { for (const { entries } of this.parts) yield* entries; }
  draft() { return new Names([...this.parts]); }
  /** A part without a stamp is new. Copy a saved one before its first change. */
  open(name) {
    const index = this.at(name), part = this.parts[index];
    return part.stamp === undefined ? part : this.parts[index] = { entries: new Map(part.entries), rest: part.rest };
  }
  set(name, entry) { this.open(name).entries.set(name, entry); }
  delete(name) { this.open(name).entries.delete(name); }
  /** Split the parts once they are full. A map never merges them again. */
  settle(field) {
    let count = this.parts.length;
    while (this.size > count * namesPerPart && count < maxParts) count *= 2;
    if (count !== this.parts.length) {
      const old = this.parts;
      // Fields that this release does not know go with every half of their part.
      this.parts = Array.from({ length: count }, (_, i) => ({ entries: new Map(), rest: old[i & old.length - 1].rest }));
      for (const { entries } of old) for (const [name, entry] of entries) this.parts[this.at(name)].entries.set(name, entry);
    }
    this.parts = this.parts.map(part => {
      if (part.stamp !== undefined) return part;
      const value = { ...part.rest, [field]: Object.fromEntries([...part.entries].sort(([a], [b]) => a < b ? -1 : 1)) };
      return { ...part, value, stamp: stampOf(value) };
    });
  }
}

const turnOf = entry => typeof entry === 'number' ? 0 : entry[1];
const lotOf = entry => typeof entry === 'number' ? entry : entry[0];
function withTurn(entry, turn) {
  const [lot, , ...rest] = typeof entry === 'number' ? [entry] : entry;
  return turn || rest.length ? [lot, turn, ...rest] : lot;
}

const known = ['format', 'layout', 'stamp', 'salt', 'home', 'checkout', 'members', 'next', 'peak', 'turn', 'hills', 'freed', 'files', 'streets'];
const unknownIn = head => Object.fromEntries(Object.entries(head).filter(([field]) => !known.includes(field)));

/** Fail unless this release may read, extend and replace the record. */
export function requireReadable(head) {
  if (!plain(head) || !natural(head.format)) throw damaged();
  if (head.format !== mapFormat || !natural(head.layout) || head.layout > mapLayout) throw new MapRefused('newer');
}

function checked(map) {
  const slots = new Set();
  let names = 0;
  for (const [name, entry] of map.files) {
    const lot = lotOf(entry);
    if (!/^[\w-]{16}$/.test(name) || !natural(lot) || !natural(turnOf(entry))) throw damaged();
    // Two files on one lot can never be told apart again. Nothing may save that.
    slots.add(parcelLand(lot).slot);
    names++;
  }
  if (slots.size !== names) throw damaged();
  for (const [name, street] of map.streets) if (!/^[\w-]{16}$/.test(name) || !plain(street)) throw damaged();
  const runs = rows => Array.isArray(rows) && rows.every(row => Array.isArray(row) && row.length >= 2);
  if (typeof map.salt !== 'string' || !map.salt || !Array.isArray(map.members) || ![map.next, map.peak, map.turn].every(natural) ||
      !runs(map.hills) || !runs(map.freed)) throw damaged();
  if (names > maxNames) throw new MapRefused('limit');
  return map;
}

/** Give a map its stamp and its parts. The stamp names exactly this content. */
function sealed(map) {
  map.files.settle('files');
  map.streets.settle('streets');
  const { salt, home, checkout, members, next, peak, turn, hills, freed, rest } = checked(map);
  const body = { format: mapFormat, layout: map.layout, salt, ...(home !== undefined && { home }), ...(checkout && { checkout }),
    members, next, peak, turn, hills, freed, files: map.files.parts.map(part => part.stamp), streets: map.streets.parts.map(part => part.stamp), ...rest };
  return { ...map, stamp: stampOf(body), head: { ...body, stamp: stampOf(body) } };
}

export const partsOf = head => [...new Set([...head.files, ...head.streets])];

/** Read a map from its head and `part`, which returns the saved value behind a stamp. */
export function openMap(head, part) {
  requireReadable(head);
  const { stamp, ...body } = head;
  if (stamp !== stampOf(body)) throw damaged();
  function names(field) {
    const stamps = head[field];
    // A power of two, so that a name finds its part.
    if (!Array.isArray(stamps) || !stamps.length || stamps.length & stamps.length - 1 || stamps.length > maxParts) throw damaged();
    const found = new Names(stamps.map(stamp => {
      const value = part(stamp);
      if (!plain(value) || !plain(value[field]) || stampOf(value) !== stamp) throw damaged();
      const { [field]: entries, ...rest } = value;
      return { entries: new Map(Object.entries(entries)), rest, value, stamp };
    }));
    found.parts.forEach(({ entries }, index) => { for (const name of entries.keys()) if (found.at(name) !== index) throw damaged(); });
    return found;
  }
  const { layout, salt, home, checkout, members, next, peak, turn, hills, freed } = head;
  return checked({ layout, salt, home, checkout, members, next, peak, turn, hills, freed, rest: unknownIn(head),
    files: names('files'), streets: names('streets'), stamp, head });
}

/** What changes in storage when `map` replaces `base`. */
export function changesTo(map, base) {
  const held = new Set(base ? partsOf(base.head) : []), needed = new Set(partsOf(map.head)), puts = new Map();
  for (const { stamp, value } of [...map.files.parts, ...map.streets.parts]) if (!held.has(stamp)) puts.set(stamp, value);
  return { base: base?.stamp ?? null, head: map.head, puts: [...puts], drops: [...held].filter(stamp => !needed.has(stamp)) };
}

/** One document with its parts, for a store without a record limit. */
export const packMap = map => JSON.stringify({ ...map.head,
  parts: Object.fromEntries([...map.files.parts, ...map.streets.parts].map(({ stamp, value }) => [stamp, value])) });
export function unpackMap(text) {
  let value;
  try { value = JSON.parse(text); } catch { throw damaged(); }
  requireReadable(value);
  const { parts, ...head } = value;
  if (!plain(parts)) throw damaged();
  return openMap(head, stamp => Object.hasOwn(parts, stamp) ? parts[stamp] : undefined);
}

/** The saved map as the planner's previous survey. All of it is departed until this census names it. */
function previousOf(map) {
  const gone = [...map.files].map(([name, entry]) => [name, lotOf(entry), turnOf(entry) || Infinity])
    .sort((a, b) => a[2] === b[2] ? 0 : a[2] - b[2]);
  return { keyed: true, parcels: new Map(), streets: new Map(), gone: new Map(gone), closed: new Map(map.streets),
    hills: map.hills, freed: map.freed, next: map.next, peak: map.peak };
}

const differs = (a, b) => a !== b && JSON.stringify(a) !== JSON.stringify(b);

/** Whether this census has to give up lots, so the caller first learns what other worktrees hold. */
export function mustGiveUp(map, paths, name) {
  let arrivals = 0;
  for (const path of paths) if (map.files.get(name(path)) === undefined) arrivals++;
  return map.files.size + arrivals > lotLimit(Math.max(paths.length, map.peak));
}

/**
 * Place a census on the map. Returns the survey to show and the map to save,
 * which is `map` itself when no file, street or hill was added or given up. A
 * checkout that only shows fewer files changes nothing.
 */
export function placeOn(map, paths, { salt, home, checkout, member, history, held, name = nameIn(map?.salt ?? salt) }) {
  const survey = districtSurvey(paths, { ...(map ? { previous: previousOf(map) } : { history }), key: name, held });
  const files = (map?.files ?? new Names()).draft(), streets = (map?.streets ?? new Names()).draft();
  let changed = !map;
  const present = new Set();
  for (const [path, lot] of survey.parcels) {
    const id = name(path), entry = files.get(id);
    present.add(id);
    if (entry === undefined) files.set(id, lot);
    // The planner promises this. A file never leaves its door, so refuse to save anything else.
    else if (lotOf(entry) !== lot) throw damaged();
    else continue;
    changed = true;
  }
  for (const [id, lot] of survey.gone) if (files.get(id) === undefined) files.set(id, lot);
  if (files.size !== present.size + survey.gone.size) {
    changed = true;
    for (const [id] of [...files]) if (!present.has(id) && !survey.gone.has(id)) files.delete(id);
  }
  const lanes = new Map(survey.closed);
  for (const [prefix, street] of survey.streets) lanes.set(name(prefix), street);
  for (const [id, street] of lanes) if (differs(streets.get(id), street)) {
    streets.set(id, street);
    changed = true;
  }
  if (streets.size !== lanes.size) {
    changed = true;
    for (const [id] of [...streets]) if (!lanes.has(id)) streets.delete(id);
  }
  const { next, peak, hills, freed } = survey;
  const members = member === undefined || map?.members.includes(member) ? map?.members ?? [] : [...map?.members ?? [], member];
  const moved = home !== undefined && home !== map?.home || checkout !== undefined && differs(checkout, map?.checkout);
  changed ||= next !== map.next || peak !== map.peak || differs(hills, map.hills) || differs(freed, map.freed) ||
    members !== map.members || moved;
  if (!changed) return { survey, map };
  // Which names are missing is only worth a write along with something else.
  let turn = map?.turn ?? 0;
  for (const id of survey.gone.keys()) {
    const entry = files.get(id);
    if (!turnOf(entry)) files.set(id, withTurn(entry, ++turn));
  }
  for (const id of present) {
    const entry = files.get(id);
    if (turnOf(entry)) files.set(id, withTurn(entry, 0));
  }
  return { survey, map: sealed({ layout: mapLayout, salt, rest: {}, ...map, ...(home !== undefined && { home }), ...(checkout && { checkout }), members,
    next, peak, turn, hills, freed, files, streets }) };
}

/**
 * The map one checkout saved before maps belonged to a repository. Its salt and
 * so its names carry over, along with the names of files that had left.
 */
export function broughtMap(checkout, allocation, others) {
  let saved;
  try { saved = JSON.parse(allocation); } catch { return; }
  // Earlier development builds gave folders houses. Their maps are planned once more.
  if (!Array.isArray(saved) || saved[0] !== 'folders-are-neighbourhoods') return;
  const [, next, parcels, streets, { gone, closed, freed, peak, hills }] = saved;
  const short = id => Buffer.from(id.slice(0, 24), 'hex').toString('base64url');
  const files = new Names(), lanes = new Names();
  let turn = 0;
  for (const [id, lot] of parcels) files.set(short(id), lot);
  for (const [id, lot] of gone) files.set(short(id), [lot, ++turn]);
  // Those builds kept the gate that a folder of folders shares under a name of its own.
  for (const [id, { via, gate = via, ...street }] of [...closed, ...streets])
    lanes.set(short(id), gate === undefined ? street : { ...street, gate });
  return sealed({ layout: mapLayout, salt: checkout, home: undefined, members: [], next, peak, turn, hills, freed, files, streets: lanes,
    rest: { brought: { checkout: stampOf(checkout), others } } });
}
