import * as Cause from 'effect/Cause';
import * as Clock from 'effect/Clock';
import * as Context from 'effect/Context';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Random from 'effect/Random';
import * as Schema from 'effect/Schema';

const positive = Schema.Int.check(Schema.isGreaterThan(0));

export class DeadlineExceeded extends Schema.TaggedError<DeadlineExceeded>()('DeadlineExceeded', {
  stage: Schema.String.check(Schema.isBetweenLength(1, 64)),
  budgetMs: positive,
  elapsedMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
}) {}

export const deadlineMs = positive.check(Schema.isLessThanOrEqualTo(600_000));
export const defaultDeadlineMs = 120_000;

export class InvocationDeadline extends Context.Service<InvocationDeadline, {
  readonly budgetMs: number;
  readonly remaining: Effect.Effect<Duration.Duration>;
  readonly within: <A, E, R>(stage: string, effect: Effect.Effect<A, E, R>) =>
    Effect.Effect<A, E | DeadlineExceeded, R>;
}>()('tracedecay/InvocationDeadline') {}

export const layerInvocationDeadline = (budgetMs: number) => Layer.effect(
  InvocationDeadline,
  Effect.gen(function* () {
    const started = yield* Clock.monotonicTimeNanos;
    const budget = Duration.millis(budgetMs);
    const elapsed = Effect.map(Clock.monotonicTimeNanos, now => Duration.nanos(now - started));
    const remaining = Effect.map(elapsed, time => Duration.max(Duration.zero, Duration.subtract(budget, time)));
    const exceeded = (stage: string) => Effect.flatMap(elapsed, time =>
      Effect.fail(new DeadlineExceeded({ stage, budgetMs, elapsedMs: Math.floor(Duration.toMillis(time)) })));

    return InvocationDeadline.of({
      budgetMs,
      remaining,
      within: (stage, effect) => Effect.flatMap(remaining, duration => {
        if (Duration.isZero(duration)) return exceeded(stage);
        return Effect.timeoutOrElse(
          Effect.tap(effect, () => Effect.flatMap(remaining, left =>
            Duration.isZero(left) ? exceeded(stage) : Effect.void)),
          { duration, orElse: () => exceeded(stage) },
        );
      }),
    });
  }),
);

export function retryWithinDeadline<A, E, R>(
  stage: string,
  effect: Effect.Effect<A, E, R>,
  { retryable, times = 3, base = 25 }: {
    readonly retryable: (error: E) => boolean;
    readonly times?: number;
    readonly base?: Duration.Input;
  },
): Effect.Effect<A, E | DeadlineExceeded, R | InvocationDeadline> {
  return Effect.gen(function* () {
    const deadline = yield* InvocationDeadline;
    const attempt = deadline.within(stage, Effect.exit(effect));
    let delayMs = Duration.toMillis(base);
    for (let retries = 0; ; retries++) {
      const result = yield* attempt;
      if (result._tag === 'Success') return result.value;
      const { reasons } = result.cause;
      if (retries >= times || !reasons.length || !reasons.every(Cause.isFailReason) ||
          reasons.some(({ error }) => error instanceof DeadlineExceeded) ||
          !reasons.every(({ error }) => retryable(error))) {
        return yield* result;
      }

      const jitter = yield* Random.nextBetween(0.8, 1.2);
      const delay = Duration.millis(delayMs * jitter);
      const remaining = yield* deadline.remaining;
      if (!Duration.isZero(remaining) && Duration.isGreaterThan(delay, remaining)) {
        const elapsed = Duration.subtract(Duration.millis(deadline.budgetMs), remaining);
        return yield* new DeadlineExceeded({
          stage,
          budgetMs: deadline.budgetMs,
          elapsedMs: Math.floor(Duration.toMillis(elapsed)),
        });
      }
      yield* deadline.within(stage, Effect.sleep(delay));
      delayMs *= 2;
    }
  });
}

export function deadlineState(error: unknown) {
  if (!(error instanceof DeadlineExceeded)) return undefined;
  const { stage, budgetMs, elapsedMs } = error;
  return { state: 'deadline-exceeded' as const, stage, budgetMs, elapsedMs };
}
