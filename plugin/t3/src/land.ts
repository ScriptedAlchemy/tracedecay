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
import { CheckoutMark } from './core/survey.ts';

// Each project's own worker is the only writer of its place on the shared map.
// T3 keeps no record that spans projects, so the workers of an environment
// agree through this process and store the outcome with their own project. A
// claim holds numbers only. Land of a project the viewer cannot open is a gap.
//
// A record is `{ claim, coast }`. `coast` is the first gate and band no project
// had used, so a place this viewer cannot see is never assigned twice. A
// checkout inside the project adds `checkout`, which recognises it, and `place`,
// the key of the place in the project where it last stood.
export const landCollection = { localId: 'land', schemaVersion: 1, minimumReaderVersion: 1, migrations: [] } as const;
// A stricter schema would hide a newer record, which must be told from a missing one.
export const landStorage = { declaration: landCollection, schema: Schema.Json, migrations: [] };
type Mark = typeof CheckoutMark.Type;
type Member = { readonly key: string; readonly checkout: Mark };
/** The saved marks, by ID, that were compared with the checkout, and whether it replaces that repository. */
type Verdicts = ReadonlyMap<string, boolean>;
type Refusal = 'unavailable' | 'incompatible';
/** `compare` asks the reader to compare that mark first. */
type Settled = { readonly claim: LandClaim } | { readonly compare: Mark } | { readonly refused: Refusal };
type Census = { member: Member | undefined; files: number | undefined; more: boolean; verdicts: Verdicts;
  reply: Deferred.Deferred<Settled, FeatureProjectStorageError> };
/** One saved record of a checkout inside the project. */
type Held = { readonly place: string; readonly checkout?: Mark | undefined;
  /** False when another release has to read the claim. It is neither shown nor replaced. */
  readonly readable: boolean };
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
const markOf = Schema.decodeUnknownOption(CheckoutMark);
type Saved = { readonly claim?: unknown; readonly coast?: unknown; readonly checkout?: unknown; readonly place?: unknown };
const heldIn = (record: string, saved: Saved, readable: boolean): Held => ({
  place: typeof saved.place === 'string' ? saved.place : record.split('/')[1]!, checkout: Option.getOrUndefined(markOf(saved.checkout)),
  readable: readable && Option.isSome(markOf(saved.checkout)),
});

/**
 * The record of a checkout inside the project: the one that names its Git
 * folder, wherever that stands now, or else the one last seen at its place, if
 * this one replaces it: it holds the commit saved with the record, and the
 * original is certainly gone from the project. Any other repository at the same
 * place gets a record of its own, whichever is read first, and the first one
 * finds its land when it returns.
 */
function findRecord(places: Places, { key: place, checkout }: Member, verdicts: Verdicts): { readonly record: string } | { readonly compare: Mark } {
  for (const [record, held] of places) if (held.checkout?.id === checkout.id) return { record };
  // A repository that has moved on still owns its land, so only its last place counts.
  for (const [record, held] of places) if (held.place === place) {
    const saved = held.checkout;
    // A record that cannot say whose it is belongs to a newer release.
    if (!saved || verdicts.get(saved.id)) return { record };
    // One that had no commit yet leaves nothing to recognise it by.
    if (saved.commit && !verdicts.has(saved.id)) return { compare: saved };
  }
  const free = `${key}/${place}`;
  let record = free;
  for (let n = 0; places.has(record); n++) record = `${free}/${checkout.id}/${n}`;
  return { record };
}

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
      if (record.key !== key) places.set(record.key, heldIn(record.key, saved, readable));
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
      ...(member && { checkout: over(before?.checkout, member.checkout), place: member.key }) }) as FeatureProjectStorageJson;
    if (JSON.stringify(before) === JSON.stringify(value)) return;
    const committed = yield* writer.commit(landCollection.localId, {
      mutationId: `${generation}.land.${revision}`, expectedRevision: revision, changes: [{ type: 'put', key: record, value }],
    });
    revision = committed.revision;
    written.set(record, value as Saved);
  });
  const settle = Effect.fn('TraceDecay.settleLand')(function* ({ member, files, more, verdicts }: Census) {
    const found = member ? findRecord(places, member, verdicts) : { record: key };
    if ('compare' in found) return found satisfies Settled;
    const { record } = found, held = places.get(record), id = claimant(projectId, record);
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
      // The first commit recognises more later copies than a newer one would.
      const known = held?.checkout?.commit && held.checkout.id === member?.checkout.id ? held.checkout : member?.checkout;
      if (claim === before && held?.place === member?.key && held?.checkout?.id === known?.id && held?.checkout?.commit === known?.commit)
        return { claim } satisfies Settled;
      // Storage decides. The process learns of a claim only once it is durable.
      preview.adopt(id, claim);
      yield* save(record, claim, preview.mark, member && { key: member.key, checkout: known! });
      land.adopt(id, claim);
      if (member) places.set(record, { place: member.key, checkout: known, readable: true });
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

/** Answer from the settled place, or have the project's worker settle one for this census. */
export const readLand = Effect.fn('TraceDecay.readLand')(function* <E, R>(
  scope: { environmentId: string; projectId: string }, more: boolean, census: Effect.Effect<number, E, R>,
  member?: Member & {
    /** Whether this checkout stands in for one that is certainly gone. It fails while that cannot be told, and is asked again. */
    readonly replaces: (original: { readonly id: string; readonly commit: string }) => Effect.Effect<boolean, FeatureProjectStorageError> },
) {
  const coast = coastOf(scope.environmentId);
  const refuse = (reason: Refusal) => new FeatureProjectStorageError({ reason });
  if (coast.newer.has(scope.projectId)) return yield* refuse('incompatible');
  const found = member ? findRecord(coast.places.get(scope.projectId) ?? new Map(), member, new Map()) : { record: key };
  if ('record' in found && !more) {
    const claim = coast.land.get(claimant(scope.projectId, found.record)), held = coast.places.get(scope.projectId)?.get(found.record);
    if (claim?.land.length && (!member || held?.place === member.key && held.checkout?.id === member.checkout.id &&
        (held.checkout.commit || !member.checkout.commit))) return claim;
  }
  // A project whose files cannot be counted still has its gate.
  const files = Option.getOrUndefined(yield* Effect.option(census));
  const inbox = coast.workers.get(scope.projectId);
  if (!inbox) return yield* unavailable();
  const verdicts = new Map<string, boolean>();
  // Each round compares one more repository that last stood at this place.
  for (let round = 0; round <= maxPlaces; round++) {
    const reply = yield* Deferred.make<Settled, FeatureProjectStorageError>();
    yield* Queue.offer(inbox, { member, files, more, verdicts: new Map(verdicts), reply });
    const settled = yield* Deferred.await(reply).pipe(Effect.timeoutOrElse({ duration: '10 seconds', orElse: () => Effect.fail(unavailable()) }));
    if ('claim' in settled) return settled.claim;
    if ('refused' in settled) return yield* refuse(settled.refused);
    const { id, commit } = settled.compare;
    verdicts.set(id, !!commit && !!member && (yield* member.replaces({ id, commit })));
  }
  return yield* unavailable();
});
