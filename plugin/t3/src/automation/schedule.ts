import { defaultJobCooldownMs, type AutomationSettings, type FileJob, type RunRecord } from './contracts.ts';
import { generationRefusal } from './generationAdmission.ts';

export type JobSkipReason =
  | 'automation-disabled'
  | 'backend-unconfigured'
  | 'job-disabled'
  | 'manual'
  | 'paid-refused'
  | 'in-flight'
  | 'admission-changed'
  | 'duplicate'
  | 'indeterminate-unacknowledged'
  | 'non-retryable-failure'
  | 'cooldown'
  | 'interval'
  | 'clock-skew';

export type JobDecision = { readonly action: 'run' } | { readonly action: 'skip'; readonly reason: JobSkipReason };

const skip = (reason: JobSkipReason): JobDecision => ({ action: 'skip', reason });

/**
 * Scheduler due-decision for one file job. `records` are the task's ledger
 * records, newest first. Mirrors the native job gate: opt-in, billing fence,
 * failure cooldown and interval cadence. An unacknowledged indeterminate run
 * blocks every later scheduled run, because its paid effect may have happened.
 */
export function decideJob(
  settings: AutomationSettings, job: FileJob, records: readonly RunRecord[], nowMs: number,
): JobDecision {
  const refusal = generationRefusal(settings, job.paid);
  if (refusal) return skip(refusal);
  if (!job.enabled) return skip('job-disabled');
  if (job.schedule.kind === 'manual') return skip('manual');
  if (records.some(record => record.status === 'reserved')) return skip('in-flight');
  if (records.some(record => record.status === 'indeterminate' && record.acknowledgedAtMs === null))
    return skip('indeterminate-unacknowledged');

  // A failure under a replaced backend is not evidence about the configured one.
  const relevant = records.filter(record => record.completedAtMs !== null && record.status !== 'skipped' &&
    !(record.status === 'failed' && record.backend !== settings.backend));
  const latest = relevant[0];
  const scheduled = relevant.find(record => record.trigger === 'scheduler');
  // A manual recovery clears a failed schedule and starts the next interval at delivery.
  const last = latest?.status === 'succeeded' && scheduled?.status === 'succeeded' ? scheduled : latest;
  if (!last) return { action: 'run' };
  const elapsed = nowMs - last.completedAtMs!;
  if (elapsed < 0) return skip('clock-skew');
  if (last.status === 'failed') {
    if (!last.failure!.retryable) return skip('non-retryable-failure');
    return elapsed < (job.cooldownMs ?? defaultJobCooldownMs) ? skip('cooldown') : { action: 'run' };
  }
  return elapsed < job.schedule.everyMs ? skip('interval') : { action: 'run' };
}
