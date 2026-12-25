import { QueryClient } from '@tanstack/react-query';

/**
 * The dashboard's query client.
 *
 * `networkMode: 'always'`, because the daemon is normally on this machine. The
 * default holds every request while the browser reports no network, which would
 * leave a save waiting on a daemon that is up. That mode also turns off the
 * refetch on reconnect, which a dashboard reached over a network still needs.
 */
export function createDashboardQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        // Server state is revision-monotone; SSE invalidations drive refresh.
        staleTime: 15_000,
        retry: 1,
        networkMode: 'always',
        refetchOnReconnect: true,
      },
      mutations: { networkMode: 'always' },
    },
  });
}
