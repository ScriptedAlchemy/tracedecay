import * as Clock from 'effect/Clock';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import { answers, isUnattended } from './core/scanRules.ts';

/** How long one request keeps the worker of its project reading. The panel asks again every five seconds. */
export const readerLeaseMs = 30_000;

/** The clock of every wait and retry. It never goes back. */
export const nowMs = Effect.map(Clock.monotonicTimeNanos, nanos => Number(nanos) / 1e6);

type Want = { readonly threadId: string | null; readonly at: number; readonly current: Deferred.Deferred<void> };
/** What the readers of one project's roster ask of its worker. Nobody reads it, so the worker reads no thread. */
export type Demand = {
  until: number;
  /** Threads that a reader waits for. `null` stands for the whole roster. */
  readonly wants: Set<Want>;
  signal: Deferred.Deferred<void>;
};

const demands = new Map<string, Demand>();
export const projectKey = (scope: { readonly environmentId: string; readonly projectId: string }) =>
  JSON.stringify([scope.environmentId, scope.projectId]);
export function demandFor(key: string): Demand {
  let demand = demands.get(key);
  if (!demand) demands.set(key, demand = { until: -Infinity, wants: new Set(), signal: Deferred.makeUnsafe<void>() });
  return demand;
}

function wake(demand: Demand) {
  Deferred.doneUnsafe(demand.signal, Effect.void);
  demand.signal = Deferred.makeUnsafe<void>();
}

/** Keep the worker of this project reading for a while. */
export const askRoster = Effect.fn('TraceDecay.askRoster')(function* (key: string, leaseMs: number = readerLeaseMs) {
  const demand = demandFor(key);
  const now = yield* nowMs;
  const idle = isUnattended(demand.until, now);
  demand.until = Math.max(demand.until, now + leaseMs);
  if (idle) wake(demand);
});

/** True once these threads, or the whole roster for `null`, were read after this request. False when that takes too long. */
export const awaitRoster = Effect.fn('TraceDecay.awaitRoster')(function* (
  key: string, threadIds: readonly string[] | null, waitMs: number,
) {
  yield* askRoster(key);
  const demand = demandFor(key);
  const at = yield* nowMs;
  const wants = (threadIds ?? [null]).map((threadId): Want => ({ threadId, at, current: Deferred.makeUnsafe<void>() }));
  for (const want of wants) demand.wants.add(want);
  wake(demand);
  return yield* Effect.forEach(wants, want => Deferred.await(want.current), { discard: true }).pipe(
    Effect.timeoutOption(waitMs), Effect.map(result => result._tag === 'Some'),
    Effect.ensuring(Effect.sync(() => { for (const want of wants) demand.wants.delete(want); })));
});

/** Answer the requests up to `at` whose thread, or whole roster for `null`, is saved as of then. */
export function settleWants(demand: Demand, at: number, current: (threadId: string | null) => boolean) {
  for (const want of demand.wants) {
    if (!answers(want, at, current)) continue;
    demand.wants.delete(want);
    Deferred.doneUnsafe(want.current, Effect.void);
  }
}

export const untilAsked = Effect.fn('TraceDecay.untilAsked')(function* (demand: Demand) {
  while (isUnattended(demand.until, yield* nowMs)) yield* Deferred.await(demand.signal);
});
