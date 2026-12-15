import type { DashboardScope } from '../../data/scope/store.ts';
import { reachabilityQuery } from '../../viz/scene/useReachability.ts';
import type { RepositoryGraph } from './squad/model.ts';

type Findings = {
  generation: string;
  observedAt: number;
  limitations: readonly string[];
  unused: NonNullable<RepositoryGraph['unused']>;
};

// Share one bounded scan while paging. Opting out drops the result because
// build manifests can change without a new code graph generation.
export function standaloneReview(scope: DashboardScope) {
  let current: Findings | undefined;
  return async (enabled: boolean, generation: string, signal: AbortSignal) => {
    if (!enabled) {
      current = undefined;
      return;
    }
    if (current?.generation === generation && Date.now() - current.observedAt < 60_000) return current;
    current = undefined;
    const report = await reachabilityQuery(scope, generation).queryFn({ signal });
    signal.throwIfAborted();
    current = {
      generation, observedAt: Date.now(), limitations: report.limitations,
      unused: {
        candidates: report.candidates.map(({ line, ...item }) => ({ ...item, startLine: line })),
        unmounted: report.unmounted, limited: false,
      },
    };
    return current;
  };
}
