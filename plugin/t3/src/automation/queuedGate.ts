import type { AutomationSettings, FileJob, QueuedGateDecision } from './contracts.ts';
import { confinedSegments } from './fileWrite.ts';

const skip = (reason: Extract<QueuedGateDecision, { action: 'skip' }>['reason']): QueuedGateDecision => ({ action: 'skip', reason });

/**
 * Re-admits a reserved run against the configuration current at its paid step.
 * The admitted definition is what the reservation consented to; any narrowing
 * since then (opt-out, removal, a new destination, a new billing profile or
 * backend) refuses the effect instead of applying the old consent to new terms.
 */
export function decideQueued(
  admitted: FileJob, current: FileJob | null, settings: AutomationSettings, admittedBackend: string | null,
): QueuedGateDecision {
  if (!settings.enabled) return skip('automation-disabled');
  if (settings.backend === null || settings.backend !== admittedBackend) return skip('backend-changed');
  if (current === null) return skip('job-removed');
  if (!current.enabled) return skip('job-disabled');
  const destination = confinedSegments(current.output)?.join('/');
  if (destination === undefined || destination !== confinedSegments(admitted.output)?.join('/'))
    return skip('destination-changed');
  // A run admitted as unpaid never inherits a paid definition, and paid work needs the fence open now.
  if ((current.paid && !admitted.paid) || (admitted.paid && settings.paidGeneration !== 'allowed'))
    return skip('paid-refused');
  return { action: 'deliver' };
}
