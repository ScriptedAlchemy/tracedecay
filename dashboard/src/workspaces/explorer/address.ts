import { useCallback, useEffect, useRef } from 'react';
import { useLocation, useSearchParams } from 'react-router';
import { scopeKey, useScope } from '../../data/scope/store.ts';
import type { ExplorerController } from './controller.ts';
import { LANES, type Hit, type LaneId } from './model.ts';

export function asLaneId(value: string | null): LaneId | null {
  return LANES.find((lane) => lane.id === value)?.id ?? null;
}

// A row number belongs to one response. Only reopen an inspector when the
// same record comes back, even if a different record now occupies its rank.
function address(hit: Hit): string | null {
  const row = hit.raw;
  const field = hit.lane === 'code' ? 'id' : hit.lane === 'knowledge' ? 'fact_id'
    : row.message_id != null ? 'message_id' : 'node_id';
  const id = row[field];
  if (typeof id !== 'string' || !id.trim()) return null;
  return JSON.stringify(hit.lane === 'sessions'
    ? [hit.lane, field, id, row.session_id, row.source ?? row.provider]
    : [hit.lane, id]);
}

type ReturnPoint = {
  scope: string;
  query: string;
  lane: LaneId;
  id: string;
  facet: ExplorerController['facet'];
  list: boolean;
};

export function useExplorerAddress(explorer: ExplorerController, list: boolean) {
  const [params, setParams] = useSearchParams();
  const { state } = useLocation();
  const scope = useScope((s) => scopeKey(s.scope));
  const pending = useRef<ReturnPoint | null>(state?.explorer ?? null);
  const { submitted, laneFilter, select, peek, facet, laneRows } = explorer;
  useEffect(() => {
    const lane = asLaneId(params.get('lane'));
    if (lane) explorer.setLaneFilter(lane);
    const query = params.get('q')?.trim();
    if (query) explorer.submit(query);
    // Read once per visit. Scope changes are handled by the controller.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const previous = useRef({ submitted, laneFilter });
  useEffect(() => {
    if (previous.current.submitted === submitted && previous.current.laneFilter === laneFilter) return;
    previous.current = { submitted, laneFilter };
    if ((params.get('q') ?? '') === submitted && params.get('lane') === laneFilter) return;
    const next = new URLSearchParams(params);
    if (submitted) next.set('q', submitted);
    else next.delete('q');
    if (laneFilter) next.set('lane', laneFilter);
    else next.delete('lane');
    setParams(next, { replace: true });
  }, [submitted, laneFilter, params, setParams]);

  useEffect(() => {
    const saved = pending.current;
    if (!saved || saved.query !== submitted || saved.scope !== scope) return;
    const lane = asLaneId(saved.lane);
    if (!lane || (laneFilter && lane !== laneFilter)) return;
    const matches = laneRows.get(lane)?.filter((hit) => address(hit) === saved.id);
    if (!matches || matches.length !== 1) return;
    pending.current = null;
    select(matches[0]!);
    if (saved.facet && asLaneId(saved.facet.lane) && typeof saved.facet.value === 'string') {
      explorer.setFacet(saved.facet);
    }
  }, [explorer.setFacet, laneFilter, laneRows, scope, select, submitted]);

  // Keep opaque identities in the browser history entry, never a copy of
  // the result, transcript, or payload in a shared search URL.
  return useCallback((hit: Hit | null) => {
    pending.current = null;
    select(hit);
    peek(null);
    const id = hit && address(hit);
    if (!id && !state?.explorer) return;
    const saved: ReturnPoint | null = id && hit ? { scope, query: submitted, lane: hit.lane, id, facet, list } : null;
    setParams(params, { replace: true, state: { ...state, explorer: saved } });
  }, [facet, list, params, peek, scope, select, setParams, state, submitted]);
}
