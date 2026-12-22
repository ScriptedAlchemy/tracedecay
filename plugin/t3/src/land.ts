import {
  FeatureProjectStorage, FeatureProjectStorageError, FeatureProjectStorageWriter, type FeatureProjectStoragePage,
} from '@t3tools/plugin-api/feature-project-storage';
import { FeatureProjectWorker } from '@t3tools/plugin-api/feature-project-workers';
import * as Clock from 'effect/Clock';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Queue from 'effect/Queue';
import * as Schema from 'effect/Schema';
import * as Semaphore from 'effect/Semaphore';
import { landCoast, type LandClaim } from '../../../dashboard/src/workspaces/agents/squad/village/landClaims.ts';
import { LandRecord } from './schema.ts';

// Each project's own worker is the only writer of its place on the shared map.
// T3 keeps no record that spans projects, so the workers of an environment
// agree through this process and store the outcome with their own project. A
// claim holds numbers only. Land of a project the viewer cannot open is a gap.
const natural = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const positive = Schema.Int.check(Schema.isGreaterThan(0));
const StoredLand = Schema.Struct({
  claim: LandRecord,
  /** The first gate and band no project had used, so a place this viewer cannot see is never assigned twice. */
  coast: Schema.Struct({ gate: natural, band: positive }),
});
export const landCollection = { localId: 'land', schemaVersion: 1, minimumReaderVersion: 1, migrations: [] } as const;
export const landStorage = { declaration: landCollection, schema: StoredLand, migrations: [] };
type Census = { member: string | undefined; files: number | undefined; more: boolean; reply: Deferred.Deferred<LandClaim, FeatureProjectStorageError> };
type Coast = {
  land: ReturnType<typeof landCoast>;
  lock: Semaphore.Semaphore;
  adopted: number;
  workers: Map<string, Queue.Queue<Census | 'coast'>>;
};
const coasts = new Map<string, Coast>();
function coastOf(environmentId: string) {
  let coast = coasts.get(environmentId);
  if (!coast) coasts.set(environmentId, coast = {
    land: landCoast(), lock: Semaphore.makeUnsafe(1), adopted: 0, workers: new Map(),
  });
  return coast;
}

const key = 'place';
/** A checkout inside the project has a place of its own, saved with the project. */
const keyOf = (member: string | undefined) => member === undefined ? key : key + '/' + member;
const claimant = (projectId: string, member: string | undefined) => member === undefined ? projectId : JSON.stringify([projectId, member]);
/** T3 lists 129 checkouts at most. Places of the ones that left are kept too. */
const maxPlaces = 512;
/** Workers restore their claims together at startup. A new project waits for them. */
const quietMillis = 1500;
const unavailable = () => new FeatureProjectStorageError({ reason: 'unavailable' });
const decode = Schema.decodeUnknownEffect(StoredLand);

export const keepLand = Effect.gen(function* () {
  const { project: { environmentId, projectId }, generation } = yield* FeatureProjectWorker;
  const storage = yield* FeatureProjectStorage;
  const writer = yield* FeatureProjectStorageWriter;
  const coast = coastOf(environmentId);
  const { land } = coast;
  const written = new Map<string, typeof StoredLand.Type>();
  let revision = 0;
  let cursor: FeatureProjectStoragePage['nextCursor'];
  do {
    const page: FeatureProjectStoragePage = yield* storage.list(landCollection.localId, { prefix: key, limit: 64, ...(cursor && { cursor }) });
    revision = page.revision;
    for (const record of page.records) {
      // A record this release cannot read is lost. That place then settles again.
      const stored = yield* decode(record.value).pipe(Effect.orElseSucceed(() => null));
      if (!stored) continue;
      written.set(record.key, stored);
      const member = record.key === key ? undefined : record.key.slice(key.length + 1);
      land.adopt(claimant(projectId, member), stored.claim, stored.coast);
    }
    cursor = page.complete ? undefined : page.nextCursor;
  } while (cursor);
  coast.adopted = yield* Clock.currentTimeMillis;

  const save = Effect.fn('TraceDecay.saveLand')(function* (key: string, claim: LandClaim, mark: ReturnType<typeof landCoast>['mark']) {
    const value = { claim, coast: mark };
    if (JSON.stringify(written.get(key)) === JSON.stringify(value)) return;
    if (!written.has(key) && written.size >= maxPlaces) return yield* unavailable();
    const committed = yield* writer.commit(landCollection.localId, {
      mutationId: `${generation}.land.${revision}`, expectedRevision: revision, changes: [{ type: 'put', key, value }],
    });
    revision = committed.revision;
    written.set(key, value);
  });
  const settle = Effect.fn('TraceDecay.settleLand')(function* ({ member, files, more }: Census) {
    const id = claimant(projectId, member);
    while (!land.get(id)) {
      const wait = coast.adopted + quietMillis - (yield* Clock.currentTimeMillis);
      if (wait <= 0) break;
      yield* Effect.sleep(wait);
    }
    return yield* coast.lock.withPermits(1)(Effect.gen(function* () {
      const held = land.get(id);
      // An entrance stands on its own shore, so it has to know how much land that is.
      if (member !== undefined && !held && files === undefined) return yield* unavailable();
      const claim = land.propose(id, files, yield* Clock.currentTimeMillis, more, member !== undefined);
      if (claim === held) return claim;
      // Storage decides. The process learns of a claim only once it is durable.
      const preview = landCoast();
      preview.adopt(id, claim, land.mark);
      yield* save(keyOf(member), claim, preview.mark);
      land.adopt(id, claim);
      for (const [id, inbox] of coast.workers) if (id !== projectId) Queue.offerUnsafe(inbox, 'coast');
      return claim;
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
  member?: string,
) {
  const coast = coastOf(scope.environmentId);
  const held = coast.land.get(claimant(scope.projectId, member));
  if (held?.land.length && !more) return held;
  // A project whose files cannot be counted still has its gate.
  const files = Option.getOrUndefined(yield* Effect.option(census));
  const inbox = coast.workers.get(scope.projectId);
  if (!inbox) return yield* unavailable();
  const reply = yield* Deferred.make<LandClaim, FeatureProjectStorageError>();
  yield* Queue.offer(inbox, { member, files, more, reply });
  return yield* Deferred.await(reply).pipe(Effect.timeoutOrElse({ duration: '10 seconds', orElse: () => Effect.fail(unavailable()) }));
});
