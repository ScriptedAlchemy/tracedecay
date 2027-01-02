import { admission, claimHolds, publication as publicationSteps } from './summaryDispatch.ts';
import { summaryRetry } from './summaryPolicy.ts';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as Semaphore from 'effect/Semaphore';
import {
  AutomationConfig, AutomationError, dispatchStatus, GenerationFailure, SummaryAnswer, SummaryGenerator,
  type SummaryClaim, type SummaryOutcome, type SummarySource,
} from './contracts.ts';
import { checkAutomationWriter, type RunLedger } from './runLedger.ts';
import { consentWithdrawn, SummaryQueue } from './summaryQueue.ts';

export const retryDelayMs = (failures: number) =>
  Math.min(3_600_000, 30_000 * 2 ** Math.max(0, failures - 1));

function failedGeneration(failure: GenerationFailure, source: SummarySource, failureCount: number, nowMs: number): SummaryOutcome {
  const { code, retryable } = failure;
  const sent = dispatchStatus(failure);
  const decision = summaryRetry({ sent, code, retryable });
  if (decision === 'uncertain') return { state: 'uncertain', code };
  const billing = sent === 'yes' ? 'charged' : 'none';
  if (sent === 'no' && ['generation-unavailable', 'sources-changed', consentWithdrawn, 'automation-disabled'].includes(code))
    return { state: 'unavailable', code, source, billing: 'none' };
  if (decision !== 'retry') return { state: 'permanent', code, source, billing };
  return { state: 'retryable', code, source, billing, nextAttemptAtMs: nowMs + retryDelayMs(failureCount + 1) };
}

const isStale = (error: AutomationError) => error.reason === 'stale';
const refused = (code: string) => new GenerationFailure({ code, sent: 'no', retryable: false });
const isAnswer = Schema.is(SummaryAnswer);
const beforeDispatch = (failure: GenerationFailure) => new GenerationFailure({
  code: failure.code, sent: 'no', retryable: failure.retryable,
});

export const convergeOnce = Effect.fn('TraceDecay.convergeSummaries')(function* (input: { nowMs: number; limit: number }) {
  const config = yield* AutomationConfig;
  const settings = yield* config.settings;
  const report = { claimed: 0, current: 0, retryable: 0, permanent: 0, unavailable: 0, uncertain: 0, released: 0, stale: 0 };
  if (!settings.enabled || settings.backend === null || settings.paidGeneration !== 'allowed') return report;

  const queue = yield* SummaryQueue;
  const generator = yield* SummaryGenerator;
  const checkWriter = checkAutomationWriter.pipe(Effect.provideContext(yield* Effect.context<RunLedger>()));
  const settle = (claim: SummaryClaim, outcome: SummaryOutcome) => queue.settle(claim, outcome).pipe(
    Effect.map(entry => entry.state === 'pending' ? 'stale' as const : outcome.state),
  );

  return yield* Effect.uninterruptibleMask(restore => Effect.gen(function* () {
    // Install cleanup before cancellation can leave a claimed batch behind.
    const claims = yield* queue.claimDue(input.nowMs, input.limit);
    report.claimed = claims.length;
    const pending = new Map<SummaryClaim, SummaryClaim | null>(claims.map(claim => [claim, null]));
    const backend = yield* Semaphore.make(1);
    const publisher = yield* Semaphore.make(1);
    let checkpointFailure: AutomationError | undefined;

    const attempt = Effect.fn('TraceDecay.convergeSummaryClaim')(function* (claim: SummaryClaim) {
      const entry = yield* restore(queue.read(claim));
      if (entry?.claimId !== claim.claimId) return 'stale' as const;
      const saved = yield* queue.readAnswer(claim);

      if (claim.newestSourceId === 0) {
        return yield* settle(claim, { state: 'unavailable', code: 'source-erased', source: 'unread', billing: 'none' });
      }

      // An opt-out or billing change during the pass applies to the next paid request, not the next pass.
      const fenced = yield* restore(Effect.suspend(() => config.settings).pipe(Effect.map(current =>
        !current.enabled || current.backend !== settings.backend || current.paidGeneration !== 'allowed')));
      if (fenced) {
        if (saved === null) yield* queue.releaseAbandoned(claim, claim.claimId);
        return 'released' as const;
      }

      const key = { provider: claim.provider, sessionId: claim.sessionId };
      const consent = yield* restore(Effect.suspend(() => config.summaryConsent(key)));
      if (!consent) {
        return yield* settle(claim, {
          state: 'unavailable', code: consentWithdrawn, source: saved ? 'read' : 'unread', billing: saved?.answer.billing ?? 'none',
        });
      }

      if ('prepare' in generator) {
        const preparation = yield* restore(Effect.result(Effect.suspend(() => generator.prepare(claim, saved?.answer ?? null))));
        if (Result.isFailure(preparation)) {
          // A saved answer stays recoverable if its authority cannot be read.
          if (saved && preparation.failure.retryable) {
            yield* queue.deferPublication(claim, input.nowMs + retryDelayMs(1));
            return 'retryable' as const;
          }
          return yield* settle(claim, saved
            ? { state: 'unavailable', code: preparation.failure.code, source: 'read', billing: saved.answer.billing }
            : failedGeneration(beforeDispatch(preparation.failure), 'unread', entry.failureCount, input.nowMs));
        }
        const prepared = preparation.success;
        if (saved && saved.binding !== prepared.binding)
          return yield* settle(claim, { state: 'unavailable', code: 'sources-changed', source: 'read', billing: saved.answer.billing });

        const current = Effect.gen(function* () {
          const settingsNow = yield* Effect.suspend(() => config.settings);
          if (!settingsNow.enabled || settingsNow.backend !== settings.backend || settingsNow.paidGeneration !== 'allowed')
            return yield* refused('automation-disabled');
          if (!(yield* Effect.suspend(() => config.summaryConsent(key)))) return yield* refused(consentWithdrawn);
          const row = yield* queue.read(claim);
          if (!claimHolds(row, claim)) return yield* refused('sources-changed');
          yield* prepared.assertCurrent;
          yield* checkWriter;
        }).pipe(Effect.catchTag('AutomationError', () => Effect.fail(new GenerationFailure({
          code: 'admission-unavailable', sent: 'no', retryable: true,
        }))));

        let answer = saved?.answer;
        if (answer === undefined) {
          const mark = Effect.uninterruptible(queue.dispatch(claim, input.nowMs, prepared.binding).pipe(
            Effect.tap(active => Effect.sync(() => { pending.set(claim, active); })),
          ));
          const reserve = mark.pipe(Effect.mapError(({ reason }) => new GenerationFailure({
            code: 'admission-unavailable', sent: 'no', retryable: reason === 'busy' || reason === 'unavailable',
          })));
          const admit = Effect.gen(function* () {
            for (const step of admission) yield* step === 'check' ? current : reserve;
          });
          const generated = yield* restore(backend.withPermit(Effect.result(Effect.suspend(() => prepared.dispatch({
            beforeDispatch: admit, reportUsage: usage => queue.reportUsage(claim, usage),
          })))));
          const active = pending.get(claim);
          if (Result.isFailure(generated) && dispatchStatus(generated.failure) === 'no' && !active) {
            yield* checkWriter;
            return yield* settle(claim, failedGeneration(generated.failure, 'read', entry.failureCount, input.nowMs));
          }
          if (!active) return yield* settle(yield* mark, { state: 'uncertain', code: 'missing-dispatch-fence' });
          if (Result.isFailure(generated)) return yield* settle(active, failedGeneration(generated.failure, 'read', entry.failureCount, input.nowMs));
          answer = generated.success;
          if (!isAnswer(answer) || !answer.text.trim())
            return yield* settle(active, { state: 'permanent', code: 'invalid-generation-result', source: 'read', billing: 'uncertain' });
          // Persist a known response before any interruptible publication work.
          yield* queue.saveAnswer(active, answer);
          pending.set(claim, null);
        }
        const publish = Effect.suspend(() => prepared.publish(answer, checkWriter));
        const publication = yield* restore(publisher.withPermit(Effect.result(Effect.gen(function* () {
          for (const step of publicationSteps) yield* step === 'check' ? current : publish;
        }))));
        yield* checkWriter;
        if (Result.isSuccess(publication)) {
          return yield* settle(claim, { state: 'current', billing: answer.billing }).pipe(
            Effect.catchIf(error => error.reason === 'unavailable', error => Effect.gen(function* () {
              yield* queue.deferPublication(claim, input.nowMs + retryDelayMs(1));
              checkpointFailure ??= error;
              return 'retryable' as const;
            })),
          );
        }
        const failure = publication.failure;
        if (failure._tag === 'GenerationFailure' ? failure.retryable : failure.reason === 'busy' || failure.reason === 'unavailable') {
          yield* queue.deferPublication(claim, input.nowMs + retryDelayMs(1));
          return 'retryable' as const;
        }
        const code = failure._tag === 'GenerationFailure' ? failure.code : 'sources-changed';
        return yield* settle(claim, { state: 'unavailable', code, source: 'read', billing: answer.billing });
      }

      // Check for cancellation before dispatch, then preserve its result through cleanup.
      const active = yield* restore(Effect.uninterruptible(Effect.gen(function* () {
        yield* checkWriter;
        const dispatchedClaim = yield* queue.dispatch(claim, input.nowMs);
        pending.set(claim, dispatchedClaim);
        return dispatchedClaim;
      })));
      const outcome = yield* restore(Effect.suspend(() => generator.generate(active)).pipe(Effect.match({
        onSuccess: ({ billing }): SummaryOutcome => ({ state: 'current', billing }),
        onFailure: failure => failedGeneration(failure, 'read', entry.failureCount, input.nowMs),
      })));
      return yield* settle(active, outcome);
    });

    // Overlap one other source's reads with generation. One backend dispatch
    // and one history publication can be active, each under its own fence.
    const providers = new Map<string, SummaryClaim[]>();
    for (const claim of claims) {
      const group = providers.get(claim.provider);
      if (group) group.push(claim);
      else providers.set(claim.provider, [claim]);
    }
    const runProvider = (group: SummaryClaim[]) => Effect.forEach(group, claim =>
      Effect.uninterruptible(Effect.gen(function* () {
        const state = yield* attempt(claim).pipe(Effect.catchIf(isStale, () =>
          queue.releaseAbandoned(claim, claim.claimId).pipe(
            Effect.catchIf(isStale, () => Effect.void),
            Effect.as('stale' as const),
          )));
        report[state]++;
        pending.delete(claim);
        yield* checkWriter;
      })), { discard: true });

    return yield* Effect.gen(function* () {
      yield* restore(Effect.forEach(providers.values(), runProvider, {
        concurrency: 'prepare' in generator ? 2 : 1, discard: true,
      }));
      if (checkpointFailure !== undefined) return yield* checkpointFailure;
      return report;
    }).pipe(Effect.onExitIf(Exit.isFailure, exit => {
      const code = Exit.hasInterrupts(exit) ? 'interrupted' : 'attempt-aborted';
      return Effect.forEach(pending, ([claim, dispatched]) => {
        const cleanup = dispatched
          ? queue.settle(dispatched, { state: 'uncertain', code })
          : queue.releaseAbandoned(claim, claim.claimId);
        return cleanup.pipe(Effect.asVoid, Effect.catchIf(isStale, () => Effect.void));
      }, { discard: true });
    }));
  }));
});
