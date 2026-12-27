import {
  FeatureGeneration, FeatureGenerationError, type FeatureGenerationRequest, type FeatureProviderRequest, type FeatureProviderSelection,
} from '@t3tools/plugin-api/feature-generation';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import { sameProviderChoice, type GenerationRefusal } from '../generationModel.ts';
import { assertGenerationBinding, checkpointGeneration } from './generationAdmission.ts';

export const providerIsAvailable = Effect.fn('TraceDecay.providerIsAvailable')(function* (choice: FeatureProviderSelection) {
  const { provider } = yield* FeatureGeneration;
  if (!provider) return false;
  return yield* provider.models.pipe(
    Effect.map(models => models.some(model => sameProviderChoice(model, choice))),
    Effect.orElseSucceed(() => false),
  );
});

/** T3 installs this on its task-scoped generation service when adapters can
 * run an evidence fence at the actual provider transport boundary. */
export interface HostedDispatchAdmission {
  readonly withDispatchAdmission: <A, E, R>(
    beforeDispatch: Effect.Effect<void, FeatureGenerationError>,
    operation: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
}

type HostedRequest<A> =
  | { readonly route: 'provider'; readonly request: FeatureProviderRequest<A> }
  | { readonly route: 'configured'; readonly request: FeatureGenerationRequest<A> };

/** The hosted workflow's existing step or review receipt. */
export type HostedGenerationReceipt<A> =
  | { readonly state: 'ready' }
  | { readonly state: 'completed'; readonly output: A }
  | { readonly state: 'uncertain' };

export type HostedGenerationResult<A> =
  | { readonly state: 'ready'; readonly output: A }
  // `claimed`: T3 already counted this task's one call without sending it. A new task can send it.
  | { readonly state: 'refused'; readonly reason: GenerationRefusal; readonly code: string; readonly claimed?: true }
  // `code` is T3's reason for ending a request that may have been sent. With `notSent`, T3 is certain that it was not.
  | { readonly state: 'uncertain'; readonly code?: string; readonly notSent?: true }
  | { readonly state: 'unavailable' | 'invalid-output' }
  | { readonly state: 'stale'; readonly dispatched: boolean };

// Older hosts never send the first two codes and their types omit them, so compare plain strings.
const refusalFor = (code: string): GenerationRefusal =>
  code === 'background-off' || code === 'daily-limit' ? code : 'not-started';
const stale = () => new FeatureGenerationError({ code: 'stale', retryable: false });
const hostAdmission = (service: FeatureGeneration['Service']) =>
  (service as FeatureGeneration['Service'] & Partial<HostedDispatchAdmission>).withDispatchAdmission;

/**
 * Runs one hosted task using T3's task-scoped route and dispatch ledger. The
 * caller's existing workflow receipt retains completed validated output across
 * publication retries. A task with an unresolved receipt never reaches T3.
 */
export const runHostedAutomationGeneration = Effect.fn('TraceDecay.runHostedAutomationGeneration')(function* <A, E, R>(
  input: HostedRequest<A> & {
    readonly binding: string;
    readonly readBinding: Effect.Effect<string | null, FeatureGenerationError, R>;
    readonly receipt: HostedGenerationReceipt<A>;
    readonly reserve: Effect.Effect<boolean, E, R>;
    /** Validate the answer's citations and bounds against the original input. */
    readonly accepts: (answer: A) => boolean;
    readonly checkpoint: (answer: A) => Effect.Effect<void, E, R>;
  },
): Effect.fn.Return<HostedGenerationResult<A>, E, FeatureGeneration | R> {
  if (input.receipt.state === 'uncertain') return { state: 'uncertain' };
  const current = assertGenerationBinding(input.binding, input.readBinding, stale);
  const generation = yield* FeatureGeneration;
  const withAdmission = hostAdmission(generation);
  const present = (output: A) => current.pipe(
    Effect.as({ state: 'ready', output } as const),
    Effect.catchTag('FeatureGenerationError', () => Effect.succeed({ state: 'stale', dispatched: true } as const)),
  );
  if (input.receipt.state === 'completed') return input.accepts(input.receipt.output)
    ? yield* present(input.receipt.output) : { state: 'invalid-output' };
  if (!withAdmission || (input.route === 'provider' && !generation.provider)) return { state: 'unavailable' };

  const admitted = yield* current.pipe(
    Effect.as(true),
    Effect.catchTag('FeatureGenerationError', () => Effect.succeed(false)),
  );
  if (!admitted) return { state: 'stale', dispatched: false };

  // Preserve the host task's Scope and Effect context while also exposing this
  // workflow's evidence fence at the final provider boundary.
  const context = yield* Effect.context<R>();
  const dispatch: { reservation?: Result.Result<boolean, E>; passed: boolean } = { passed: false };
  const beforeDispatch = Effect.gen(function* () {
    if (dispatch.reservation) return yield* stale();
    yield* current;
    const reservation = yield* Effect.result(input.reserve);
    dispatch.reservation = reservation;
    if (Result.isFailure(reservation) || !reservation.success) return yield* stale();
    yield* current;
    dispatch.passed = true;
  }).pipe(Effect.provideContext(context));
  const call = Effect.suspend(() => input.route === 'provider' && generation.provider
    ? generation.provider.generate(input.request)
    : input.route === 'configured' ? generation.generate(input.request)
      : Effect.fail(new FeatureGenerationError({ code: 'unsupported', retryable: false })));
  const returned = yield* checkpointGeneration(Effect.result(withAdmission(beforeDispatch, call)), result =>
    Result.isSuccess(result) && dispatch.passed && input.accepts(result.success)
      ? input.checkpoint(result.success) : Effect.void,
  );
  if (dispatch.reservation) {
    if (Result.isFailure(dispatch.reservation)) return yield* Effect.fail(dispatch.reservation.failure);
    if (!dispatch.reservation.success) return { state: 'uncertain' };
  }
  if (Result.isFailure(returned)) {
    const { code, notSent } = returned.failure;
    if (code === 'invalid-output') return { state: 'invalid-output' };
    if (!dispatch.passed && ['invalid-input', 'unsupported', 'unavailable'].includes(code))
      return { state: 'unavailable' };
    if (!dispatch.passed && code === 'stale') return { state: 'stale', dispatched: false };
    // The host runs the check before every send. Without a reservation there was no send. With one,
    // even a refusal can follow an earlier send of the same request, so it stays uncertain.
    if (!dispatch.reservation) return { state: 'refused', reason: refusalFor(code), code,
      ...((code as string) === 'dispatch-already-claimed' && { claimed: true as const }) };
    return { state: 'uncertain', code, ...(notSent && { notSent }) };
  }
  if (!dispatch.passed) return { state: 'uncertain' };
  if (!input.accepts(returned.success)) return { state: 'invalid-output' };
  return yield* present(returned.success);
});
