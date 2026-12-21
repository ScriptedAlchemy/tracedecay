import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Option from 'effect/Option';
import * as Result from 'effect/Result';
import {
  AutomationConfig, ContentGenerator, dispatchStatus, FileSink, GenerationFailure, jobTaskKey,
  type AutomationError, type AutomationSettings, type Billing, type FileJob, type QueuedGateDecision,
  type RunOutcome, type RunTrigger,
} from './contracts.ts';
import { deliveryReceipt } from './receipt.ts';
import { AutomationLeaseOwner, RunLedger } from './runLedger.ts';

type FileJobInput = {
  readonly job: FileJob;
  readonly backend: string | null;
  readonly runId: string;
  readonly trigger: RunTrigger;
  readonly nowMs: number;
  readonly gate: (
    admitted: FileJob, current: FileJob | null, settings: AutomationSettings, admittedBackend: string | null,
  ) => QueuedGateDecision;
};

type Attempt =
  | { readonly phase: 'admission' }
  | { readonly phase: 'generation'; readonly billing: Billing }
  | { readonly phase: 'delivery'; readonly billing: Billing };

const skipped = (code: string): RunOutcome => ({ status: 'skipped', billing: 'none', failure: { code, retryable: true } });
const indeterminate = (code: string, billing: Billing): RunOutcome => ({
  status: 'indeterminate', billing, failure: { code, retryable: false }, receipt: null,
});

function generationOutcome(failure: GenerationFailure, paid: boolean): RunOutcome {
  const sent = dispatchStatus(failure);
  if (sent === 'unknown') return indeterminate(failure.code, paid ? 'uncertain' : 'none');
  return {
    status: 'failed', billing: paid && sent === 'yes' ? 'charged' : 'none',
    failure: { code: failure.code, retryable: failure.retryable },
  };
}

function stoppedOutcome(attempt: Attempt, code: string): RunOutcome {
  return attempt.phase === 'admission' ? skipped(code) : indeterminate(code, attempt.billing);
}

export const runFileJob = Effect.fn('TraceDecay.runFileJob')(function* ({ job, runId, trigger, nowMs, gate, backend }: FileJobInput) {
  const startedAtNanos = yield* Clock.monotonicTimeNanos;
  const ledger = yield* RunLedger;
  const config = yield* AutomationConfig;
  const owner = yield* AutomationLeaseOwner;
  const checkWriter = owner === null ? Effect.void : ledger.checkLease(owner);
  const generator = yield* ContentGenerator;
  const sink = yield* FileSink;
  const taskKey = jobTaskKey(job.id);

  return yield* Effect.uninterruptibleMask(restore => Effect.gen(function* () {
    // Cancellation may arrive as soon as reserve commits. Only the work between reserve and settle is interruptible.
    const reservation = yield* ledger.reserve({ runId, taskKey, trigger, backend, paid: job.paid, nowMs });
    if (reservation.kind === 'existing') return { kind: 'duplicate', record: reservation.record } as const;

    let attempt: Attempt = { phase: 'admission' };
    const currentGate = Effect.gen(function* () {
      const settings = yield* config.settings;
      const current = yield* config.job(job.id);
      return gate(job, current, settings, reservation.record.backend);
    });
    const beforeDispatch = currentGate.pipe(
      Effect.tap(() => checkWriter),
      Effect.mapError(() => new GenerationFailure({ code: 'admission-unavailable', sent: 'no', retryable: true })),
      Effect.flatMap(decision => decision.action === 'deliver' ? Effect.void :
        Effect.fail(new GenerationFailure({ code: decision.reason, sent: 'no', retryable: false }))),
    );
    const work = Effect.gen(function* (): Effect.fn.Return<RunOutcome, AutomationError> {
      const decision = yield* currentGate;
      if (decision.action === 'skip') return skipped(decision.reason);
      yield* checkWriter;

      const generated = yield* Effect.suspend(() => {
        attempt = { phase: 'generation', billing: job.paid ? 'uncertain' : 'none' };
        return Effect.result(generator.generate(job, runId, {
          backend, beforeDispatch, reportUsage: usage => ledger.reportUsage(runId, usage),
        }));
      });
      if (Result.isFailure(generated)) return generationOutcome(generated.failure, job.paid);

      const { text, billing } = generated.success;
      attempt = { phase: 'delivery', billing };
      const refused = yield* currentGate.pipe(Effect.match({
        onFailure: () => 'publication-unavailable',
        onSuccess: decision => decision.action === 'skip' ? decision.reason : null,
      }));
      if (refused !== null) return { status: 'failed', billing, failure: { code: refused, retryable: false } };
      yield* checkWriter;
      const written = yield* Effect.suspend(() => Effect.result(sink.write(job.output, text)));
      if (Result.isFailure(written)) {
        const { phase, code } = written.failure;
        return phase === 'unknown'
          ? indeterminate(code, billing)
          : { status: 'failed', billing, failure: { code, retryable: !job.paid && billing === 'none' } };
      }
      const receipt = deliveryReceipt({ disposition: 'file-delivered', runId, taskKey, ...written.success });
      return { status: 'succeeded', billing, receipt };
    });

    const exit = yield* Effect.exit(restore(work));
    // Keep the supplied clock origin and measure cadence from the end of the attempt.
    const finishedAtNanos = yield* Clock.monotonicTimeNanos;
    const completedAtMs = nowMs + Number((finishedAtNanos - startedAtNanos) / 1_000_000n);
    if (Exit.isFailure(exit)) {
      const code = Exit.hasInterrupts(exit) ? 'interrupted' : Option.match(Exit.findErrorOption(exit), {
        onNone: () => 'unexpected-error',
        onSome: error => error.reason,
      });
      yield* ledger.settle(runId, stoppedOutcome(attempt, code), completedAtMs);
      return yield* Effect.failCause(exit.cause);
    }
    const record = yield* ledger.settle(runId, exit.value, completedAtMs);
    return { kind: 'settled', record } as const;
  }));
});
