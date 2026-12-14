import type { PluginSearch, PluginSearchRequest } from '@t3tools/plugin-api/ui';
import { adoptedRecallLimit, readAdoptedDecisions } from './adoption/readDefinition.ts';
import { readDecisions } from './decisionSearch.ts';

const maxResults = 10;
const maxTitleLength = 200;

export function stableDecisionKey(path: string, revision: number) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < path.length; i++) {
    hash ^= path.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `decision:${revision}:${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

export function boundedDecisionTitle(path: string, revision: number, length = maxTitleLength) {
  const suffix = ` · revision ${revision}`;
  const maxPath = Math.max(1, length - suffix.length - 1);
  const displayPath = path.length > maxPath ? `…${path.slice(-(maxPath - 1))}` : path;
  return `${displayPath}${suffix}`;
}

export const adoptedDecisionKey = (digest: string, index: number) => `decision:adopted:${digest}:${index}`;

async function searchAdopted(request: PluginSearchRequest, query: string) {
  const { scope, signal } = request;
  if (!query || !scope?.environmentId || !scope.projectId || !scope.threadId) return { results: [] };
  const limit = Math.min(request.limit, adoptedRecallLimit);
  const response = await request.invoke(readAdoptedDecisions, { recall: { query, limit } });
  if (signal.aborted || !response.ok || response.value.state !== 'matches' ||
    response.value.adoption.source.projectId !== scope.projectId) return { results: [] };
  const { adoption, matches } = response.value;
  return { results: matches.slice(0, limit).map(({ index, id, revision }) => {
    const resultKey = adoptedDecisionKey(adoption.digest, index);
    return {
      id: resultKey,
      title: `Adopted · ${boundedDecisionTitle(id, revision, maxTitleLength - 'Adopted · '.length)}`,
      destination: { pageId: 'tracedecay/workspace/squad', resultKey },
    };
  }) };
}

export const searchBackgroundConsumers: PluginSearch = async (request: PluginSearchRequest) => {
  const query = request.query.trim();
  if (request.signal.aborted || !query || request.limit <= 0) return { results: [] };
  // Only an explicit request can search the reviewed archive.
  if (/^adopted:/i.test(query)) return searchAdopted(request, query.slice('adopted:'.length).trim());
  const limit = Math.min(request.limit, maxResults);
  const response = await request.invoke(readDecisions, { query, limit });
  if (request.signal.aborted || !response.ok || response.value.state !== 'ready') return { results: [] };
  const results = response.value.decisions.slice(0, limit).map(decision => {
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
