import type { SavingsProviderUsageAttributionV1 } from '../../contracts/generated.ts';
import { formatUtcDay, type ProviderLedger } from './attribution.ts';

export type Pivot = 'provider' | 'model' | 'day';
export type Measure = 'usd' | 'events' | 'tokens';

export interface Contribution {
  id: string;
  provider: string;
  name: string;
  usd: number | null;
  tokens: number | null;
  events: number;
  priced: number;
}

/** Keep provider identity even on the model and UTC day axes. The daemon
 * prices model groups within each bucket, so day sums need not reproduce
 * a range subtotal. Never rebuild either estimate from the other. */
export function contributions(
  ledger: ProviderLedger,
  usage: SavingsProviderUsageAttributionV1,
  pivot: Pivot,
  selected: string | null,
): Contribution[] {
  if (pivot === 'provider') {
    return ledger.rows.map((row) => ({
      id: row.provider,
      provider: row.provider,
      name: row.provider,
      usd: row.pricedCostUsd,
      tokens: row.totalTokens,
      events: row.usageEvents,
      priced: row.pricedEvents,
    }));
  }
  const inScope = (row: { provider: string }) => selected === null || selected === row.provider;
  if (pivot === 'day') {
    return usage.by_provider_day
      .filter(inScope)
      .sort((a, b) => b.day - a.day || a.provider.localeCompare(b.provider))
      .map((row) => ({
        id: JSON.stringify([row.provider, row.day]),
        name: formatUtcDay(row.day),
        provider: row.provider,
        usd: row.priced_cost_usd,
        tokens: row.total_tokens,
        events: row.usage_events,
        priced: row.priced_events,
      }));
  }
  return usage.by_model
    .filter(inScope)
    .sort((a, b) => (b.cost_usd ?? -1) - (a.cost_usd ?? -1) || b.usage_events - a.usage_events)
    .map((row) => ({
      id: JSON.stringify([row.provider, row.model]),
      name: row.model ?? 'Unknown model',
      provider: row.provider,
      usd: row.cost_usd,
      tokens: row.total_tokens,
      events: row.usage_events,
      // Model pairs are priced as a whole or left entirely out of the subtotal.
      priced: row.cost_usd === null ? 0 : row.usage_events,
    }));
}

export function exactReading(row: Contribution): string {
  const estimate = row.usd === null ? 'Unpriced' : `${row.usd} USD estimate`;
  const tokens = row.tokens === null ? 'Tokens unknown' : `${row.tokens.toLocaleString()} tokens`;
  return `${estimate} · ${tokens} · ${row.priced.toLocaleString()} of ${row.events.toLocaleString()} events priced in this estimate`;
}

/** Use the whole comparison, including positions outside the aperture.
 * Unknown values have no scale position. Zero is a valid measurement. */
export function scaleLimit(rows: readonly Contribution[], measure: Measure): number | null {
  let max: number | null = null;
  for (const row of rows) {
    const value = row[measure];
    if (value !== null) max = Math.max(max ?? 0, value);
  }
  if (!max) return max;
  const step = 10 ** Math.floor(Math.log10(max));
  return Math.ceil(max / step) * step;
}
