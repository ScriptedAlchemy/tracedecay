import { isRecord } from './responseBody.ts';

/**
 * Why a settled read carries no reading, or `null` when the daemon answered.
 *
 * The fetchers resolve instead of rejecting, so React Query records a daemon
 * that never answered as a successful read. Only a lost connection and an HTTP
 * error count here. A refusal (`unauthorized`, `denied`), an unreadable schema
 * and a domain state the daemon itself reported are answers.
 */
export function transportFailure(result: unknown): string | null {
  if (!isRecord(result) || result['responseReceived'] === true) return null;
  const state = result['outcome'] === 'transport' ? result['state'] : result['outcome'];
  if (state !== 'offline' && state !== 'error') return null;
  return typeof result['detail'] === 'string' ? result['detail'] : 'the daemon is unreachable';
}
