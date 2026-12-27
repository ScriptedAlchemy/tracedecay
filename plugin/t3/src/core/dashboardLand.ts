import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, sep, win32 } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import * as Data from 'effect/Data';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Schedule from 'effect/Schedule';
import * as Schema from 'effect/Schema';
import * as Semaphore from 'effect/Semaphore';
import { standingClaims, validClaim, type LandClaim } from '../../../../dashboard/src/workspaces/agents/squad/village/landClaims.ts';
import { decisionTable, historyFileIdentity, historySql as sql, landProject, openHistoryFile, readDecisionHistoryFile, requireStandaloneHistory } from '../historyFile.ts';
import { ConversationError } from '../lcm/standaloneConversation.ts';
import { sha256Hex } from './hex.ts';
import { claimIn, claimOver } from './landFormat.ts';
import { broughtMap, MapRefused, packMap, unpackMap, type LastingMap } from './lastingMap.mjs';

// The map of a standalone dashboard. The map file belongs to the user account.
// An operator's --history file also gets a complete copy. Where the two
// disagree the map file wins, so adding or dropping --history moves nothing.
//
// The map takes reserved rows of the decisions table: one for the places of
// every checkout, and one for the lots of each repository. Earlier releases refuse a whole
// history, decisions included, when it has a table they do not know. They read
// this table one project at a time, so they never see these rows.
//
// Every row holds digests and numbers. Land of a checkout that is no longer
// granted stays reserved without a name.
const Format = Schema.fromJsonString(Schema.StructWithRest(Schema.Struct({ format: Schema.Int }), [Schema.Record(Schema.String, Schema.Json)]));
const decodeFormat = Schema.decodeUnknownEffect(Format);
const decodePlaces = Schema.decodeUnknownEffect(Schema.Array(Schema.TupleWithRest(Schema.Tuple([sha256Hex, Schema.Json]), [Schema.Json])));
const placesRevision = 1;
// Past these, the checkouts opened longest ago are forgotten first.
const placesLimit = 1024;
const lotsLimit = 64 * 1024 * 1024;

export type SavedLand = ReadonlyMap<string, LandClaim>;
const nothing: SavedLand = new Map();

/** Where the map is saved unless the operator says otherwise. */
export function defaultMapFile(platform: string = process.platform, env: NodeJS.ProcessEnv = process.env, home?: string) {
  const { isAbsolute, join } = platform === 'win32' ? win32 : posix;
  // Without a home the path is relative, and `dashboardLand` refuses it.
  try { home ??= homedir(); } catch { home = ''; }
  const named = (path: string | undefined) => path && isAbsolute(path) ? path : undefined;
  const state = platform === 'darwin' ? join(home, 'Library', 'Application Support')
    : platform === 'win32' ? named(env.LOCALAPPDATA) ?? join(home, 'AppData', 'Local')
    : named(env.XDG_STATE_HOME) ?? join(home, '.local', 'state');
  return join(state, 'tracedecay', 'dashboard-map.sqlite');
}

/** Saved places stand. Other known places keep theirs unless that land was saved for another checkout first. */
export function keepShown(saved: SavedLand, shown: SavedLand): SavedLand {
  const added = [...shown].filter(([id]) => !saved.has(id));
  if (!added.length) return saved;
  const standing = standingClaims([...[...saved].map(([id, place]) => [id, { ...place, settled: 0 }] as const),
    ...added.map(([id, place]) => [id, { ...place, settled: 1 }] as const)]);
  return new Map([...saved, ...added.filter(([id]) => standing.has(id))]);
}

const invalidRecord = () => new ConversationError({ reason: 'invalid-record' });
/** Another release saved this. Planning a second map beside it would move every door on the way back. */
class LaterMapError extends Data.TaggedError('LaterMapError')<{ readonly reason: 'newer' }> {}
const newerRecord = () => new LaterMapError({ reason: 'newer' });
const recordOf = (db: DatabaseSync, path: string) => sql(() =>
  db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='tracedecay_decisions'").get()
    ? db.prepare('SELECT record FROM tracedecay_decisions WHERE project=? AND path=?').get(landProject, path)?.record : undefined);
const readPlaces = Effect.fn('TraceDecay.readSavedPlaces')(function* (db: DatabaseSync) {
  const record = yield* recordOf(db, '');
  if (record === undefined) return { places: nothing };
  const whole = yield* decodeFormat(record).pipe(Effect.mapError(invalidRecord));
  if (whole.format !== 1) return yield* newerRecord();
  const rows = yield* decodePlaces(whole.places).pipe(Effect.mapError(invalidRecord));
  const places = new Map<string, LandClaim>();
  for (const [id, saved] of rows) {
    const claim = claimIn(saved);
    if (!claim) return yield* newerRecord();
    if (places.has(id) || !validClaim(claim)) return yield* invalidRecord();
    places.set(id, claim);
  }
  return { places, record, whole, rows: new Map(rows.map(row => [row[0], row] as const)) };
});

/** One repository's lots: a map, or the allocation that development builds saved for each checkout. */
type Lots = { readonly stamp: string; readonly map: LastingMap };
const decodeAllocation = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Tuple([sha256Hex, sha256Hex, Schema.String])));
/** Every page reads the saved record again, and the same text always unpacks to the same map. */
const unpackedMaps = new Map<string, LastingMap>();
const mostUnpacked = 2;
function mapIn(record: string) {
  const map = unpackedMaps.get(record) ?? unpackMap(record);
  unpackedMaps.delete(record);
  unpackedMaps.set(record, map);
  for (const oldest of unpackedMaps.keys()) if (unpackedMaps.size > mostUnpacked) unpackedMaps.delete(oldest);
  return map;
}
const readLots = Effect.fn('TraceDecay.readSavedLots')(function* (db: DatabaseSync, mapId: string, checkouts: readonly string[]) {
  const record = yield* recordOf(db, mapId);
  const lots = (map: LastingMap): Lots => ({ stamp: map.stamp, map });
  if (record !== undefined) {
    if (typeof record !== 'string') return yield* invalidRecord();
    return lots(yield* Effect.try({ try: () => mapIn(record),
      catch: error => error instanceof MapRefused && error.reason === 'newer' ? newerRecord() : invalidRecord() }));
  }
  // The checkout listed first gives the repository its map. That is the one the dashboard was opened on.
  const own: [string, string][] = [];
  for (const checkout of checkouts) {
    const saved = yield* recordOf(db, checkout);
    if (saved === undefined) continue;
    const row = Option.getOrUndefined(decodeAllocation(saved));
    if (!row || row[0] !== checkout || row[1] !== createHash('sha256').update(checkout + row[2]).digest('hex')) return yield* invalidRecord();
    own.push([checkout, row[2]]);
  }
  for (const [checkout, allocation] of own) {
    const map = broughtMap(checkout, allocation);
    if (map) return lots(map);
  }
  return undefined;
});

/** The file's real path, even before its folders exist. */
function physical(file: string) {
  const missing = [basename(file)];
  for (let path = dirname(file); ; path = dirname(path)) {
    try { return join(realpathSync.native(path), ...missing); } catch {
      if (path === dirname(path)) return file;
      missing.unshift(basename(path));
    }
  }
}
const inside = (file: string, roots: readonly string[]) => {
  const path = physical(file);
  return roots.some(root => path.startsWith(root.endsWith(sep) ? root : root + sep));
};

type Role = 'map' | 'history';
type Store = { readonly role: Role; readonly db: DatabaseSync; readonly places: SavedLand; readonly record?: unknown;
  /** The saved record as it was read, with the fields of later releases. */
  readonly whole?: Readonly<Record<string, unknown>>; readonly rows?: ReadonlyMap<string, readonly unknown[]>;
  /** Checks the file and commits. Absent when this process can only read it. */
  readonly commit?: Effect.Effect<void, ConversationError> };

/**
 * The saved map. It never writes into the checkouts it describes. `unsaved`
 * hears once why new places will not outlast this process.
 */
export function dashboardLand(
  files: { readonly [role in Role]?: string | undefined },
  checkouts: readonly { readonly root: string; readonly placeId: string; readonly mapId?: string }[],
  unsaved: (reason: string, role: Role) => void,
) {
  const sources = (['map', 'history'] as const).flatMap(role => files[role] === undefined ? [] : [{ role, file: files[role] }]);
  const failed = new Set<Role>();
  /**
   * What the map file held when it refused a save, by record: the places under
   * '', the lots of a repository under its map. The copy in --history is ahead
   * for as long as the map file still holds that. After any other save the map
   * file wins, or this dashboard would undo what another one saved there.
   */
  const refused = new Map<string, string | undefined>();
  const inOrder = (stores: readonly Store[], record: string, held: (store: Store) => string | undefined) => {
    const behind = (store: Store) => !store.commit ||
      store.role === 'map' && refused.has(record) && refused.get(record) === held(store);
    return [...stores].sort((a, b) => Number(behind(a)) - Number(behind(b)));
  };
  /** Remember a map file that missed a save, unless it had already fallen out of step with what was saved. */
  const noteRefusal = (stores: readonly Store[], kept: ReadonlySet<Store>, record: string, held: (store: Store) => string | undefined) => {
    const map = stores.find(({ role }) => role === 'map');
    if (!map) return;
    if (kept.has(map)) refused.delete(record);
    else if (stores[0] && held(stores[0]) === held(map)) refused.set(record, held(map));
  };
  // Checkouts of one process would otherwise compete for the writer lock.
  const turn = Semaphore.makeUnsafe(1);

  /** A busy file answers later. One that cannot be used never blocks the map. */
  const unlessUsable = <A, E extends { readonly reason: string }, B, F, R, S>(
    role: Role, effect: Effect.Effect<A, E, R>, fallback: Effect.Effect<B, F, S>,
  ) => effect.pipe(Effect.catchIf(error => error.reason !== 'conflict' && error.reason !== 'stale', error => Effect.suspend((): Effect.Effect<B, E | F, S> => {
    // The map file alone keeps every place, so a refused copy moves nothing.
    const only = role === 'map' || files.map === undefined;
    if (!failed.has(role) && only) unsaved(error.reason, role);
    failed.add(role);
    return only && error.reason === 'newer' ? Effect.fail(error) : fallback;
  })));
  const openStore = Effect.fn('TraceDecay.openMapStore')(function* (role: Role, file: string) {
    if (!isAbsolute(file) || inside(file, checkouts.map(({ root }) => root))) return yield* new ConversationError({ reason: 'denied' });
    if (role === 'map') yield* sql(() => mkdirSync(dirname(file), { recursive: true, mode: 0o700 }));
    const { db, verifyIdentity } = yield* openHistoryFile(file, { create: true, write: true });
    yield* sql(() => db.exec('BEGIN IMMEDIATE'));
    yield* requireStandaloneHistory(db);
    const commit = verifyIdentity.pipe(Effect.andThen(sql(() => db.exec('COMMIT'))));
    return { role, db, commit, ...(yield* readPlaces(db)) } satisfies Store;
  });
  const readStore = Effect.fn('TraceDecay.readMapStore')(function* (role: Role, file: string) {
    const store = yield* readDecisionHistoryFile(file);
    return store ? { role, db: store.db, ...(yield* readPlaces(store.db)) } satisfies Store : undefined;
  });
  /** Hold the writer lock of every file, always in one order, so two dashboards never plan from the same map. */
  const locked = <A, E extends { readonly reason: string }>(work: (stores: readonly Store[]) => Effect.Effect<A, E>) =>
    Effect.scoped(Effect.gen(function* () {
      const stores: Store[] = [];
      const opened = new Set<string>();
      for (const { role, file } of sources) {
        // The operator may name one file twice.
        const known = yield* Effect.option(historyFileIdentity(file));
        if (Option.isSome(known) && opened.has(known.value)) continue;
        const store: Store | undefined = yield* unlessUsable(role, openStore(role, file),
          readStore(role, file).pipe(Effect.catch(error => error.reason === 'newer' ? Effect.fail(error) : Effect.succeed(undefined))));
        const identity = yield* Effect.option(historyFileIdentity(file));
        if (Option.isSome(identity)) opened.add(identity.value);
        if (store) stores.push(store);
      }
      return yield* work(stores);
    })).pipe(
      Effect.retry({ while: error => error.reason === 'conflict' || error.reason === 'stale',
        times: 40, schedule: Schedule.spaced(50).pipe(Schedule.jittered) }),
      turn.withPermits(1));
  /** The files that now hold the change. */
  const save = Effect.fn('TraceDecay.saveMap')(function* (stores: readonly Store[], change: (store: Store) => void) {
    const kept = new Set<Store>();
    for (const store of stores) if (store.commit) {
      const written = sql(() => { store.db.exec(decisionTable); change(store); }).pipe(Effect.andThen(store.commit), Effect.as(true));
      if (yield* unlessUsable(store.role, written, Effect.succeed(false))) kept.add(store);
    }
    return kept;
  });
  const put = (db: DatabaseSync, revision: number, path: string, record: string) =>
    db.prepare(`INSERT INTO tracedecay_decisions (project, revision, path, record) VALUES (?,?,?,?)
      ON CONFLICT (project, revision) DO UPDATE SET record=excluded.record`).run(landProject, revision, path, record);

  const placesIn = ({ places }: Store) => JSON.stringify([...places]);
  /** Plan against the places saved now. Places this dashboard serves go last, as the most recently opened. */
  const settle = (plan: (saved: SavedLand) => SavedLand) => locked(files => Effect.gen(function* () {
    const stores = inOrder(files, '', placesIn);
    const planned = [...plan(stores.reduce((known, { places }) => keepShown(known, places), nothing))];
    // Members of an opened folder join while the dashboard runs.
    const own = new Set(checkouts.map(({ placeId }) => placeId));
    const mine = planned.filter(([id]) => own.has(id)), others = planned.filter(([id]) => !own.has(id));
    const places = [...others.slice(Math.max(0, planned.length - placesLimit)), ...mine];
    const kept = yield* save(stores, store => {
      const record = JSON.stringify({ ...store.whole, format: 1, places: places.map(([id, place]) => {
        const [, saved, ...rest] = store.rows?.get(id) ?? [];
        return [id, claimOver(saved, place), ...rest];
      }) });
      if (store.record !== record) put(store.db, placesRevision, '', record);
    });
    noteRefusal(stores, kept, '', placesIn);
    return new Map(places) as SavedLand;
  }));

  /** The checkouts of each repository, whose lots development builds saved one by one. */
  const worktrees = new Map<string, string[]>();
  for (const { mapId, placeId } of checkouts) if (mapId) worktrees.set(mapId, [...worktrees.get(mapId) ?? [], placeId]);
  // Lots that no file would take, and the saved ones they grew from.
  const unwritten = new Map<string, { readonly from: string | undefined; readonly lots: Lots }>();
  const opened = new Set<string>();
  /** The lots that stand, and the files whose own copy can be read and so replaced. */
  const savedLots = Effect.fn('TraceDecay.savedLots')(function* (stores: readonly Store[], mapId: string) {
    const held = new Map<Store, Lots | undefined>();
    for (const store of stores) {
      const lots = yield* unlessUsable(store.role, Effect.map(readLots(store.db, mapId, worktrees.get(mapId) ?? []), Option.fromNullishOr), Effect.succeed(undefined));
      if (!lots) continue;
      held.set(store, Option.getOrUndefined(lots));
    }
    const stampOf = (store: Store) => held.get(store)?.stamp;
    const readable = inOrder([...held.keys()], mapId, stampOf);
    const saved = readable.map(store => held.get(store)).find(lots => lots !== undefined);
    const mine = unwritten.get(mapId);
    return { saved, readable, stampOf, lots: mine && mine.from === saved?.stamp ? mine.lots : saved };
  });
  const putLots = (db: DatabaseSync, mapId: string, record: string) => {
    const { newest } = db.prepare('SELECT max(revision) AS newest FROM tracedecay_decisions WHERE project=?').get(landProject)!;
    const held = db.prepare('SELECT revision, record FROM tracedecay_decisions WHERE project=? AND path=?').get(landProject, mapId);
    if (held?.record === record && held.revision === newest) return;
    for (const path of [mapId, ...worktrees.get(mapId) ?? []])
      db.prepare('DELETE FROM tracedecay_decisions WHERE project=? AND path=?').run(landProject, path);
    put(db, Math.max(Number(newest), placesRevision) + 1, mapId, record);
    db.prepare(`DELETE FROM tracedecay_decisions WHERE project=?1 AND path NOT IN (SELECT value FROM json_each(?2)) AND revision IN (
      SELECT revision FROM (SELECT revision, sum(octet_length(record)) OVER (ORDER BY revision DESC) AS bytes
        FROM tracedecay_decisions WHERE project=?1 AND path<>'') WHERE bytes>?3)`)
      .run(landProject, JSON.stringify([...opened, mapId]), lotsLimit);
  };
  return {
    places: settle(saved => saved),
    settle,
    lots: {
      previous: (mapId: string) => Effect.runPromise(locked(stores => Effect.map(savedLots(stores, mapId), ({ lots }) => {
        opened.add(mapId);
        return lots?.map;
      }))),
      /**
       * Keep a map that grew from the one stamped `base`. False when these lots
       * have changed since. The caller plans again from the ones that stand.
       */
      save: (mapId: string, map: LastingMap, base: string | undefined, signal: AbortSignal) => Effect.runPromise(locked(stores => Effect.gen(function* () {
        const { saved, readable, stampOf, lots } = yield* savedLots(stores, mapId);
        if (lots?.stamp !== base && lots?.stamp !== map.stamp) return false;
        const record = packMap(map);
        const kept = yield* save(readable, ({ db }) => putLots(db, mapId, record));
        noteRefusal(readable, kept, mapId, stampOf);
        if (kept.size) unwritten.delete(mapId);
        else unwritten.set(mapId, { from: saved?.stamp, lots: { stamp: map.stamp, map } });
        return true;
      })), { signal }),
    },
  };
}
