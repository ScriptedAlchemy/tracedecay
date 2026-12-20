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

function intervalAnchor(records: readonly RunRecord[], backend: string | null) {
  let latestManual: RunRecord | undefined;
  let firstRecovery: RunRecord | undefined;
  for (const record of records) {
    if (record.completedAtMs === null || record.status === 'skipped') continue;
    if (record.status === 'failed' && record.backend !== backend) continue;
    if (record.status !== 'succeeded') return firstRecovery ?? record;
    if (record.trigger === 'scheduler') return record;
    latestManual ??= record;
    firstRecovery = record;
  }
  return latestManual;
}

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

  const anchor = intervalAnchor(records, settings.backend);
  if (!anchor) return { action: 'run' };
  const elapsed = nowMs - anchor.completedAtMs!;
  if (elapsed < 0) return skip('clock-skew');
  if (anchor.status === 'failed') {
    if (!anchor.failure!.retryable) return skip('non-retryable-failure');
    return elapsed < (job.cooldownMs ?? defaultJobCooldownMs) ? skip('cooldown') : { action: 'run' };
  }
  return elapsed < job.schedule.everyMs ? skip('interval') : { action: 'run' };
}
