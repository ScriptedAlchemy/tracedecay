import type { RunId } from '@t3tools/contracts';
import { FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import * as Cause from 'effect/Cause';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Option from 'effect/Option';
import * as Scope from 'effect/Scope';

/**
 * One summary task works on a thread at a time, from its start until T3 has committed its result.
 *
 * T3 discards an answer, and still counts a refused request, when another task commits the thread's
 * summary state in between. T3 runs all of these tasks in one process and commits a result before it
 * closes the task's scope, so the turn ends there.
 */
interface Summary { readonly runId: RunId; readonly ordinal: number; readonly completedAt: string }
interface Turn { readonly runId: RunId; summary?: Summary; readonly ended: Deferred.Deferred<void>; tasks: number; waiting: number }
interface Promised { readonly runId: RunId; readonly taken: Deferred.Deferred<void>; readonly until: number }
const turns = new Map<string, Turn>();
const promised = new Map<string, Promised>();
// The last task that ended in each thread, and the state revision that T3's last commit was made on. Revisions
// only compare within one activation of the plugin.
const last = new Map<string, { readonly ticket: string | undefined; readonly activation: string; readonly committed: number | undefined }>();
// T3 retries at once unless its slots are full. A task that never returns must not hold up the thread.
const promiseMs = 10_000;
// T3 retries at once and still writes to a thread for a moment after a run ends. It accepts no result that
// overlaps a write, so without a pause one burst of writes uses up every attempt.
const retryPausesMs = [500, 3_000];

/** True when the task that held this ticket ended. If the thread's state still names the ticket, that
 * task saved no result, and nothing else will continue its run. */
export const taskEnded = (thread: string, ticket: string | undefined) => ticket !== undefined && last.get(thread)?.ticket === ticket;

// Failed and interrupted finalizations also take the lock. Only a verified
// summary can be parked by Stop, including a first task before its settlement.
export const workingSummary = (thread: string) => turns.get(thread)?.summary;
export function identifySummary(thread: string, summary: Summary) {
  const turn = turns.get(thread);
  if (turn?.runId === summary.runId) turn.summary = summary;
}

export const threadBusy = (thread: string) => turns.has(thread) || (promised.get(thread)?.until ?? 0) > Date.now();

interface SummaryTask {
  readonly thread: string; readonly runId: RunId; readonly ticket: string | undefined;
  readonly activation: string; readonly revision: number; readonly attempt?: number; readonly retries: boolean;
}

const takeTurn = Effect.fn('TraceDecay.takeSummaryTurn')(function* ({ thread, runId, ticket, activation, revision }: SummaryTask) {
  let waited = false;
  for (;;) {
    const turn = turns.get(thread);
    // T3 never overlaps two tasks of one run, but the next can start while the last one is closing.
    if (turn && (turn.runId !== runId || turn.waiting > 0)) {
      waited = true;
      turn.waiting++;
      yield* Deferred.await(turn.ended).pipe(Effect.ensuring(Effect.sync(() => { turn.waiting--; })));
      continue;
    }
    const next = promised.get(thread);
    if (next && next.runId !== runId) {
      waited = true;
      const taken = yield* Deferred.await(next.taken).pipe(Effect.timeoutOption(Math.max(0, next.until - Date.now())));
      if (Option.isNone(taken) && promised.get(thread) === next) promised.delete(thread);
      continue;
    }
    const own = turn ?? { runId, ended: Deferred.makeUnsafe<void>(), tasks: 0, waiting: 0 };
    own.tasks++;
    turns.set(thread, own);
    promised.delete(thread);
    if (next) yield* Deferred.succeed(next.taken, undefined);
    // T3 can read a task's state before the last commit and start the task after that turn.
    const previous = last.get(thread);
    const outdated = previous?.activation === activation && previous.committed !== undefined && revision <= previous.committed;
    const release = (committed: boolean) => Effect.suspend(() => {
      own.tasks--;
      // A task that saved nothing leaves the last commit in force for the tasks that missed it.
      const kept = last.get(thread);
      last.set(thread, { ticket, activation,
        committed: committed ? revision : kept?.activation === activation ? kept.committed : undefined });
      if (own.tasks > 0) return Effect.void;
      if (turns.get(thread) === own) turns.delete(thread);
      return Effect.asVoid(Deferred.succeed(own.ended, undefined));
    });
    return { outdated: waited || outdated, release };
  }
});

/** Runs a summary task in its thread's turn. T3 reads the thread's state before it starts the task, so
 * a task that waited or missed a commit fails at once, and its retry gets the current state. A task that
 * fails as stale keeps the next turn for its retry, so no other task takes it for ended. The pause before
 * that retry also follows a result that T3 did not accept. */
export const inThreadTurn = <A, E, R>(turn: SummaryTask, task: Effect.Effect<A, E, R>) => Effect.uninterruptibleMask(restore => Effect.gen(function* () {
  const { thread, runId, attempt = 1, retries } = turn;
  const { outdated, release } = yield* restore(takeTurn(turn));
  const scope = yield* Effect.serviceOption(Scope.Scope);
  const promise = () => promised.set(thread, { runId, taken: Deferred.makeUnsafe<void>(), until: Date.now() + promiseMs });
  if (Option.isSome(scope)) yield* Scope.addFinalizerExit(scope.value, exit => {
    const pauses = retries && !outdated && Exit.isFailure(exit) && !Cause.hasInterrupts(exit.cause);
    return (pauses ? Effect.interruptible(Effect.sleep(retryPausesMs[attempt - 1] ?? 0)).pipe(
      Effect.andThen(Effect.sync(promise)),
      // Stop also cancels the retry, so nothing keeps the turn.
      Effect.onInterrupt(() => Effect.sync(() => { promised.delete(thread); }))) : Effect.void).pipe(Effect.ensuring(release(Exit.isSuccess(exit))));
  });
  const settle = Option.isSome(scope) ? Effect.void : release(false);
  const work: Effect.Effect<A, E | FeatureEvidenceError, R> = outdated && retries ? Effect.fail(new FeatureEvidenceError({ reason: 'stale' })) : restore(task);
  return yield* work.pipe(
    Effect.tapError(error => Effect.sync(() => {
      if (retries && error instanceof FeatureEvidenceError && error.reason === 'stale') promise();
    })),
    Effect.ensuring(settle));
}));
