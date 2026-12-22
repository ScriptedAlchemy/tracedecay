import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, sep, win32 } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Schedule from 'effect/Schedule';
import * as Schema from 'effect/Schema';
import * as Semaphore from 'effect/Semaphore';
import { standingClaims, validClaim, type LandClaim } from '../../../../dashboard/src/workspaces/agents/squad/village/landClaims.ts';
import { decisionTable, historyFileIdentity, historySql as sql, landProject, openHistoryFile, readDecisionHistoryFile, requireStandaloneHistory } from '../historyFile.ts';
import { ConversationError } from '../lcm/standaloneConversation.ts';
import { sha256Hex } from './hex.ts';

// The map of a standalone dashboard. The map file belongs to the user account.
// An operator's --history file also gets a complete copy. Where the two
// disagree the map file wins, so adding or dropping --history moves nothing.
//
// The map takes reserved rows of the decisions table: one for the places of
// every checkout, and one for the lots of each. Earlier releases refuse a whole
// history, decisions included, when it has a table they do not know. They read
// this table one project at a time, so they never see these rows.
//
// Every row holds digests and numbers. Land of a checkout that is no longer
// granted stays reserved without a name.
const natural = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const positive = Schema.Int.check(Schema.isGreaterThan(0));
const claim = Schema.Struct({
  gate: natural, settled: natural,
  land: Schema.Array(Schema.Struct({ band: positive, bands: positive, width: positive })),
});
const Record = Schema.fromJsonString(Schema.Struct({
  format: Schema.Literal(1), places: Schema.Array(Schema.Tuple([sha256Hex, claim])),
}));
const decode = Schema.decodeUnknownEffect(Record, { onExcessProperty: 'error' });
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
const recordOf = (db: DatabaseSync, path: string) => sql(() =>
  db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='tracedecay_decisions'").get()
    ? db.prepare('SELECT record FROM tracedecay_decisions WHERE project=? AND path=?').get(landProject, path)?.record : undefined);
const readPlaces = Effect.fn('TraceDecay.readSavedPlaces')(function* (db: DatabaseSync) {
  const record = yield* recordOf(db, '');
  if (record === undefined) return { places: nothing };
  const { places } = yield* decode(record).pipe(Effect.mapError(invalidRecord));
  if (new Set(places.map(([id]) => id)).size !== places.length || !places.every(([, place]) => validClaim(place)))
    return yield* invalidRecord();
  return { places: new Map(places), record };
});

/** One checkout's lots, as the reader's cache encodes them: its digest, a checksum and the allocation. */
type Lots = readonly [checkout: string, checksum: string, allocation: string];
const decodeLots = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Tuple([sha256Hex, sha256Hex, Schema.String])));
const readLots = Effect.fn('TraceDecay.readSavedLots')(function* (db: DatabaseSync, checkout: string) {
  const record = yield* recordOf(db, checkout);
  if (record === undefined) return undefined;
  const lots = yield* decodeLots(record).pipe(Effect.mapError(invalidRecord));
  return lots[0] === checkout && lots[1] === createHash('sha256').update(checkout + lots[2]).digest('hex') ? lots : yield* invalidRecord();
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
  /** Checks the file and commits. Absent when this process can only read it. */
  readonly commit?: Effect.Effect<void, ConversationError> };

/**
 * The saved map. It never writes into the checkouts it describes. `unsaved`
 * hears once why new places will not outlast this process.
 */
export function dashboardLand(
  files: { readonly [role in Role]?: string | undefined },
  checkouts: readonly { readonly root: string; readonly placeId: string }[],
  unsaved: (reason: string, role: Role) => void,
) {
  const sources = (['map', 'history'] as const).flatMap(role => files[role] === undefined ? [] : [{ role, file: files[role] }]);
  const failed = new Set<Role>();
  // Checkouts of one process would otherwise compete for the writer lock.
  const turn = Semaphore.makeUnsafe(1);

  /** A busy file answers later. One that cannot be used never blocks the map. */
  const unlessUsable = <A, E extends { readonly reason: string }, B, F, R, S>(
    role: Role, effect: Effect.Effect<A, E, R>, fallback: Effect.Effect<B, F, S>,
  ) => effect.pipe(Effect.catchIf(error => error.reason !== 'conflict' && error.reason !== 'stale', error => Effect.suspend(() => {
    // The map file alone keeps every place, so a refused copy moves nothing.
    if (!failed.has(role) && (role === 'map' || files.map === undefined)) unsaved(error.reason, role);
    failed.add(role);
    return fallback;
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
          readStore(role, file).pipe(Effect.orElseSucceed(() => undefined)));
        const identity = yield* Effect.option(historyFileIdentity(file));
        if (Option.isSome(identity)) opened.add(identity.value);
        if (store) stores.push(store);
      }
      // A file that cannot be written falls behind the one that can.
      return yield* work(stores.sort((a, b) => Number(failed.has(a.role)) - Number(failed.has(b.role))));
    })).pipe(
      Effect.retry({ while: error => error.reason === 'conflict' || error.reason === 'stale',
        times: 40, schedule: Schedule.spaced(50).pipe(Schedule.jittered) }),
      turn.withPermits(1));
  /** Whether any file now holds the change. */
  const save = Effect.fn('TraceDecay.saveMap')(function* (stores: readonly Store[], change: (store: Store) => void) {
    let kept = false;
    for (const store of stores) if (store.commit) {
      const written = sql(() => { store.db.exec(decisionTable); change(store); }).pipe(Effect.andThen(store.commit), Effect.as(true));
      kept = (yield* unlessUsable(store.role, written, Effect.succeed(false))) || kept;
    }
    return kept;
  });
  const put = (db: DatabaseSync, revision: number, path: string, record: string) =>
    db.prepare(`INSERT INTO tracedecay_decisions (project, revision, path, record) VALUES (?,?,?,?)
      ON CONFLICT (project, revision) DO UPDATE SET record=excluded.record`).run(landProject, revision, path, record);

  /** Plan against the places saved now. Places this dashboard serves go last, as the most recently opened. */
  const settle = (plan: (saved: SavedLand) => SavedLand) => locked(stores => Effect.gen(function* () {
    const planned = [...plan(stores.reduce((known, { places }) => keepShown(known, places), nothing))];
    // Members of an opened folder join while the dashboard runs.
    const own = new Set(checkouts.map(({ placeId }) => placeId));
    const mine = planned.filter(([id]) => own.has(id)), others = planned.filter(([id]) => !own.has(id));
    const places = [...others.slice(Math.max(0, planned.length - placesLimit)), ...mine];
    const record = JSON.stringify({ format: 1, places });
    yield* save(stores, store => { if (store.record !== record) put(store.db, placesRevision, '', record); });
    return new Map(places) as SavedLand;
  }));

  // What this process last read or saved for a checkout, and lots no file would take.
  const shown = new Map<string, { readonly saved?: string | undefined; readonly lots?: Lots }>();
  /** The lots that stand, and the files whose own copy can be read and so replaced. */
  const savedLots = Effect.fn('TraceDecay.savedLots')(function* (stores: readonly Store[], checkout: string) {
    const readable: Store[] = [];
    let saved: Lots | undefined;
    for (const store of stores) {
      const lots = yield* unlessUsable(store.role, Effect.map(readLots(store.db, checkout), Option.fromNullishOr), Effect.succeed(undefined));
      if (!lots) continue;
      readable.push(store);
      saved ??= Option.getOrUndefined(lots);
    }
    return { saved, readable };
  });
  const putLots = (db: DatabaseSync, lots: Lots) => {
    const [checkout] = lots, record = JSON.stringify(lots);
    const { newest } = db.prepare('SELECT max(revision) AS newest FROM tracedecay_decisions WHERE project=?').get(landProject)!;
    const held = db.prepare('SELECT revision, record FROM tracedecay_decisions WHERE project=? AND path=?').get(landProject, checkout);
    if (held?.record === record && held.revision === newest) return;
    db.prepare('DELETE FROM tracedecay_decisions WHERE project=? AND path=?').run(landProject, checkout);
    put(db, Math.max(Number(newest), placesRevision) + 1, checkout, record);
    db.prepare(`DELETE FROM tracedecay_decisions WHERE project=?1 AND path NOT IN (SELECT value FROM json_each(?2)) AND revision IN (
      SELECT revision FROM (SELECT revision, sum(octet_length(record)) OVER (ORDER BY revision DESC) AS bytes
        FROM tracedecay_decisions WHERE project=?1 AND path<>'') WHERE bytes>?3)`)
      .run(landProject, JSON.stringify([checkout, ...shown.keys()]), lotsLimit);
  };
  return {
    places: settle(saved => saved),
    settle,
    lots: {
      previous: (checkout: string) => Effect.runPromise(locked(stores => Effect.map(savedLots(stores, checkout), ({ saved }) => {
        const last = shown.get(checkout);
        if (last?.lots && last.saved === saved?.[1]) return last.lots;
        shown.set(checkout, { saved: saved?.[1] });
        return saved;
      }))),
      /** False when another dashboard saved this checkout since it was read here. The caller plans again from those lots. */
      save: (lots: Lots, signal: AbortSignal) => Effect.runPromise(locked(stores => Effect.gen(function* () {
        const [checkout, checksum] = lots;
        const { saved, readable } = yield* savedLots(stores, checkout);
        const held = saved?.[1];
        if (held && held !== checksum && held !== shown.get(checkout)?.saved) return false;
        const kept = yield* save(readable, ({ db }) => putLots(db, lots));
        shown.set(checkout, kept ? { saved: checksum } : { saved: held, lots });
        return true;
      })), { signal }),
    },
  };
}
