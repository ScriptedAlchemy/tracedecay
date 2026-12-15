/**
 * How a two-hop neighbourhood is fetched, the trace surface's only knowledge
 * of it, and provisional on purpose.
 *
 * DEPTH. `GET /api/plugins/graph/node/{id}/neighbors` serves ONE hop. The field
 * draws two, so hop 2 is assembled on the client: hop 1 for the focus, then hop
 * 1 for as many of its drawn hop-1 neighbours as `TRACE_BUDGET.expand` allows,
 * deduped in `buildTraceModel` and counted in its `coverage`. Whatever the
 * bound leaves out is printed rather than dropped, see `coverageCaption`.
 *
 * WHY THIS IS ITS OWN MODULE. The backend does not yet expose a bounded
 * two-hop neighbourhood operation, so that fan-out is a stand-in for a query
 * that does not exist yet. A stand-in left inline spreads: a `limit=` beside
 * one component, a second wave of reads inside another, a list of neighbour ids
 * threaded through props, and the day the generated operation lands, adopting
 * it becomes a rewrite of the surface instead of a rewrite of one file. So the
 * route, the limit, the fan-out and its bound live here and nowhere else, and
 * what leaves is `TraceNeighborhood`: payloads and states, never queries.
 * Swapping this body for one generated call must be invisible above it.
 *
 * The bound is exactly what it says and no cleverer: one read for the focus,
 * then at most `TRACE_BUDGET.expand` reads for its neighbours in a single wave,
 * with no third hop, no prefetch, and no cache of its own beyond the query
 * client's.
 */
import { useMemo } from 'react';
import { useQueries } from '@tanstack/react-query';

import { fetchEnvelope, type EnvelopeResult } from '../../data/query/envelope.ts';
import { envelopePayload, useEnvelope } from '../../data/query/useEnvelope.ts';
import { scopedQueryKey, scopedUrl, useScope } from '../../data/scope/store.ts';
import { TRACE_BUDGET } from '../../viz/trace/model.ts';
import {
  GraphNeighborsPayloadV1Schema,
  type DashboardEnvelopeV1,
  type GraphNeighborsPayloadV1,
} from '../../contracts/generated.ts';

const BASE = '/api/plugins/graph';
/** The endpoint's own hard cap (`coerce_limit(params.limit, 50, 200)`). */
const NEIGHBOR_LIMIT = 200;

function neighborsUrl(id: string): string {
  return `${BASE}/node/${encodeURIComponent(id)}/neighbors?limit=${NEIGHBOR_LIMIT}`;
}

/**
 * The hop-1 neighbours whose own neighbourhoods are read to assemble hop 2.
 *
 * Ordered by first appearance, which is the endpoint's own
 * `ORDER BY n.qualified_name`, stable across reloads, so the same
 * neighbourhood expands the same way twice. The focus is excluded because its
 * own payload is already in hand, and the cap is `TRACE_BUDGET.expand` because
 * this is one read per id.
 */
export function expansionTargets(
  payload: GraphNeighborsPayloadV1,
  focusId: string,
): readonly string[] {
  const seen = new Set<string>();
  for (const row of [...(payload.callers ?? []), ...(payload.callees ?? [])]) {
    if (row.id !== focusId) seen.add(row.id);
  }
  return [...seen].slice(0, TRACE_BUDGET.expand);
}

/**
 * What the surface is handed: the focus's own hop-1 read as a state it can
 * render, plus whichever expansions have answered so far.
 *
 * Deliberately not a query object. A caller that could reach `refetch`, a
 * query key or a URL from here would be holding a second opinion about how
 * this surface gets its data, which is the thing this module exists to prevent.
 */
interface TraceNeighborhood {
  /** The focus's own hop-1 read has not answered yet. */
  readonly pending: boolean;
  /** Its outcome, or `undefined` before the first response. */
  readonly result: EnvelopeResult<GraphNeighborsPayloadV1> | undefined;
  /**
   * Hop-1 payloads of the expanded neighbours, keyed by neighbour id. A
   * neighbour that failed is absent, which the model counts.
   */
  readonly expanded: ReadonlyMap<string, GraphNeighborsPayloadV1>;
  /** At least one expansion is still in flight. */
  readonly expanding: boolean;
  /** Re-read the root and every expansion currently selected from its result. */
  readonly refetch: () => Promise<unknown>;
  /** A manual or background read is currently running. */
  readonly refetching: boolean;
}

/** Only join independent graph requests when they name the same sealed graph. */
export function sameGraphGeneration(a: DashboardEnvelopeV1<unknown>, b: DashboardEnvelopeV1<unknown>) {
  return !!a.version.graph_version && a.version.graph_version === b.version.graph_version &&
    a.scope.project_id === b.scope.project_id &&
    [a, b].every(read => read.authorization.outcome === 'authorized' &&
      read.freshness.state !== 'stale' && (read.domain_state === 'ready' || read.domain_state === 'partial'));
}

function checkedNeighbors(
  result: EnvelopeResult<GraphNeighborsPayloadV1> | undefined,
  focusId: string,
  graph?: DashboardEnvelopeV1<unknown>,
): EnvelopeResult<GraphNeighborsPayloadV1> | undefined {
  if (result?.outcome !== 'envelope') return result;
  const { envelope } = result;
  if (envelope.authorization.outcome !== 'authorized') {
    return { outcome: 'transport', state: envelope.authorization.outcome };
  }
  if (envelope.domain_state !== 'ready' && envelope.domain_state !== 'partial') {
    return { outcome: 'transport', state: envelope.domain_state, detail: envelope.coverage.omission_reasons[0] };
  }
  if (envelope.payload.node_id !== focusId || envelope.freshness.state === 'stale' ||
      (graph && !sameGraphGeneration(graph, envelope))) {
    return { outcome: 'transport', state: 'stale', detail: 'The neighbours do not match the current symbol and graph generation.' };
  }
  return result;
}

/**
 * One symbol's hop-1 neighbourhood: the read the Cortex inspector lists callers
 * and callees from, and the root read Trace expands. Same key and URL, so a
 * symbol pinned in Cortex and then traced costs one request, not two.
 */
export function useSymbolNeighbors(focusId: string, options?: { enabled?: boolean; graph?: DashboardEnvelopeV1<unknown> }) {
  const query = useEnvelope(
    ['graph', 'neighbors', focusId],
    neighborsUrl(focusId),
    GraphNeighborsPayloadV1Schema,
    { enabled: options?.enabled ?? true },
  );
  return {
    data: checkedNeighbors(query.data, focusId, options?.graph),
    isPending: query.isPending,
    isFetching: query.isFetching,
    refetch: query.refetch,
  };
}

export function useTraceNeighborhood(focusId: string, graph?: DashboardEnvelopeV1<unknown>): TraceNeighborhood {
  const scope = useScope((s) => s.scope);
  const root = useSymbolNeighbors(focusId, { graph });

  const hop1 = useMemo<readonly string[]>(() => {
    const payload = envelopePayload(root.data);
    return payload ? expansionTargets(payload, focusId) : [];
  }, [root.data, focusId]);

  const expansions = useQueries({
    queries: hop1.map((id) => ({
      queryKey: scopedQueryKey(scope, ['graph', 'neighbors', id], neighborsUrl(id)),
      queryFn: ({ signal }) =>
        fetchEnvelope(scopedUrl(scope, neighborsUrl(id)), GraphNeighborsPayloadV1Schema, { signal }),
      staleTime: 60_000,
    })),
    // TanStack structurally shares the data array across unrelated renders.
    // A changed payload or a refusal must rebuild the model even if the
    // query status stays the same.
    combine: (queries) => ({
      data: queries.map((query) => query.data),
      fetching: queries.some((query) => query.isFetching),
      refetch: queries.map((query) => query.refetch),
    }),
  });

  const expanded = useMemo(() => {
    const next = new Map<string, GraphNeighborsPayloadV1>();
    if (root.data?.outcome !== 'envelope') return next;
    const reference = root.data.envelope;
    hop1.forEach((id, index) => {
      const payload = envelopePayload(checkedNeighbors(expansions.data[index], id, reference));
      if (payload) next.set(id, payload);
    });
    return next;
  }, [hop1, expansions.data, root.data]);

  return {
    pending: root.isPending,
    result: root.data,
    expanded,
    expanding: expansions.fetching,
    refetch: () =>
      Promise.allSettled([root.refetch(), ...expansions.refetch.map((refetch) => refetch())]),
    refetching: root.isFetching || expansions.fetching,
  };
}
