import type {
  AnalyticsDiagnosticsPayloadV1,
  AnalyticsSubagentTreePayloadV1,
  AnalyticsUsageSummaryV1,
} from '../../contracts/generated.ts';
import type { EnvelopeResult } from '../../data/query/envelope.ts';
import type { DomainStateKind } from '../../ui/StateChip.tsx';
import { readOutcomes } from './failure.ts';
import { ANALYTICS_EVENT_LIMIT } from './usage.ts';

/**
 * The three authorities the Agents workspace reads, each with its own state.
 *
 * They are never summed. A usage fold that answered, a hierarchy that was
 * truncated and a diagnostics fold still loading are three facts, and a
 * single aggregate over them would be a number none of the authorities
 * reported. The register prints them side by side and lets the reader do the
 * reading.
 */
export interface AuthorityState {
  readonly id: 'usage' | 'hierarchy' | 'failure';
  readonly label: string;
  readonly kind: DomainStateKind;
  /** One short clause: the figure or the reason. */
  readonly detail: string;
  /** Where the reading came from, when the authority named it. */
  readonly source: string | null;
}

function transportState<T>(
  pending: boolean,
  result: EnvelopeResult<T> | undefined,
): { kind: DomainStateKind; detail: string } | null {
  if (pending) return { kind: 'loading', detail: 'reading' };
  if (result === undefined) return { kind: 'unknown', detail: 'no response recorded' };
  if (result.outcome === 'transport') {
    return { kind: result.state, detail: result.detail ?? 'could not be read' };
  }
  return null;
}

export function usageAuthority(
  pending: boolean,
  result: EnvelopeResult<AnalyticsUsageSummaryV1> | undefined,
): AuthorityState {
  const base = { id: 'usage', label: 'Usage' } as const;
  const blocked = transportState(pending, result);
  if (blocked) return { ...base, ...blocked, source: null };
  const envelope = result!.outcome === 'envelope' ? result!.envelope : null;
  const payload = envelope?.payload;
  if (!payload || payload.available === false) {
    return {
      ...base,
      kind: 'unavailable',
      detail: envelope?.coverage.omission_reasons[0] ?? 'analytics store unavailable',
      source: payload?.source ?? null,
    };
  }
  if (payload.event_count == null) {
    return {
      ...base,
      kind: 'partial',
      detail:
        payload.message_count == null
          ? 'session-message authority not mounted · event count not served'
          : `${payload.message_count.toLocaleString()} messages · event count not served`,
      source: payload.source,
    };
  }
  const capped = payload.event_count >= ANALYTICS_EVENT_LIMIT;
  return {
    ...base,
    kind: payload.event_count === 0 ? 'complete_zero_findings' : capped ? 'partial' : 'ready',
    detail: capped
      ? `${payload.event_count.toLocaleString()} events · endpoint cap`
      : `${payload.event_count.toLocaleString()} events`,
    source: payload.source,
  };
}

export function hierarchyAuthority(
  pending: boolean,
  result: EnvelopeResult<AnalyticsSubagentTreePayloadV1> | undefined,
): AuthorityState {
  const base = { id: 'hierarchy', label: 'Hierarchy' } as const;
  const blocked = transportState(pending, result);
  if (blocked) return { ...base, ...blocked, source: null };
  const envelope = result!.outcome === 'envelope' ? result!.envelope : null;
  const payload = envelope?.payload;
  if (!payload || payload.available === false) {
    return {
      ...base,
      kind: 'unavailable',
      detail: payload?.error ?? envelope?.coverage.omission_reasons[0] ?? 'session store unavailable',
      source: payload?.source ?? null,
    };
  }
  const stale = envelope?.domain_state === 'stale' || envelope?.freshness.state === 'stale';
  // Only session coverage describes the population drawn in this field.
  const partial = payload.truncated || envelope?.domain_state === 'partial' ||
    (envelope?.coverage.unit === 'subagent_sessions' && envelope.coverage.completeness !== 'complete');
  const kind = stale ? 'stale' : partial ? 'partial' : 'ready';
  if (payload.nodes.length === 0 && kind !== 'ready') {
    return { ...base, kind, detail: 'No sessions returned in this reading', source: payload.source };
  }
  if (payload.nodes.length === 0) {
    return { ...base, kind: 'complete_zero_findings', detail: 'empty store · no session', source: payload.source };
  }
  const caveats = [
    payload.missing_parent_count > 0 ? `${payload.missing_parent_count} cut` : null,
    payload.cycle_count > 0 ? `${payload.cycle_count} cycle` : null,
  ].filter(Boolean);
  const figure =
    payload.edge_count === 0
      ? `${payload.sessions_read.toLocaleString()} sessions · no delegation edge`
      : `${payload.edge_count.toLocaleString()} edges · ${payload.sessions_read.toLocaleString()} sessions`;
  return {
    ...base,
    kind,
    detail: [figure, payload.truncated ? 'scan ceiling' : null, ...caveats].filter(Boolean).join(' · '),
    source: payload.source,
  };
}

export function failureAuthority(
  pending: boolean,
  result: EnvelopeResult<AnalyticsDiagnosticsPayloadV1> | undefined,
): AuthorityState {
  const base = { id: 'failure', label: 'Failure' } as const;
  const blocked = transportState(pending, result);
  if (blocked) return { ...base, ...blocked, source: null };
  const envelope = result!.outcome === 'envelope' ? result!.envelope : null;
  const payload = envelope?.payload;
  if (!payload || payload.available === false) {
    return {
      ...base,
      kind: 'unavailable',
      detail: envelope?.coverage.omission_reasons[0] ?? 'diagnostics unavailable',
      source: payload?.source ?? null,
    };
  }
  const outcomes = readOutcomes(payload.by_outcome);
  return {
    ...base,
    kind: payload.event_count === 0 ? 'complete_zero_findings' : 'ready',
    detail: [
      `${outcomes.failedTotal.toLocaleString()} failed of ${outcomes.counted.toLocaleString()} outcomes`,
      outcomes.unclassifiedTotal > 0 ? `${outcomes.unclassifiedTotal.toLocaleString()} unclassified` : null,
      `${payload.recent_events.length} on tape`,
    ]
      .filter(Boolean)
      .join(' · '),
    source: payload.source,
  };
}
