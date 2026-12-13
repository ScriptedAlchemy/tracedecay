import type { PluginSearch, PluginSearchRequest } from '@t3tools/plugin-api/ui';
import { readDecisions } from './decisionSearch.ts';

const maxResults = 10;
const maxTitleLength = 200;

type DecisionHit = {
  readonly path: string;
  readonly revision: number;
};

export function stableDecisionKey(path: string, revision: number) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < path.length; i++) {
    hash ^= path.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `decision:${revision}:${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

export function boundedDecisionTitle(path: string, revision: number) {
  const suffix = ` · revision ${revision}`;
  const maxPath = Math.max(1, maxTitleLength - suffix.length - 1);
  const displayPath = path.length > maxPath ? `…${path.slice(-(maxPath - 1))}` : path;
  return `${displayPath}${suffix}`;
}

export const searchBackgroundConsumers: PluginSearch = async (request: PluginSearchRequest) => {
  const query = request.query.trim();
  if (!query) return { results: [] };
  const response = await request.invoke(readDecisions, { query, limit: maxResults });
  if (!response.ok || response.value.state !== 'ready') return { results: [] };
  const decisions = response.value.decisions as unknown as readonly DecisionHit[];
  const results = decisions.slice(0, request.limit || maxResults).map(decision => {
    const resultKey = stableDecisionKey(decision.path, decision.revision);
    return {
      id: resultKey,
      title: boundedDecisionTitle(decision.path, decision.revision),
      destination: { pageId: 'tracedecay/workspace/squad', resultKey },
    };
  });
  return { results };
};

export const backgroundConsumerSearchSource = {
  localId: 'background-consumers',
  kind: 'search.source' as const,
  search: searchBackgroundConsumers,
};
