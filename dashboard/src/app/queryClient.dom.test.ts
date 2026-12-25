import { onlineManager, QueryObserver } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDashboardQueryClient } from './queryClient.ts';

afterEach(() => {
  onlineManager.setOnline(true);
});

describe('the dashboard query client without a network', () => {
  it('still reads from and writes to the daemon, and still retries a read once', async () => {
    const client = createDashboardQueryClient();
    client.mount();
    window.dispatchEvent(new Event('offline'));
    expect(onlineManager.isOnline()).toBe(false);

    const queryFn = vi.fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('dropped'))
      .mockResolvedValue('read');
    void client.prefetchQuery({ queryKey: ['r'], queryFn, retry: 1, retryDelay: 0 });
    await vi.waitFor(() => expect(client.getQueryData(['r'])).toBe('read'));
    expect(queryFn).toHaveBeenCalledTimes(2);

    const mutationFn = vi.fn(async () => 'saved');
    const write = client.getMutationCache().build(client, { mutationFn });
    void write.execute(undefined);
    await vi.waitFor(() => expect(write.state.status).toBe('success'));
    expect(mutationFn).toHaveBeenCalledTimes(1);
    client.unmount();
  });

  it('refetches stale reads when the network returns', async () => {
    const client = createDashboardQueryClient();
    client.mount();
    const queryFn = vi.fn(async () => 'read');
    const unsubscribe = new QueryObserver(client, { queryKey: ['r'], queryFn, staleTime: 0 }).subscribe(() => {});
    try {
      await vi.waitFor(() => expect(client.getQueryData(['r'])).toBe('read'));
      window.dispatchEvent(new Event('offline'));
      window.dispatchEvent(new Event('online'));
      await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(2));
    } finally {
      unsubscribe();
      client.unmount();
    }
  });
});
