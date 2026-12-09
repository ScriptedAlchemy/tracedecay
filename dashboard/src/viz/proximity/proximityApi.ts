import { useQuery } from '@tanstack/react-query';
import {
  FeedbackProximityReadRequestV1Schema,
  FeedbackProximityReadResultV1Schema,
  type FeedbackProximityReadResultV1,
} from '../../contracts/generated.ts';
import { scopeKey, scopedUrl, useScope } from '../../data/scope/store.ts';
import {
  callApplication,
  type ApplicationResult,
  type ApplicationRoute,
} from '../../data/applicationApi.ts';

export const FEEDBACK_PROXIMITY_ROUTE = {
  operation: 'operation.application.feedback_proximity',
  path: '/api/feedback/proximity',
  request: FeedbackProximityReadRequestV1Schema,
  response: FeedbackProximityReadResultV1Schema,
} as const satisfies ApplicationRoute<unknown, unknown>;

export function useFeedbackProximity(enabled: boolean) {
  const scope = useScope((state) => state.scope);
  return useQuery<ApplicationResult<FeedbackProximityReadResultV1>>({
    queryKey: ['feedback', 'proximity', scopeKey(scope)],
    enabled,
    queryFn: ({ signal }) =>
      callApplication(
        FEEDBACK_PROXIMITY_ROUTE,
        { observed_at: Date.now() * 1_000 },
        scopedUrl(scope, FEEDBACK_PROXIMITY_ROUTE.path),
        signal,
      ),
  });
}
