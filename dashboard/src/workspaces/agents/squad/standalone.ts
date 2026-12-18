import type {
  AnalyticsSubagentNodeV1,
  AnalyticsSubagentTreePayloadV1,
  DashboardEnvelopeV1,
} from '../../../contracts/generated.ts';
import { scopeKey, type DashboardScope } from '../../../data/scope/store.ts';
import { subagentLabel } from '../subagentTree.ts';
import type { Squad } from './model.ts';

export function standaloneActorId(
  scope: DashboardScope,
  node: AnalyticsSubagentNodeV1,
): string {
  return actorId(scope, node.provider, node.session_id);
}

export function standaloneSquad(
  scope: DashboardScope,
  { payload, coverage, domain_state, freshness }: DashboardEnvelopeV1<AnalyticsSubagentTreePayloadV1>,
): Squad | null {
  if (!payload.available) return null;
  const actorIds = new Set(payload.nodes.map((node) => standaloneActorId(scope, node)));
  const actors = payload.nodes.map((node) => {
    const id = standaloneActorId(scope, node);
    const parentId = node.link === 'linked' && node.parent_session_id !== null
      ? actorId(scope, node.provider, node.parent_session_id)
      : null;

    return {
      id,
      threadId: node.session_id,
      name: subagentLabel(node),
      provider: node.provider,
      parentId: parentId !== null && actorIds.has(parentId) ? parentId : null,
      link: node.link,
      status: null,
      retained: true as const,
      startedAt: observationStamp(node.started_at),
      endedAt: observationStamp(node.ended_at),
    };
  });

  return {
    scope: scopeKey(scope),
    actors,
    operations: [],
    requests: [],
    coverage: {
      actors: payload.truncated || coverage.completeness !== 'complete' || domain_state === 'partial'
        ? 'partial'
        : 'complete',
      operations: 'unavailable',
      requests: 'unavailable',
      stale: freshness.state === 'stale' || domain_state === 'stale',
      reasons: [
        ...(payload.truncated ? ['The retained session tree reached its scan limit.'] : []),
        ...coverage.omission_reasons.filter((reason) => reason !== 'analytics_subagent_tree_scan_ceiling_reached'),
        'The retained session store does not report live operations or requests.',
      ],
    },
  };
}

function actorId(scope: DashboardScope, provider: string, sessionId: string): string {
  return JSON.stringify([scopeKey(scope), provider, sessionId]);
}

function observationStamp(seconds: number | null): string | null {
  if (seconds === null) return null;
  const time = new Date(seconds * 1000);
  return Number.isNaN(time.getTime()) ? null : time.toISOString();
}
