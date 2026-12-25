import type { QueryClient } from '@tanstack/react-query';
import type { PayloadWriteResult } from './payload.ts';
import { sharesActiveProject } from '../scope/store.ts';

/**
 * Settle a control's answer into the cache entry it was dispatched for.
 *
 * `target` is the scoped key captured at dispatch; its last part is the scope
 * token and the rest is shared by every scope's entry for the same read.
 */
export async function settleControlReading<T>(
  client: QueryClient,
  target: readonly unknown[],
  result: PayloadWriteResult<T>,
): Promise<void> {
  const queryKey = target.slice(0, -1);
  const dispatched = String(target.at(-1));
  const twin = (key: readonly unknown[]) => sharesActiveProject(dispatched, String(key.at(-1)));
  // A read already on the wire may have been answered before the control ran.
  // Landing afterwards, it would put the older reading back.
  await client.cancelQueries({
    queryKey,
    predicate: (query) => query.queryKey.at(-1) === dispatched || twin(query.queryKey),
  });
  // Only a genuine reading may replace the cached one. After anything else the
  // daemon is asked again, because the control may still have been applied.
  if (result.outcome === 'ok') client.setQueryData(target, result);
  else void client.invalidateQueries({ queryKey: target, exact: true });
  void client.invalidateQueries({ queryKey, predicate: (query) => twin(query.queryKey) });
}
