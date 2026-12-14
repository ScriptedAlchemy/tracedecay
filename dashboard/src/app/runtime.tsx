import type { ReactNode } from 'react';
import { EventsProvider } from '../data/sse/useEvents.tsx';
import { scopedUrl, useScope } from '../data/scope/store.ts';

/**
 * One EventSource for the selected dashboard scope. `connectEvents` derives
 * delivery acknowledgements from the same URL, so both the stream and its
 * receipts follow `/api/projects/{id}/…` when a project is selected.
 */
export function ScopedEventsProvider({ children }: { children: ReactNode }) {
  const scope = useScope((s) => s.scope);
  const eventsUrl = scopedUrl(scope, '/api/events');
  return <EventsProvider url={eventsUrl}>{children}</EventsProvider>;
}
