import type { AutomationSettings, RetryDecision, RetryRefusal, RetryRequest } from './contracts.ts';

const refuse = (reason: RetryRefusal): RetryDecision => ({ action: 'refuse', reason });
const allow = (acknowledge: boolean): RetryDecision => ({ action: 'allow', acknowledge });

function fences(settings: AutomationSettings, paid: boolean): RetryRefusal | null {
  if (!settings.enabled) return 'automation-disabled';
  if (settings.backend === null) return 'backend-unconfigured';
  if (paid && settings.paidGeneration !== 'allowed') return 'paid-refused';
  return null;
}

/**
 * Authorizes one explicit operator retry. Opt-in and billing fences apply as
 * they do to scheduled work. The caller must name the exact state it saw, and
 * an attempt whose paid outcome is unknown is retried only after the operator
 * accepts that the provider may already have charged for it.
 */
export function authorizeRetry(request: RetryRequest): RetryDecision {
  if (request.kind === 'summary') {
    const { entry } = request;
    if (entry === null) return refuse('not-found');
    // Summary generation is always a paid request.
    const fenced = fences(request.settings, true);
    if (fenced) return refuse(fenced);
    if (!request.consent || (entry.state === 'unavailable' && entry.failureCode === 'consent-withdrawn'))
      return refuse('consent-withdrawn');
    if (entry.generation !== request.expectedGeneration) return refuse('stale');
    if (entry.state === 'claimed') return refuse('in-flight');
    if (entry.newestSourceId === 0) return refuse('not-retryable');
    if (entry.state === 'uncertain')
      return request.acknowledgeUncertainBilling ? allow(true) : refuse('uncertain-unacknowledged');
    if (entry.state === 'current' && entry.attemptedSourceId >= entry.newestSourceId) return refuse('already-current');
    return allow(false);
  }

  const { job, records } = request;
  if (job === null) return refuse('not-found');
  const fenced = fences(request.settings, job.paid);
  if (fenced) return refuse(fenced);
  // An opted-out job runs neither on schedule nor on request.
  if (!job.enabled) return refuse('not-retryable');
  if (records.some(record => record.status === 'reserved')) return refuse('in-flight');
  const latest = records[0] ?? null;
  if ((latest?.runId ?? null) !== request.expectedRunId) return refuse('stale');
  const unacknowledged = records.filter(record => record.status === 'indeterminate' && record.acknowledgedAtMs === null);
  if (unacknowledged.length === 0) return allow(false);
  // Acknowledgement covers exactly the named latest run; an older unknown outcome must be resolved first.
  if (unacknowledged.length > 1 || unacknowledged[0] !== latest) return refuse('uncertain-unacknowledged');
  return request.acknowledgeUncertainBilling ? allow(true) : refuse('uncertain-unacknowledged');
}
