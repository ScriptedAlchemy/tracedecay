import { isDeepStrictEqual } from 'node:util';
import type { AutomationSettings, FileJob, QueuedGateDecision } from './contracts.ts';
import { confinedSegments } from './fileWrite.ts';
import { generationRefusal } from './generationAdmission.ts';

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
  const refusal = generationRefusal(settings, admitted.paid);
  if (refusal) return skip(refusal === 'backend-unconfigured' ? 'backend-changed' : refusal);
  if (settings.backend !== admittedBackend) return skip('backend-changed');
  if (current === null) return skip('job-removed');
  if (!current.enabled) return skip('job-disabled');
  const destination = confinedSegments(current.output)?.join('/');
  if (destination === undefined || destination !== confinedSegments(admitted.output)?.join('/'))
    return skip('destination-changed');
  if (current.paid && !admitted.paid) return skip('paid-refused');
  if (!isDeepStrictEqual(admitted, current)) return skip('job-changed');
  return { action: 'deliver' };
}
