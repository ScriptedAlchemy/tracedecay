import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import {
  AutomationConfig, AutomationError, jobTaskKey, type FileJob, type RetryDecision, type RetryRequest, type SummaryKey,
} from './contracts.ts';
import { RunLedger } from './runLedger.ts';
import { SummaryQueue } from './summaryQueue.ts';

type AuthorizeRetry = (request: RetryRequest) => RetryDecision;

export const retrySummary = Effect.fn('TraceDecay.retrySummary')(function* (input: {
  readonly key: SummaryKey;
  readonly expectedGeneration: number;
  readonly acknowledgeUncertainBilling: boolean;
  readonly authorize: AuthorizeRetry;
}) {
  const { key, expectedGeneration, acknowledgeUncertainBilling, authorize } = input;
  const queue = yield* SummaryQueue;
  const config = yield* AutomationConfig;
  const entry = yield* queue.read(key);
  const settings = yield* config.settings;
  const consent = yield* config.summaryConsent(key);
  const decision = authorize({
    kind: 'summary', entry, expectedGeneration, acknowledgeUncertainBilling, settings, consent,
  });
  if (decision.action === 'refuse') return { status: 'refused', reason: decision.reason } as const;
  if (decision.acknowledge && acknowledgeUncertainBilling !== true)
    return { status: 'refused', reason: 'uncertain-unacknowledged' } as const;

  // Accepting an uncertain charge is recorded with the reopen, so it survives a restart before the next attempt.
  const reopened = decision.acknowledge
    ? yield* queue.acknowledgeUncertain(key, expectedGeneration, yield* Clock.currentTimeMillis)
    : yield* queue.reopen(key, expectedGeneration);
  return { status: 'queued', entry: reopened } as const;
});

export const retryFileJob = Effect.fn('TraceDecay.retryFileJob')(function* <A, E, R>(input: {
  readonly jobId: string;
  readonly expectedRunId: string | null;
  readonly acknowledgeUncertainBilling: boolean;
  readonly runId: string;
  readonly nowMs: number;
  readonly authorize: AuthorizeRetry;
  readonly run: (job: FileJob, runId: string, backend: string | null) => Effect.Effect<A, E, R>;
}) {
  const { jobId, expectedRunId, acknowledgeUncertainBilling, runId, nowMs, authorize, run } = input;
  const ledger = yield* RunLedger;
  const config = yield* AutomationConfig;
  const job = yield* config.job(jobId);
  const settings = yield* config.settings;
  const records = yield* ledger.admissionRecords(jobTaskKey(jobId), settings.backend);
  const decision = authorize({
    kind: 'job', job, records, expectedRunId, acknowledgeUncertainBilling, settings,
  });
  if (decision.action === 'refuse') return { status: 'refused', reason: decision.reason } as const;
  if (job === null) return yield* new AutomationError({ reason: 'denied' });
  if (decision.acknowledge) {
    if (acknowledgeUncertainBilling !== true) return { status: 'refused', reason: 'uncertain-unacknowledged' } as const;
    if (expectedRunId === null) return yield* new AutomationError({ reason: 'invalid-input' });
    yield* ledger.acknowledge(expectedRunId, nowMs);
  }

  const result = yield* run(job, runId, settings.backend);
  return { status: 'ran', result } as const;
});
