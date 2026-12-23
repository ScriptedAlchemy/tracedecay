import {
  FeatureProjectStorage, FeatureProjectStorageError, FeatureProjectStorageWriter,
  type FeatureProjectStorageJson, type FeatureProjectStoragePage,
} from '@t3tools/plugin-api/feature-project-storage';
import { FeatureProjectWorker } from '@t3tools/plugin-api/feature-project-workers';
import * as Clock from 'effect/Clock';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Queue from 'effect/Queue';
import * as Schema from 'effect/Schema';
import * as Semaphore from 'effect/Semaphore';
import { landCoast, validClaim, type LandClaim } from '../../../dashboard/src/workspaces/agents/squad/village/landClaims.ts';
import { claimIn, claimOver, markIn, over } from './core/landFormat.ts';
import { recordOf, type Holding } from './core/landRules.ts';

// Each project's own worker is the only writer of its place on the shared map.
// T3 keeps no record that spans projects, so the workers of an environment
// agree through this process and store the outcome with their own project. A
// claim holds numbers only. Land of a project the viewer cannot open is a gap.
//
// A record is `{ claim, coast }`. `coast` is the first gate and band no project
// had used, so a place this viewer cannot see is never assigned twice. A
// repository inside the project adds `map`, the saved map its streets stand on,
// and `checkout`, the Git folder that last stood there. Land follows the map.
export const landCollection = { localId: 'land', schemaVersion: 1, minimumReaderVersion: 1, migrations: [] } as const;
// A stricter schema would hide a newer record, which must be told from a missing one.
export const landStorage = { declaration: landCollection, schema: Schema.Json, migrations: [] };
/** The checkout inside the project that asks. An unsure one reads along on a map that may be another repository's. */
type Member = { readonly checkout: string; readonly map?: string | undefined; readonly unsure?: boolean | undefined };
type Refusal = 'unavailable' | 'incompatible';
type Settled = { readonly claim: LandClaim } | { readonly refused: Refusal };
type Census = { member: Member | undefined; files: number | undefined; more: boolean; reply: Deferred.Deferred<Settled, FeatureProjectStorageError> };
/** One saved record inside the project. An unreadable claim belongs to a newer release, and is neither shown nor replaced. */
type Held = Holding & { readonly readable: boolean };
type Places = Map<string, Held>;
type Coast = {
  land: ReturnType<typeof landCoast>;
  lock: Semaphore.Semaphore;
  adopted: number;
  /** The records of the checkouts inside each project, by storage key. */
  places: Map<string, Places>;
  workers: Map<string, Queue.Queue<Census | 'coast'>>;
  /** Projects whose place was saved by a newer release. It is neither shown elsewhere nor replaced. */
  newer: Set<string>;
};
const coasts = new Map<string, Coast>();
function coastOf(environmentId: string) {
  let coast = coasts.get(environmentId);
  if (!coast) coasts.set(environmentId, coast = {
    land: landCoast(), lock: Semaphore.makeUnsafe(1), adopted: 0, places: new Map(), workers: new Map(), newer: new Set(),
  });
  return coast;
}

const key = 'place';
const claimant = (projectId: string, record: string) => record === key ? projectId : JSON.stringify([projectId, record]);
/** T3 lists 129 checkouts at most. Places of the ones that left are kept too. */
const maxPlaces = 512;
/** Workers restore their claims together at startup. A new project waits for them. */
const quietMillis = 1500;
const unavailable = () => new FeatureProjectStorageError({ reason: 'unavailable' });
type Saved = { readonly claim?: unknown; readonly coast?: unknown; readonly checkout?: unknown; readonly map?: unknown };
const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;
const heldIn = (saved: Saved, readable: boolean): Held => ({
  map: text(saved.map), checkout: text(over(saved.checkout, {} as { id?: unknown }).id), readable,
});

export const keepLand = Effect.gen(function* () {
  const { project: { environmentId, projectId }, generation } = yield* FeatureProjectWorker;
  const storage = yield* FeatureProjectStorage;
  const writer = yield* FeatureProjectStorageWriter;
  const coast = coastOf(environmentId);
  const { land } = coast;
  const written = new Map<string, Saved>();
  const places: Places = new Map();
  let revision = 0;
  let cursor: FeatureProjectStoragePage['nextCursor'];
  do {
    const page: FeatureProjectStoragePage = yield* storage.list(landCollection.localId, { prefix: key, limit: 64, ...(cursor && { cursor }) });
    revision = page.revision;
    for (const record of page.records) {
      const saved = over(record.value, {}) as Saved;
      const claim = claimIn(saved.claim), mark = markIn(saved.coast), readable = !!claim && !!mark && validClaim(claim);
      written.set(record.key, saved);
      land.adopt(claimant(projectId, record.key), readable ? claim : undefined, mark);
      if (record.key !== key) places.set(record.key, heldIn(saved, readable));
      else if (!readable) coast.newer.add(projectId);
    }
    cursor = page.complete ? undefined : page.nextCursor;
  } while (cursor);
  coast.places.set(projectId, places);
  coast.adopted = yield* Clock.currentTimeMillis;
  if (coast.newer.has(projectId)) {
    yield* Effect.addFinalizer(() => Effect.sync(() => { coast.newer.delete(projectId); }));
    yield* Effect.logWarning('A newer release saved the place of this project. It is left as it is.', { projectId });
    return yield* Effect.never;
  }

  const save = Effect.fn('TraceDecay.saveLand')(function* (record: string, claim: LandClaim, mark: ReturnType<typeof landCoast>['mark'], member?: Member) {
    const before = written.get(record);
    const value = over(before, { claim: claimOver(before?.claim, claim), coast: over(before?.coast, mark),
      ...(member?.map !== undefined && { map: member.map }),
      // One that may be another repository changes nothing the record says about its own.
      ...(member && !member.unsure && { checkout: over(before?.checkout, { id: member.checkout }) }) }) as FeatureProjectStorageJson;
    if (JSON.stringify(before) === JSON.stringify(value)) return;
    const committed = yield* writer.commit(landCollection.localId, {
      mutationId: `${generation}.land.${revision}`, expectedRevision: revision, changes: [{ type: 'put', key: record, value }],
    });
    revision = committed.revision;
    written.set(record, value as Saved);
  });
  const settle = Effect.fn('TraceDecay.settleLand')(function* ({ member, files, more }: Census) {
    let record: string | undefined = key;
    if (member) {
      record = recordOf(places, member.checkout, member.map);
      // One that does not say whose it is may be this repository's. A second place beside it would split the two for good.
      if (!record && [...places.values()].some(held => !held.readable && !held.map && !held.checkout)) return { refused: 'incompatible' } satisfies Settled;
      const free = `${key}/${member.map ?? member.checkout}`;
      if (!record) for (let n = 0; places.has(record = n ? `${free}/${n}` : free); n++);
    }
    const held = places.get(record), id = claimant(projectId, record);
    if (held && !held.readable) return { refused: 'incompatible' } satisfies Settled;
    while (!land.get(id)) {
      const wait = coast.adopted + quietMillis - (yield* Clock.currentTimeMillis);
      if (wait <= 0) break;
      yield* Effect.sleep(wait);
    }
    return yield* coast.lock.withPermits(1)(Effect.gen(function* () {
      const before = land.get(id);
      // An entrance stands on its own shore, so it has to know how much land that is.
      if (member && !before && files === undefined) return { refused: 'unavailable' } satisfies Settled;
      if (!written.has(record) && written.size >= maxPlaces) return { refused: 'unavailable' } satisfies Settled;
      const preview = landCoast();
      preview.adopt(id, before, land.mark);
      const claim = preview.propose(id, files, yield* Clock.currentTimeMillis, more, member !== undefined);
      const next = member && { map: member.map ?? held?.map, checkout: member.unsure ? held?.checkout : member.checkout };
      if (claim === before && held?.map === next?.map && held?.checkout === next?.checkout) return { claim } satisfies Settled;
      // Storage decides. The process learns of a claim only once it is durable.
      preview.adopt(id, claim);
      yield* save(record, claim, preview.mark, member);
      land.adopt(id, claim);
      if (next) places.set(record, { ...next, readable: true });
      for (const [id, inbox] of coast.workers) if (id !== projectId) Queue.offerUnsafe(inbox, 'coast');
      return { claim } satisfies Settled;
    }));
  });

  const inbox = yield* Queue.unbounded<Census | 'coast'>();
  yield* Effect.acquireRelease(
    Effect.sync(() => { coast.workers.set(projectId, inbox); }),
    () => Effect.sync(() => { if (coast.workers.get(projectId) === inbox) coast.workers.delete(projectId); }),
  );
  while (true) {
    const message = yield* Queue.take(inbox);
    if (message === 'coast') {
      const claim = land.get(projectId);
      if (claim) yield* save(key, claim, land.mark);
      continue;
    }
    const outcome = yield* Effect.exit(settle(message));
    yield* Deferred.done(message.reply, outcome);
    if (outcome._tag === 'Failure') return yield* outcome;
  }
});

type Counted = { readonly files: number; readonly map?: string | undefined; readonly unsure?: boolean | undefined;
  /** Storage did not take the map just now, so the next read may still learn whose it is. */
  readonly later?: boolean };

/**
 * Answer from the settled place, or have the project's worker settle one for
 * this census. Which map a member stands on is asked for each time: a map can
 * pass to a new clone, and land must never stay behind with the old one.
 */
export const readLand = Effect.fn('TraceDecay.readLand')(function* <E, R, F = never, Q = never>(
  scope: { environmentId: string; projectId: string }, more: boolean, census: Effect.Effect<Counted, E, R>,
  /** `saved` is the map that names this Git folder. A linked worktree shares its repository's, and has land of its own. */
  member?: { readonly checkout: string; readonly linked?: boolean | undefined; readonly saved: Effect.Effect<string | undefined, F, Q> },
) {
  const coast = coastOf(scope.environmentId);
  const refuse = (reason: Refusal) => new FeatureProjectStorageError({ reason });
  if (coast.newer.has(scope.projectId)) return yield* refuse('incompatible');
  let map = member && !member.linked ? yield* member.saved : undefined;
  if (!more && (!member || map !== undefined || member.linked)) {
    const places = coast.places.get(scope.projectId);
    const record = member ? recordOf(places ?? [], member.checkout, map) : key, held = record === undefined ? undefined : places?.get(record);
    const claim = record === undefined ? undefined : coast.land.get(claimant(scope.projectId, record));
    if (claim?.land.length && (!member || held?.map === map && held?.checkout === member.checkout)) return claim;
  }
  // A project whose files cannot be counted still has its gate.
  const counted = Option.getOrUndefined(yield* Effect.option(census));
  if (member && !member.linked && map === undefined) {
    if (!counted || counted.later && counted.map === undefined) return yield* refuse('unavailable');
    map = counted.map;
  }
  const inbox = coast.workers.get(scope.projectId);
  if (!inbox) return yield* unavailable();
  const reply = yield* Deferred.make<Settled, FeatureProjectStorageError>();
  yield* Queue.offer(inbox, { files: counted?.files, more, reply,
    member: member && { checkout: member.checkout, map, unsure: map !== undefined && map === counted?.map && counted.unsure } });
  const settled = yield* Deferred.await(reply).pipe(Effect.timeoutOrElse({ duration: '10 seconds', orElse: () => Effect.fail(unavailable()) }));
  return 'claim' in settled ? settled.claim : yield* refuse(settled.refused);
});
