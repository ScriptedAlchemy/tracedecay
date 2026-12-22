import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import * as Semaphore from 'effect/Semaphore';
import { deadlineMs, defaultDeadlineMs, InvocationDeadline, layerInvocationDeadline } from './deadline.ts';

/** Without `maxWaiting`, reads queue until their own deadline. */
const ReadLimits = Schema.Struct({
  deadlineMs,
  maxWaiting: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type ReadLimits = typeof ReadLimits.Type;

/** The hosted worker answers one frame at a time, so an overlapping read is refused. */
export const workerReads: ReadLimits = Object.freeze({ deadlineMs: defaultDeadlineMs, maxWaiting: 0 });
/** MCP, LSP and SDK callers overlap, so their reads take turns. */
export const standaloneReads: ReadLimits = Object.freeze({ deadlineMs: defaultDeadlineMs });

export class ReaderBusy extends Schema.TaggedError<ReaderBusy>()('ReaderBusy', {
  maxWaiting: Schema.Int,
}) {}

/**
 * The deadline and queue for one retained reader. Each host supplies its own
 * limits. Put `exclusive` inside `within` so waiting spends the same budget.
 */
export function makeReads(limits: ReadLimits) {
  const { deadlineMs: budgetMs, maxWaiting = Infinity } = Schema.decodeUnknownSync(ReadLimits)(limits);
  const access = Semaphore.makeUnsafe(1);
  let admitted = 0;
  return {
    within: <A, E, R>(stage: string, read: Effect.Effect<A, E, R>) => Effect.gen(function* () {
      const deadline = yield* InvocationDeadline;
      return yield* deadline.within(stage, read);
    }).pipe(Effect.provide(layerInvocationDeadline(budgetMs))),
    // An interrupted read keeps its place until its native work has settled.
    exclusive: <A, E, R>(read: Effect.Effect<A, E, R>): Effect.Effect<A, E | ReaderBusy, R> =>
      Effect.acquireUseRelease(
        Effect.suspend(() => {
          if (admitted > maxWaiting) return Effect.fail(new ReaderBusy({ maxWaiting }));
          admitted++;
          return Effect.void;
        }),
        () => access.withPermit(read),
        () => Effect.sync(() => { admitted--; }),
      ),
  };
}

export type Reads = ReturnType<typeof makeReads>;
