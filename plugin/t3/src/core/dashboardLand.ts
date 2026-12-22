import { realpathSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import * as Effect from 'effect/Effect';
import * as Schedule from 'effect/Schedule';
import * as Schema from 'effect/Schema';
import { standingClaims, validClaim, type LandClaim } from '../../../../dashboard/src/workspaces/agents/squad/village/landClaims.ts';
import { decisionTable, historySql as sql, landProject, openHistoryFile, readDecisionHistoryFile, requireStandaloneHistory } from '../historyFile.ts';
import { ConversationError } from '../lcm/standaloneConversation.ts';
import { sha256Hex } from './hex.ts';

// The map of a standalone dashboard, kept in the history file the operator named.
// It takes reserved rows of the decisions table: one for the places of every
// checkout, and one for the lots of each. Earlier releases refuse a whole file,
// decisions included, when it has a table they do not know. They read this table
// one project at a time, so they never see these rows.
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

export type SavedLand = ReadonlyMap<string, LandClaim>;
const nothing: SavedLand = new Map();

/** Saved places stand. Places this process already showed keep theirs unless another dashboard saved that land first. */
export function keepShown(saved: SavedLand, shown: SavedLand): SavedLand {
  let places = saved;
  for (const [id, place] of shown) {
    if (places.has(id)) continue;
    const rivals = [...places].map(([other, held]) => [other, { ...held, settled: 0 }] as const);
    if (standingClaims([...rivals, [id, { ...place, settled: 1 }]]).has(id)) places = new Map(places).set(id, place);
  }
  return places;
}

const hasRows = (db: DatabaseSync) =>
  db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='tracedecay_decisions'").get() !== undefined;
const readPlaces = Effect.fn('TraceDecay.readSavedPlaces')(function* (db: DatabaseSync) {
  const row = yield* sql(() => hasRows(db)
    ? db.prepare('SELECT record FROM tracedecay_decisions WHERE project=? AND revision=?').get(landProject, placesRevision) : undefined);
  if (!row) return nothing;
  const { places } = yield* decode(row.record).pipe(Effect.mapError(() => new ConversationError({ reason: 'invalid-record' })));
  if (new Set(places.map(([id]) => id)).size !== places.length || !places.every(([, place]) => validClaim(place)))
    return yield* new ConversationError({ reason: 'invalid-record' });
  return new Map(places);
});

function inside(file: string, roots: readonly string[]) {
  let path = resolve(file);
  try { path = join(realpathSync.native(dirname(path)), basename(path)); } catch { /* A missing folder fails when it is opened. */ }
  return roots.some(root => path.startsWith(root.endsWith(sep) ? root : root + sep));
}

/** One checkout's lots, as the reader's cache encodes them: its digest, a checksum and the allocation. */
type Lots = readonly [checkout: string, checksum: string, allocation: string];
const decodeLots = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Tuple([sha256Hex, sha256Hex, Schema.String])));

/**
 * The saved map of one history file. It never writes into the checkouts it
 * describes. `unsaved` hears once why new places will not outlast this process.
 */
export function dashboardLand(file: string, roots: readonly string[], unsaved: (reason: string) => void) {
  // Another writer holds the file only briefly.
  const patiently = <A, E extends { readonly reason: string }, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(
    Effect.retry({ while: error => error.reason === 'conflict', times: 40, schedule: Schedule.spaced(50).pipe(Schedule.jittered) }));
  const read = <A, E extends { readonly reason: string }>(work: (db: DatabaseSync) => Effect.Effect<A, E>, absent: A) =>
    patiently(Effect.scoped(Effect.gen(function* () {
      const store = yield* readDecisionHistoryFile(file);
      return store ? yield* work(store.db) : absent;
    })));
  const write = <A, E extends { readonly reason: string }>(work: (db: DatabaseSync) => Effect.Effect<A, E>) =>
    patiently(Effect.scoped(Effect.gen(function* () {
      if (inside(file, roots)) return yield* new ConversationError({ reason: 'denied' });
      const { db, verifyIdentity } = yield* openHistoryFile(file, { create: true, write: true });
      yield* sql(() => db.exec('BEGIN IMMEDIATE'));
      yield* requireStandaloneHistory(db);
      const result = yield* work(db);
      yield* verifyIdentity;
      yield* sql(() => db.exec('COMMIT'));
      return result;
    })));
  const put = (db: DatabaseSync, revision: number, path: string, record: unknown) => sql(() => {
    db.exec(decisionTable);
    db.prepare(`INSERT INTO tracedecay_decisions (project, revision, path, record) VALUES (?,?,?,?)
      ON CONFLICT (project, revision) DO UPDATE SET record=excluded.record`).run(landProject, revision, path, JSON.stringify(record));
  });

  let warned = false;
  /** A busy store answers later. One that cannot be used never blocks the map, but its new places last only as long as this process. */
  const unlessUsable = <A, E extends { readonly reason: string }>(effect: Effect.Effect<A, E>, fallback: () => A) => effect.pipe(
    Effect.catchIf(error => error.reason !== 'conflict' && error.reason !== 'stale', error => Effect.sync(() => {
      if (!warned) unsaved(error.reason);
      warned = true;
      return fallback();
    })));
  return {
    places: unlessUsable(read(readPlaces, nothing), () => nothing),
    /** Plan against the places saved now, under the writer lock, so two dashboards never give away the same land. */
    settle: (plan: (saved: SavedLand) => SavedLand, shown: SavedLand) => unlessUsable(write(db => Effect.gen(function* () {
      const saved = yield* readPlaces(db);
      const places = plan(saved);
      if (places !== saved) yield* put(db, placesRevision, '', { format: 1, places: [...places] });
      return places;
    })), () => plan(shown)),
    /** Lots of each checkout. The reader checks the checksum and plans again if it does not match. */
    lots: {
      previous: (checkout: string) => Effect.runPromise(unlessUsable(read(db => Effect.gen(function* () {
        const row = yield* sql(() => hasRows(db)
          ? db.prepare('SELECT record FROM tracedecay_decisions WHERE project=? AND path=?').get(landProject, checkout) : undefined);
        return row && (yield* decodeLots(row.record).pipe(Effect.mapError(() => new ConversationError({ reason: 'invalid-record' }))));
      }), undefined), () => undefined)),
      save: (lots: Lots, signal: AbortSignal) => Effect.runPromise(unlessUsable(write(db => Effect.gen(function* () {
        const next = yield* sql(() => hasRows(db) ? db.prepare(`SELECT coalesce(max(revision) FILTER (WHERE path=?), max(revision) + 1) AS revision
          FROM tracedecay_decisions WHERE project=?`).get(lots[0], landProject)?.revision : undefined);
        yield* put(db, Number(next ?? placesRevision + 1), lots[0], lots);
      })), () => undefined), { signal }),
    },
  };
}
