import { randomBytes } from 'node:crypto';
import { isAbsolute } from 'node:path';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import { drain } from './codeEngines.ts';
import type { dashboardLand } from './dashboardLand.ts';
import {
  broughtMap, changesTo, fitsRecords, MapRefused, nameIn, namesOwner, openMap, problemOf, resembles, stampOf, withCommits,
  type LastingMap, type MapHead,
} from './lastingMap.ts';
import { catalogueFile, changesFile, mapFile, readJson, writeJson } from './mapFiles.ts';
import { verdictOf } from './mapRules.ts';
import type { QueryFailure } from './queryFailure.ts';
import type { workerMapSelection, WorkerMapReply } from './survey.ts';
import { digest } from './workerSources.ts';

// Where a reader finds the map of a repository and hands back a longer one.
// In T3 the host saves it, and a page is shown only once its doors are saved.

const retainedMaps = 8;
/** The file development builds kept lots in, one map for each checkout. */
const earlier = 'bramblewick-land-v4.json';

type Failure = Error | typeof QueryFailure.Type;
type Selection = typeof workerMapSelection.Type;
type Whereabouts = 'here' | 'gone' | 'unsure';
/** What a read can ask about the repository it is about. `id` is its Git folder. */
type Repository = {
  readonly id: string;
  /** Whether a Git folder still stands anywhere in the project's folder. */
  readonly seek: (id: string) => Effect.Effect<Whereabouts, Failure>;
  readonly commits: () => Effect.Effect<readonly string[], Failure>;
  readonly holds: (commit: string) => Effect.Effect<boolean, Failure>;
  readonly shallow: () => Effect.Effect<boolean, Failure>;
  readonly linked: () => Effect.Effect<boolean, Failure>;
  /** Whether the project's own folder is a worktree of this repository. */
  readonly inProjectFolder: () => Effect.Effect<boolean, Failure>;
};
type Place = { readonly folder: string; readonly member?: string | undefined; readonly checkout: Repository };
type HostedRead = Place & {
  readonly selection: Selection;
  /** The names that development builds saved the maps of this repository's checkouts under. */
  readonly checkouts: Effect.Effect<readonly string[], Failure>;
};
/** A head is what it claims to be only once `problemOf` or `openMap` has seen it. */
type Row = readonly [id: string, head: MapHead];
type OwnedRow = readonly [id: string, head: MapHead & { readonly checkout: NonNullable<MapHead['checkout']> }];

/** A map to place files on, and where the longer one goes. Without a map, `salt` begins a new one. */
type Chart = {
  readonly map: LastingMap | undefined; readonly salt: string; readonly shared?: true;
  readonly id?: string | undefined; readonly unsure?: boolean;
  /** What the map should say about its repository. */
  readonly owner?: Partial<Pick<LastingMap, 'home' | 'checkout' | 'members'>> | undefined;
  /** False when another dashboard saved first. `unkept` says why the doors can move. */
  readonly keep: (map: LastingMap) => Effect.Effect<void | boolean | { readonly unkept: NonNullable<Selection['unkept']> }, Failure>;
};
/** Several maps can be the one. The caller's files decide. */
type Choice = { readonly resolve: (paths: readonly string[]) => Effect.Effect<Chart, Failure> };
type State = {
  saved?: LastingMap | undefined; ahead?: LastingMap | undefined; salt?: string; others?: number;
  /** For a map without a store. */
  map?: LastingMap;
};

/** Ends a read whose answer the host has to supply first. `reply` tells it what is missing. */
export class MapAsk extends Error {
  readonly reply: typeof WorkerMapReply.Type;
  constructor(reply: Omit<typeof WorkerMapReply.Type, 'state'>) {
    super('The host must act on the map first');
    this.reply = { state: 'map', ...reply };
  }
}

/**
 * Saved files can be damaged in ways that only show once they are unpacked.
 * What they make throw fails this read and leaves the worker running. An
 * interrupted read stays interrupted.
 */
const failThrown = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.catchCauseIf(effect,
  cause => Cause.hasDies(cause) && !Cause.hasInterrupts(cause),
  // Reading JSON and maps throws Errors only.
  cause => Effect.fail(Cause.squash(cause) as Error));

function remember(states: Map<string, State>, id: string) {
  const state = states.get(id) ?? {};
  states.delete(id);
  states.set(id, state);
  if (states.size > retainedMaps) states.delete(states.keys().next().value!); // The oldest of several.
  return state;
}

/** The map one of these checkouts saved before maps belonged to a repository. The first one listed wins. */
const bring = Effect.fn('TraceDecay.bringMap')(function* (directory: string, checkouts: HostedRead['checkouts']) {
  const rows = yield* drain(() => readJson(directory, earlier));
  if (!Array.isArray(rows) || !rows.length) return;
  const maps = new Map(rows.filter((row): row is [checkout: string, digest: string, allocation: string] =>
    Array.isArray(row) && typeof row[2] === 'string' && row[1] === digest(row[0] + row[2]))
    .map(([checkout, , allocation]) => [checkout, allocation]));
  const own = maps.size ? (yield* checkouts).filter(id => maps.has(id)) : [];
  for (const id of own) {
    const map = broughtMap(id, maps.get(id)!); // `own` holds the keys of `maps`.
    if (map) return { map, others: own.length - 1 };
  }
});

const randomName = () => randomBytes(18).toString('base64url');
/** Places are saved like paths, under the map's own salt. */
const placeNames = (salt: string) => {
  const name = nameIn(salt);
  return { member: (key: string) => name('\0member\0' + key), home: (folder: string) => name('\0home\0' + folder) };
};
/** Commits one map remembers. Every save adds the current ones, and the oldest leave. */
const markedCommits = 8;
/** Maps of one place whose files are compared. Only repositories that replaced each other there have several. */
const comparedMaps = 4;
const searches = 3;

const verdictOn = Effect.fn('TraceDecay.verdictOnMap')(function* ({ checkout: { commits } }: OwnedRow[1], checkout: Repository) {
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
const findMap = Effect.fn('TraceDecay.findMap')(function* (
  heads: readonly Row[], { folder, member, checkout }: Place, original: (head: OwnedRow[1]) => Effect.Effect<Whereabouts | undefined, Failure>,
) {
  const named = heads.filter((row): row is OwnedRow => namesOwner(row[1])), obscure = heads.filter(([, head]) => !namesOwner(head));
  const stands = ([, { salt, members, home }]: Row) => {
    const names = placeNames(salt);
    return member !== undefined && members.includes(names.member(member)) || home === names.home(folder);
  };
  const own = named.find(([, head]) => head.checkout.id === checkout.id);
  if (own) return { row: own };
  const ask: OwnedRow[] = [];
  let unknown: OwnedRow | undefined;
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
const membersOf = Effect.fn('TraceDecay.mapMembers')(function* (members: readonly string[], name: (key: string) => string, { member, checkout }: Omit<Place, 'folder'>) {
  if (member === undefined) return members;
  const own = name(''), mine = name(member);
  let next: readonly string[];
  if (yield* checkout.linked()) next = member === '' && !members.includes(own) ? [...members, own] : members;
  else next = [mine, ...(member !== '' && members.includes(own) && (yield* checkout.inProjectFolder()) ? [own] : [])];
  return next.length === members.length && next.every(name => members.includes(name)) ? members : next;
});

/**
 * T3's copy. `selection` is what the host says about this read: the catalogue
 * to use, and why nothing can be saved.
 */
function hosted(directory: string, states: Map<string, State>): (read: HostedRead) => Effect.Effect<Chart | Choice, Failure> {
  /** IDs for maps that are not saved yet, by their Git folder. */
  const fresh = new Map<string, string>();
  return Effect.fn('TraceDecay.readMap')(function* ({ selection, folder, member, checkout, checkouts }) {
    const { revision, unkept, sought } = selection;
    /**
     * Whether the repository that a map names has left the project: neither its
     * folder nor another repository that the host lists is it. A failed search ends
     * the read, so nothing is saved until one succeeds.
     */
    const original = Effect.fn('TraceDecay.originalRepository')(function* ({ checkout: { id } }: OwnedRow[1]) {
      let found: Whereabouts | undefined;
      // A folder that disappears while it is looked through leaves the search unsure. A copy keeps its answer for good.
      for (let search = 0; search < searches && (!found || found === 'unsure'); search++) found = yield* checkout.seek(id);
      if (found !== 'gone') return found;
      if (!sought?.[id]) return yield* Effect.fail(new MapAsk({ need: 'original', original: id }));
      return sought[id];
    });
    // The host writes this file from the records it holds.
    const catalogue = (yield* drain(() => readJson(directory, catalogueFile(revision)))) as readonly Row[] | undefined;
    if (!catalogue) return yield* Effect.fail(new MapAsk({ need: 'maps' }));

    /** Temporary places beside a map that this release must not write to. A newer map opens no streets at all. */
    const closed: (reason: MapRefused['reason']) => Effect.Effect<Chart, Failure> = Effect.fn('TraceDecay.closedMap')(function* (reason) {
      if (reason === 'newer') return yield* Effect.fail(new MapAsk({ refused: 'newer' }));
      const state = remember(states, 'temporary/' + checkout.id);
      return { map: state.ahead, salt: randomName(), shared: true, keep: (map: LastingMap) => Effect.sync(() => {
        state.ahead = map;
        return { unkept: reason };
      }) };
    });
    const open: (row: readonly [id: string, head?: MapHead], unsure?: boolean) => Effect.Effect<Chart, Failure> = Effect.fn('TraceDecay.openMap')(function* ([id, head], unsure = false) {
      const problem = head && problemOf(head);
      if (problem) return yield* closed(problem);
      const state = remember(states, id);
      if (!head) state.saved = undefined;
      else if (state.saved?.stamp !== head.stamp) {
        let map = state.ahead?.stamp === head.stamp ? state.ahead : undefined;
        if (!map) {
          const parts = yield* drain(() => readJson(directory, mapFile(head.stamp)));
          if (!parts) return yield* Effect.fail(new MapAsk({ need: 'parts', id }));
          // What this throws fails the read, and `openMap` checks every part.
          const values = new Map(parts as readonly (readonly [stamp: string, part: unknown])[]);
          try { map = openMap(head, stamp => values.get(stamp)); } catch (error) {
            if (error instanceof MapRefused) return yield* closed(error.reason);
            return yield* Effect.fail(error as Error);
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
        keep: Effect.fn('TraceDecay.keepMap')(function* (map: LastingMap) {
          // With an `owner`, every map to keep names its repository.
          if (!unsure && (map !== state.saved && map !== state.ahead || !map.checkout!.commits.length)) {
            const { commits } = map.checkout!;
            map = withCommits(map, [...new Set([...(yield* checkout.commits()), ...commits])].slice(0, markedCommits));
          }
          if (map === state.saved) return;
          state.ahead = map;
          if (unkept) return { unkept };
          if (!fitsRecords(map)) return { unkept: 'limit' as const };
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
      return yield* open([fresh.get(checkout.id)!]); // The line above put it there.
    });
    if (!ask.length) return yield* settle();
    /** The caller compares its files with each of these maps, the one nearest in size first. */
    return { resolve: Effect.fn('TraceDecay.resolveMap')(function* (paths: readonly string[]) {
      const distance = ([, { peak }]: Row) => Math.abs(peak - paths.length);
      for (const candidate of ask.sort((a, b) => distance(a) - distance(b)).slice(0, comparedMaps)) {
        const chart = yield* open(candidate);
        // A candidate is saved, so a chart with an owner has opened its map.
        if (!chart.owner || resembles(chart.map!, paths) && (yield* original(candidate[1])) === 'gone') return chart;
      }
      return yield* settle();
    }, failThrown) };
  }, failThrown);
}

/** The standalone dashboard's copy. Its file holds one document for each repository. */
type LotStore = { readonly lots: ReturnType<typeof dashboardLand>['lots']; readonly map: string };
const packed = ({ lots, map: id }: LotStore) => (): Effect.Effect<Chart, Failure> => Effect.gen(function* () {
  const saved = yield* drain(() => lots.previous(id));
  return { map: saved, salt: randomName(), shared: true,
    keep: map => drain(signal => lots.save(id, map, saved?.stamp, signal)) };
});

/** Without a store, a map lasts as long as the process that read it. */
const local = new Map<string, State>();
const passing = ({ home }: { readonly home: string }): Effect.Effect<Chart> => Effect.sync(() => {
  const state = remember(local, home);
  return { map: state.map, salt: randomName(), keep: map => Effect.sync(() => { state.map = map; }) };
});

type HostCache = { readonly lots?: undefined; readonly retention?: unknown; readonly directory?: unknown };
export function mapDesk(cache: LotStore | HostCache | undefined) {
  if (cache?.lots) return packed(cache);
  const directory = cache?.retention === 'derived' && typeof cache.directory === 'string' && isAbsolute(cache.directory) ? cache.directory : undefined;
  const open = directory && hosted(directory, new Map());
  return (request: { readonly home: string } & (HostedRead | { readonly selection?: undefined })): Effect.Effect<Chart | Choice, Failure> => open && request.selection ? open(request) : passing(request);
}

/** Names one repository of one project in this process by its Git folder, which its worktrees share. It is never saved. */
export const homeOf = (environmentId: string, projectId: string | undefined, folder: string) => stampOf([environmentId, projectId ?? null, folder]);
