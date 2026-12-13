import { useQuery, type UseQueryOptions } from '@tanstack/react-query';
import {
  CodeIndexFreshnessPayloadV1Schema,
  type CodeIndexFreshnessPayloadV1,
} from '../../contracts/generated.ts';
import { fetchEnvelope, type EnvelopeResult } from './envelope.ts';
import { scopeKey, scopedUrl, useScope, type DashboardScope } from '../scope/store.ts';

const CODE_INDEX_FRESHNESS_URL = '/api/code-index/freshness';
const CODE_INDEX_FRESHNESS_QUERY_KEY = ['code-index', 'freshness'] as const;

export function codeIndexFreshnessQueryKey(scope: Parameters<typeof scopeKey>[0]) {
  return [...CODE_INDEX_FRESHNESS_QUERY_KEY, scopeKey(scope)] as const;
}

function fetchCodeIndexFreshness(
  scope: DashboardScope,
  signal?: AbortSignal,
): Promise<EnvelopeResult<CodeIndexFreshnessPayloadV1>> {
  return fetchEnvelope(scopedUrl(scope, CODE_INDEX_FRESHNESS_URL), CodeIndexFreshnessPayloadV1Schema, {
    signal,
  });
}

type CodeIndexFreshnessOptions = Omit<
  UseQueryOptions<EnvelopeResult<CodeIndexFreshnessPayloadV1>>,
  'queryKey' | 'queryFn'
>;

export function useCodeIndexFreshness(options?: CodeIndexFreshnessOptions) {
  const scope = useScope((state) => state.scope);
  return useQuery({
    queryKey: codeIndexFreshnessQueryKey(scope),
    queryFn: ({ signal }) => fetchCodeIndexFreshness(scope, signal),
    ...options,
  });
}
