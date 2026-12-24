import { randomBytes } from 'node:crypto';
import { isAbsolute } from 'node:path';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import { drain } from './codeEngines.mjs';
import { broughtMap, changesTo, fitsRecords, MapRefused, nameIn, namesOwner, openMap, problemOf, resembles, stampOf, withCommits } from './lastingMap.mjs';
import { catalogueFile, changesFile, mapFile, readJson, writeJson } from './mapFiles.ts';
import { verdictOf } from './mapRules.ts';
import { digest } from './workerSources.mjs';

// Where a reader finds the map of a repository and hands back a longer one.
// In T3 the host saves it, and a page is shown only once its doors are saved.

const retainedMaps = 8;
/** The file development builds kept lots in, one map for each checkout. */
const earlier = 'bramblewick-land-v4.json';

/** Ends a read whose answer the host has to supply first. `reply` tells it what is missing. */
export class MapAsk extends Error {
  constructor(reply) {
    super('The host must act on the map first');
    this.reply = { state: 'map', ...reply };
  }
}

/**
 * Saved files can be damaged in ways that only show once they are unpacked.
 * What they make throw fails this read and leaves the worker running. An
 * interrupted read stays interrupted.
 */
const failThrown = Effect.catchCauseIf(cause => Cause.hasDies(cause) && !Cause.hasInterrupts(cause),
  cause => Effect.fail(Cause.squash(cause)));

function remember(states, id) {
  const state = states.get(id) ?? {};
  states.delete(id);
  states.set(id, state);
  if (states.size > retainedMaps) states.delete(states.keys().next().value);
  return state;
}

/** The map one of these checkouts saved before maps belonged to a repository. The first one listed wins. */
const bring = Effect.fn('TraceDecay.bringMap')(function* (directory, checkouts) {
  const rows = yield* drain(() => readJson(directory, earlier));
  if (!Array.isArray(rows) || !rows.length) return;
  const maps = new Map(rows.filter(row => Array.isArray(row) && typeof row[2] === 'string' && row[1] === digest(row[0] + row[2]))
    .map(([checkout, , allocation]) => [checkout, allocation]));
  const own = maps.size ? (yield* checkouts).filter(id => maps.has(id)) : [];
  for (const id of own) {
    const map = broughtMap(id, maps.get(id));
    if (map) return { map, others: own.length - 1 };
  }
});

const randomName = () => randomBytes(18).toString('base64url');
/** Places are saved like paths, under the map's own salt. */
const placeNames = salt => {
  const name = nameIn(salt);
  return { member: key => name('\0member\0' + key), home: folder => name('\0home\0' + folder) };
};
/** Commits one map remembers. Every save adds the current ones, and the oldest leave. */
const markedCommits = 8;
/** Maps of one place whose files are compared. Only repositories that replaced each other there have several. */
const comparedMaps = 4;
const searches = 3;

const verdictOn = Effect.fn('TraceDecay.verdictOnMap')(function* ({ checkout: { commits } }, checkout) {
  for (const commit of commits) if (yield* checkout.holds(commit)) return verdictOf(true, true, false);
  return verdictOf(false, (yield* checkout.commits()).length > 0, yield* checkout.shallow());
});

/**
 * The saved maps that can belong to a repository, wherever it stands now:
 * - `row`: the map that names its Git folder, or the one of its place in the
 *   project if its history agrees and the original is gone. A copy never takes
 *   the map of an original that is still there, or that may be. `unsure` if its
 *   history cannot tell: it then only reads along.
 * - `ask`: maps of its place that another repository may have made.
 * - `obscure`: maps that do not say whose they are.
 */
const findMap = Effect.fn('TraceDecay.findMap')(function* (heads, { folder, member, checkout }, original) {
  const named = heads.filter(([, head]) => namesOwner(head)), obscure = heads.filter(([, head]) => !namesOwner(head));
  const stands = ([, { salt, members, home }]) => {
    const names = placeNames(salt);
    return member !== undefined && members.includes(names.member(member)) || home === names.home(folder);
  };
  const own = named.find(([, head]) => head.checkout.id === checkout.id);
  if (own) return { row: own };
  const ask = [];
  let unknown;
  for (const row of named.filter(stands)) {
    const verdict = yield* verdictOn(row[1], checkout);
    if (verdict === 'ask') ask.push(row);
    else if (verdict === 'same') {
      if ((yield* original(row[1])) === 'gone') return { row };
    } else if (!unknown && (yield* original(row[1])) !== 'here') unknown = row;
  }
  return unknown ? { row: unknown, unsure: true } : { ask, obscure };
});

/**
 * The places a map belongs to. Only a repository's main folder is one, so that
 * a linked worktree leaves no claim on its path, and the project's own folder.
 * A place the repository has left is dropped: a new clone there is another one.
 */
const membersOf = Effect.fn('TraceDecay.mapMembers')(function* (members, name, { member, checkout }) {
  if (member === undefined) return members;
  const own = name(''), mine = name(member);
  let next;
  if (yield* checkout.linked()) next = member === '' && !members.includes(own) ? [...members, own] : members;
  else next = [mine, ...(member !== '' && members.includes(own) && (yield* checkout.inProjectFolder()) ? [own] : [])];
  return next.length === members.length && next.every(name => members.includes(name)) ? members : next;
});

/**
 * T3's copy. `selection` is what the host says about this read: the catalogue
 * to use, and why nothing can be saved.
 */
function hosted(directory, states) {
  /** IDs for maps that are not saved yet, by their Git folder. */
  const fresh = new Map();
  return Effect.fn('TraceDecay.readMap')(function* ({ selection, folder, member, checkout, checkouts }) {
    const { revision, unkept, sought } = selection;
    /**
     * Whether the repository that a map names has left the project: neither its
     * folder nor another repository that the host lists is it. A failed search ends
     * the read, so nothing is saved until one succeeds.
     */
    const original = Effect.fn('TraceDecay.originalRepository')(function* ({ checkout: { id } }) {
      let found;
      // A folder that disappears while it is looked through leaves the search unsure. A copy keeps its answer for good.
      for (let search = 0; search < searches && (!found || found === 'unsure'); search++) found = yield* checkout.seek(id);
      if (found !== 'gone') return found;
      if (!sought?.[id]) return yield* Effect.fail(new MapAsk({ need: 'original', original: id }));
      return sought[id];
    });
    const catalogue = yield* drain(() => readJson(directory, catalogueFile(revision)));
    if (!catalogue) return yield* Effect.fail(new MapAsk({ need: 'maps' }));

    /** Temporary places beside a map that this release must not write to. A newer map opens no streets at all. */
    const closed = Effect.fn('TraceDecay.closedMap')(function* (reason) {
      if (reason === 'newer') return yield* Effect.fail(new MapAsk({ refused: 'newer' }));
      const state = remember(states, 'temporary/' + checkout.id);
      return { map: state.ahead, salt: randomName(), shared: true, keep: map => Effect.sync(() => {
        state.ahead = map;
        return { unkept: reason };
      }) };
    });
    const open = Effect.fn('TraceDecay.openMap')(function* ([id, head], unsure = false) {
      const problem = head && problemOf(head);
      if (problem) return yield* closed(problem);
      const state = remember(states, id);
      if (!head) state.saved = undefined;
      else if (state.saved?.stamp !== head.stamp) {
        let map = state.ahead?.stamp === head.stamp ? state.ahead : undefined;
        if (!map) {
          const parts = yield* drain(() => readJson(directory, mapFile(head.stamp)));
          if (!parts) return yield* Effect.fail(new MapAsk({ need: 'parts', id }));
          const values = new Map(parts);
          try { map = openMap(head, stamp => values.get(stamp)); } catch (error) {
            if (error instanceof MapRefused) return yield* closed(error.reason);
            return yield* Effect.fail(error);
          }
        }
        Object.assign(state, { saved: map, ahead: undefined });
      }
      if (!head && !state.ahead) {
        const brought = yield* bring(directory, checkouts);
        if (brought) Object.assign(state, { ahead: brought.map, others: brought.others });
      }
      const map = state.ahead ?? state.saved, salt = map?.salt ?? (state.salt ??= randomName()), names = placeNames(salt);
      const saved = map?.checkout ?? { commits: [] };
      return {
        // Only a map that is saved has a name to go by.
        id: head && id, map, salt, unsure, shared: true,
        // A repository that may be another one changes nothing that the map says about its own.
        owner: unsure ? undefined : { home: names.home(folder), checkout: { ...saved, id: checkout.id },
          members: yield* membersOf(map?.members ?? [], names.member, { member, checkout }) },
        /** Doors that are not in storage yet are shown only when the host said that they cannot be. */
        keep: Effect.fn('TraceDecay.keepMap')(function* (map) {
          if (!unsure && (map !== state.saved && map !== state.ahead || !map.checkout.commits.length)) {
            const { commits } = map.checkout;
            map = withCommits(map, [...new Set([...(yield* checkout.commits()), ...commits])].slice(0, markedCommits));
          }
          if (map === state.saved) return;
          state.ahead = map;
          if (unkept) return { unkept };
          if (!fitsRecords(map)) return { unkept: 'limit' };
          yield* drain(() => writeJson(directory, changesFile(map.stamp), { id, revision, ...changesTo(map, state.saved),
            ...(!head && state.others !== undefined && { others: state.others }) }));
          return yield* Effect.fail(new MapAsk({ need: 'save', id, stamp: map.stamp }));
        }, failThrown),
      };
    });

    const { row, unsure, ask, obscure } = yield* findMap(catalogue, { folder, member, checkout }, original);
    if (row) return yield* open(row, unsure);
    const settle = () => Effect.gen(function* () {
      // Making another map beside one that may be its own would split the two for good.
      if (obscure.length) return yield* closed(obscure.some(([, head]) => problemOf(head) === 'newer') ? 'newer' : 'damaged');
      if (!fresh.has(checkout.id)) fresh.set(checkout.id, randomName());
      return yield* open([fresh.get(checkout.id)]);
    });
    if (!ask.length) return yield* settle();
    /** The caller compares its files with each of these maps, the one nearest in size first. */
    return { resolve: Effect.fn('TraceDecay.resolveMap')(function* (paths) {
      const distance = ([, { peak }]) => Math.abs(peak - paths.length);
      for (const candidate of ask.sort((a, b) => distance(a) - distance(b)).slice(0, comparedMaps)) {
        const chart = yield* open(candidate);
        if (!chart.owner || resembles(chart.map, paths) && (yield* original(candidate[1])) === 'gone') return chart;
      }
      return yield* settle();
    }, failThrown) };
  }, failThrown);
}

/** The standalone dashboard's copy. Its file holds one document for each repository. */
const packed = ({ lots, map: id }) => () => Effect.gen(function* () {
  const saved = yield* drain(() => lots.previous(id));
  return { map: saved, salt: randomName(), shared: true,
    keep: map => drain(signal => lots.save(id, map, saved?.stamp, signal)) };
});

/** Without a store, a map lasts as long as the process that read it. */
const local = new Map();
const passing = ({ home }) => Effect.sync(() => {
  const state = remember(local, home);
  return { map: state.map, salt: randomName(), keep: map => Effect.sync(() => { state.map = map; }) };
});

export function mapDesk(cache) {
  if (cache?.lots) return packed(cache);
  const directory = cache?.retention === 'derived' && typeof cache.directory === 'string' && isAbsolute(cache.directory) ? cache.directory : undefined;
  const open = directory && hosted(directory, new Map());
  return request => open && request.selection ? open(request) : passing(request);
}

/** Names one repository of one project in this process by its Git folder, which its worktrees share. It is never saved. */
export const homeOf = (environmentId, projectId, folder) => stampOf([environmentId, projectId ?? null, folder]);
