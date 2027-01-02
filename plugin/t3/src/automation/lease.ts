import * as Clock from 'effect/Clock';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Schedule from 'effect/Schedule';
import * as Semaphore from 'effect/Semaphore';
import { AutomationError } from './contracts.ts';
import { recoverAutomation } from './recovery.ts';
import { AutomationLeaseOwner, FenceFilePublication, RunLedger } from './runLedger.ts';
import { leaseEntry } from './summaryDispatch.ts';
import { SummaryQueue } from './summaryQueue.ts';

export type AutomationLeaseOptions = {
  /** Unique per process instance. */
  readonly owner: string;
  readonly leaseTtlMs: number;
  readonly historyOwner?: string | null;
};

export interface AutomationLease {
  readonly owner: string;
  /**
   * Runs `work` as the store's only writer. Guarded effects run one at a time.
   * Losing the lease or closing its scope interrupts `work`, whose runners
   * settle their own reservations, and fails with `stale`.
   */
  readonly guard: <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E | AutomationError, R>;
  /** Fails `stale` once the lease is lost or its scope begins to close. */
  readonly lost: Effect.Effect<never, AutomationError>;
}

const stale = () => new AutomationError({ reason: 'stale' });

/**
 * Takes the store's automation lease for the current scope. Acquisition fails
 * `busy` while another live owner holds it. The previous holder's open work is
 * recovered before any guarded effect runs. The lease is renewed every third
 * of its lifetime; a renewal that meets a briefly locked file retries until
 * the next renewal is due, so a concurrent reader never costs the lease.
 * Closing the scope stops new work, waits for guarded work to settle, stops
 * renewal and only then releases the lease, so no other process can recover a
 * run this process is still settling.
 */
export const acquireAutomationLease = Effect.fn('TraceDecay.acquireAutomationLease')(function* (options: AutomationLeaseOptions) {
  const { owner, leaseTtlMs } = options;
  if (!owner || !Number.isSafeInteger(leaseTtlMs) || leaseTtlMs < 3)
    return yield* new AutomationError({ reason: 'invalid-input' });
  const ledger = yield* RunLedger;
  const third = Math.floor(leaseTtlMs / 3);
  const now = Clock.currentTimeMillis;

  yield* now.pipe(Effect.flatMap(nowMs => ledger.acquireLease(owner, nowMs, leaseTtlMs)));
  const stopped = yield* Deferred.make<never, AutomationError>();
  const commands = yield* Semaphore.make(1);

  // From here on a failure must release the lease taken above.
  return yield* Effect.gen(function* () {
    for (const step of leaseEntry) {
      if (step === 'recover') yield* recoverAutomation({ nowMs: yield* now }).pipe(Effect.provideService(AutomationLeaseOwner, owner));
      else if (options.historyOwner !== undefined) yield* (yield* SummaryQueue).verifyOwner(options.historyOwner);
    }

    const renew = now.pipe(
      Effect.flatMap(nowMs => ledger.renewLease(owner, nowMs, leaseTtlMs)),
      Effect.retry({
        while: error => error.reason === 'busy',
        times: 7,
        schedule: Schedule.spaced(Math.max(1, Math.floor(third / 8))),
      }),
    );
    const keepAlive = yield* Effect.sleep(third).pipe(
      Effect.andThen(renew),
      Effect.forever,
      Effect.catch(error => Deferred.fail(stopped, error.reason === 'stale' ? error : stale())),
      Effect.forkScoped,
    );

    yield* Effect.addFinalizer(() => Deferred.fail(stopped, stale()).pipe(
      Effect.andThen(commands.withPermit(Fiber.interrupt(keepAlive).pipe(
        Effect.andThen(ledger.releaseLease(owner).pipe(Effect.ignore)),
      ))),
    ));

    // Checked again once the permit is held: a lost or closing lease starts nothing.
    const live = Deferred.isDone(stopped).pipe(Effect.flatMap(done => done ? Effect.fail(stale()) : Effect.void));
    const lease: AutomationLease = {
      owner,
      guard: work => Effect.raceFirst(commands.withPermit(live.pipe(
        Effect.andThen(ledger.checkLease(owner)),
        Effect.andThen(work),
        Effect.provideService(FenceFilePublication, ledger.fenceFilePublication),
        Effect.provideService(AutomationLeaseOwner, owner),
      )), Deferred.await(stopped)),
      lost: Deferred.await(stopped),
    };
    return lease;
  }).pipe(Effect.onError(() => ledger.releaseLease(owner).pipe(Effect.ignore)));
});
