import * as Effect from 'effect/Effect';
import type { AutomationSettings } from './contracts.ts';

export function generationRefusal(settings: AutomationSettings, paid: boolean) {
  if (!settings.enabled) return 'automation-disabled';
  if (settings.backend === null) return 'backend-unconfigured';
  if (paid && settings.paidGeneration !== 'allowed') return 'paid-refused';
  return null;
}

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
