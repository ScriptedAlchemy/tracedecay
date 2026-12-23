import {
  FeatureProjectStorage, FeatureProjectStorageError, FeatureProjectStorageWriter,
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
type Census = { files: number | undefined; more: boolean; reply: Deferred.Deferred<LandClaim, FeatureProjectStorageError> };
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
  const saved = yield* storage.read(landCollection.localId, key);
  // A record this release cannot read is lost. The project then settles again.
  const stored = saved.record && (yield* decode(saved.record.value).pipe(Effect.orElseSucceed(() => null)));
  let revision = saved.revision;
  let written = stored ?? undefined;
  land.adopt(projectId, stored?.claim, stored?.coast);
  coast.adopted = yield* Clock.currentTimeMillis;

  const save = Effect.fn('TraceDecay.saveLand')(function* (claim: LandClaim, mark: ReturnType<typeof landCoast>['mark']) {
    const value = { claim, coast: mark };
    if (JSON.stringify(written) === JSON.stringify(value)) return;
    const committed = yield* writer.commit(landCollection.localId, {
      mutationId: `${generation}.land.${revision}`, expectedRevision: revision, changes: [{ type: 'put', key, value }],
    });
    revision = committed.revision;
    written = value;
  });
  const settle = Effect.fn('TraceDecay.settleLand')(function* ({ files, more }: Census) {
    while (!land.get(projectId)) {
      const wait = coast.adopted + quietMillis - (yield* Clock.currentTimeMillis);
      if (wait <= 0) break;
      yield* Effect.sleep(wait);
    }
    return yield* coast.lock.withPermits(1)(Effect.gen(function* () {
      const held = land.get(projectId);
      const claim = land.propose(projectId, files, yield* Clock.currentTimeMillis, more);
      if (claim === held) return claim;
      // Storage decides. The process learns of a claim only once it is durable.
      const preview = landCoast();
      preview.adopt(projectId, claim, land.mark);
      yield* save(claim, preview.mark);
      land.adopt(projectId, claim);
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
      if (claim) yield* save(claim, land.mark);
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
) {
  const coast = coastOf(scope.environmentId);
  const held = coast.land.get(scope.projectId);
  if (held?.land.length && !more) return held;
  // A project whose files cannot be counted still has its gate.
  const files = Option.getOrUndefined(yield* Effect.option(census));
  const inbox = coast.workers.get(scope.projectId);
  if (!inbox) return yield* unavailable();
  const reply = yield* Deferred.make<LandClaim, FeatureProjectStorageError>();
  yield* Queue.offer(inbox, { files, more, reply });
  return yield* Deferred.await(reply).pipe(Effect.timeoutOrElse({ duration: '10 seconds', orElse: () => Effect.fail(unavailable()) }));
});
