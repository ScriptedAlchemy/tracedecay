import * as Effect from 'effect/Effect';

/** Re-read the authority that issued a consent and evidence binding. */
export const assertGenerationBinding = <E, R>(
  expected: string,
  readCurrent: Effect.Effect<string | null, E, R>,
  stale: () => E,
) => Effect.flatMap(readCurrent, current => current === expected ? Effect.void : Effect.fail(stale()));

/**
 * An observed response is checkpointed before the next cancellation boundary.
 * The transport remains interruptible and owns its durable dispatch reservation.
 */
export const checkpointGeneration = <A, E, E2, R, R2>(
  dispatch: Effect.Effect<A, E, R>,
  checkpoint: (answer: A) => Effect.Effect<void, E2, R2>,
) => Effect.uninterruptibleMask(restore => restore(dispatch).pipe(
  Effect.tap(answer => Effect.suspend(() => checkpoint(answer))),
));
