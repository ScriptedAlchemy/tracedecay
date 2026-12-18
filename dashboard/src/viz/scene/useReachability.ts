import { useQuery } from '@tanstack/react-query';
import { StructureReadV16Schema, type ReachabilityMeasurementV1 } from '../../contracts/generated';
import { fetchEnvelope } from '../../data/query/envelope';
import { scopedUrl, scopeKey, useScope, type DashboardScope } from '../../data/scope/store';

export function reachabilityQuery(scope: DashboardScope, generation: string) {
  return {
    queryKey: ['graph', 'reachability', generation, scopeKey(scope)],
    // A manifest edit can change reachability without a new graph generation.
    staleTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<ReachabilityMeasurementV1> => {
      if (scope.kind !== 'project') throw new Error('Select a project to inspect reachability.');
      const url = scopedUrl(scope, '/api/plugins/graph/reachability');
      const result = await fetchEnvelope(url, StructureReadV16Schema, { signal });
      if (result.outcome !== 'envelope') throw new Error(result.detail ?? result.state);
      const { scope: owner, authorization, freshness, payload, domain_state } = result.envelope;
      if (owner.project_id !== scope.projectId || authorization.outcome !== 'authorized')
        throw new Error('Reachability is unavailable for this project.');
      if (payload.status !== 'measured') throw new Error(payload.detail);
      if (freshness.state !== 'fresh' || !['ready', 'partial', 'complete_zero_findings'].includes(domain_state)
        || result.envelope.version.graph_version !== generation
        || payload.measurement.graph_generation !== generation)
        throw new Error('The index changed. Refresh the file map to review it.');
      return payload.measurement;
    },
  };
}

export function useReachability(generation: string, enabled: boolean) {
  const scope = useScope(s => s.scope);
  return useQuery({ ...reachabilityQuery(scope, generation), enabled });
}
