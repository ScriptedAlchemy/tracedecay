import { focusManager, type UseQueryResult } from '@tanstack/react-query';
import { useEffect } from 'react';
import type { DashboardEnvelopeV1 } from '../../contracts/generated.ts';

// Larger timeline, overview and hierarchy reads retain their one-minute cache.
export const SESSION_PAGE_STALE_TIME = 30_000;

export function sessionReadStatus({ domain_state, freshness }: DashboardEnvelopeV1<unknown>) {
  if (domain_state === freshness.state || domain_state === 'ready') return freshness.state;
  return `${domain_state} · ${freshness.state}`;
}

/** The session store can advance without a dashboard event. Reuse the query
 * observer's stale timer so host invalidations reset the wait and concurrent
 * refreshes share one request. React Query handles focus and reconnect. */
export function useSessionRefresh(
  { isStale, isSuccess, refetch }: Pick<UseQueryResult, 'isStale' | 'isSuccess' | 'refetch'>,
  enabled = true,
) {
  useEffect(() => {
    if (enabled && isSuccess && isStale && focusManager.isFocused()) {
      void refetch({ cancelRefetch: false });
    }
  }, [enabled, isSuccess, isStale, refetch]);
}
