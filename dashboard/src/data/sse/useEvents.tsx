import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { ReactNode } from 'react';
import {
  useQueryClient,
  type InvalidateOptions,
  type QueryClient,
  type QueryFilters,
} from '@tanstack/react-query';
import {
  connectEvents,
  eventProjectId,
  type LiveActivityPulse,
  type SseConnection,
  type SseConnectionState,
} from './connect.ts';
import { isRecord } from '../query/responseBody.ts';
import type { SseBatch, SseReducerStats } from './types.ts';
import {
  projectRegistryInvalidationKey,
  useProjectRegistry,
  projectRegistryPayload,
} from '../query/projectRegistry.ts';
import { codeIndexFreshnessQueryKey } from '../query/codeIndexFreshness.ts';
import type { EnvelopeResult } from '../query/envelope.ts';
import { transportFailure } from '../query/transportFailure.ts';
import type { CodeIndexFreshnessPayloadV1 } from '../../contracts/generated.ts';
import { scopeKey } from '../scope/store.ts';

/**
 * Period of the render clock. The plan bounds SSE-driven work at "at most ten
 * renders/s/view", so the render layer owns this clock, the reducer owns no
 * timers. The connection notifies once per received frame, which is the full
 * arrival rate (up to the plan's peak of 1,000/s); every subscriber downstream
 * of this clock instead sees a trailing tick. A tick is only scheduled when
 * none is already pending, so consecutive ticks are always at least this far
 * apart and the rate is a ceiling rather than an average.
 */
const RENDER_TICK_MS = 100;

interface RenderClock {
  subscribe(listener: () => void): () => void;
  /** Detach from the connection and cancel a pending tick. */
  stop(): void;
}

function createRenderClock(connection: SseConnection): RenderClock {
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const detach = connection.subscribe(() => {
    if (timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      for (const listener of [...listeners]) listener();
    }, RENDER_TICK_MS);
  });
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    stop() {
      detach();
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

const EventsContext = createContext<SseConnection | null>(null);
const RenderClockContext = createContext<RenderClock | null>(null);

/** The connection and its clock, created and torn down together. */
interface LiveStream {
  readonly connection: SseConnection;
  readonly clock: RenderClock;
}

/** One app-wide event-stream connection; workspaces never open EventSources. */
export function EventsProvider({ children, url }: { children: ReactNode; url?: string }) {
  // Opening the EventSource and subscribing the clock are external effects, so
  // they live in a committed effect with a matching teardown, not in render: a
  // render discarded before commit has no cleanup for a connection it opened,
  // and setup, cleanup, then setup again (StrictMode, a URL change) must reconnect rather
  // than keep handing out a closed memoized object. State, not a ref, so
  // consumers re-render once the stream exists; the first commit publishes
  // `null`, which every hook below already reads as "no stream".
  const [stream, setStream] = useState<LiveStream | null>(null);
  useEffect(() => {
    const connection = connectEvents(url);
    const clock = createRenderClock(connection);
    setStream({ connection, clock });
    return () => {
      clock.stop();
      connection.close();
    };
  }, [url]);
  const queryClient = useQueryClient();
  const registry = useProjectRegistry();
  const listing = projectRegistryPayload(registry.data);
  const activeProjectId = listing?.status === 'ok' ? listing.active_project_id : null;
  const getTargetedInvalidationKeys = useEffectEvent((batch: SseBatch) =>
    targetedInvalidationKeys(batch, activeProjectId),
  );
  useEffect(() => {
    if (stream === null) return;
    const { connection, clock } = stream;
    const { reducer } = connection;
    let stopped = false;

    const invalidate = (keys: ReadonlyArray<readonly string[]>): Array<Promise<void>> =>
      keys.map((queryKey) =>
        replaceReads(queryClient, queryKey.length === 0 ? undefined : { queryKey: [...queryKey] }, {
          throwOnError: true,
        }),
      );

    function startCanonicalRefresh(keys: ReadonlyArray<ReadonlyArray<string>>): void {
      const token = reducer.beginReseed();
      void refreshFailure(invalidate(keys)).then((rejection) => {
        const failure = rejection ?? unreadReason(queryClient);
        if (failure === null) reducer.commitReseed(token);
        else reducer.abortReseed(token, failure);
        // If a signal arrived while that was in flight, the commit superseded
        // nothing and exactly one follow-up runs here. The reducer refuses a
        // further one until a newer signal arrives, so the chain is
        // bounded by real signals rather than by ticks.
        startOutstandingRefresh();
      });
    }

    function startOutstandingRefresh(): void {
      if (!stopped && reducer.canonicalRefreshOutstanding()) {
        startCanonicalRefresh([CANONICAL_INVALIDATION_KEY]);
      }
    }

    function applyTargeted(batch: SseBatch): void {
      for (const pending of invalidate(getTargetedInvalidationKeys(batch))) {
        void pending.catch(() => {
          reducer.requestCanonicalRefresh('invalidation_failed');
          startOutstandingRefresh();
        });
      }
    }

    const unsubscribe = clock.subscribe(() => {
      // A tick also fires for connection-state changes, which carry no batch.
      if (!reducer.hasPending()) return;
      const batch = reducer.takeBatch();
      if ((batch.refetch || batch.stale) && reducer.canonicalRefreshOutstanding()) {
        // The whole-projection key this maps a canonical batch to subsumes every
        // targeted key, so it is the only refresh this batch needs.
        startCanonicalRefresh(invalidationKeysForBatch(batch));
        return;
      }
      // Not the batch that starts a refresh, either nothing canonical happened,
      // or one is already in flight and this batch has to wait its turn. Either
      // way its events name query roots that are narrower than the canonical
      // reseed and still worth refreshing now; discarding them was the defect.
      applyTargeted(batch);
      startOutstandingRefresh();
    });
    return () => {
      stopped = true;
      unsubscribe();
    };
  }, [stream, queryClient]);
  // Outlives project switches, so a switch is not mistaken for a new seal.
  const [sealedGenerations] = useState(() => new Map<string, string | null>());
  useEffect(
    () =>
      queryClient.getQueryCache().subscribe((event) => {
        if (event.type !== 'updated' || event.action.type !== 'success') return;
        const scopes = sealedGenerationScopes(
          sealedGenerations,
          event.query.queryKey,
          event.query.state.data,
          activeProjectId,
        );
        if (scopes.length === 0) return;
        void replaceReads(queryClient, {
          predicate: (query) => isGraphReadIn(query.queryKey, scopes),
        });
      }),
    [activeProjectId, queryClient, sealedGenerations],
  );
  return (
    <EventsContext.Provider value={stream?.connection ?? null}>
      <RenderClockContext.Provider value={stream?.clock ?? null}>{children}</RenderClockContext.Provider>
    </EventsContext.Provider>
  );
}

/**
 * Invalidate reads and replace the ones in flight.
 *
 * React Query replaces pending refetches only when data is cached. Replace an
 * uncached read too, so a snapshot older than the signal cannot satisfy it.
 */
function replaceReads(
  client: QueryClient,
  filters?: Pick<QueryFilters, 'queryKey' | 'predicate'>,
  options?: InvalidateOptions,
): Promise<void> {
  void client.cancelQueries(
    {
      ...filters,
      type: 'active',
      fetchStatus: 'fetching',
      predicate: (query) =>
        query.state.data === undefined && (filters?.predicate?.(query) ?? true),
    },
    { silent: true },
  );
  return client.invalidateQueries(filters, options);
}

/** Why a settled refresh left a view without a reading. The fetchers resolve
 * with a transport failure, so no invalidation rejects when the daemon is away. */
function unreadReason(client: QueryClient): string | null {
  for (const query of client.getQueryCache().findAll({ type: 'active' })) {
    const reason = transportFailure(query.state.data);
    if (reason !== null) return reason;
  }
  return null;
}

/** The canonical whole-projection refresh: every query, no key filter. */
const CANONICAL_INVALIDATION_KEY: ReadonlyArray<string> = [];

export function invalidationKeysForBatch(
  batch: SseBatch,
): ReadonlyArray<ReadonlyArray<string>> {
  if (batch.refetch || batch.stale) return [CANONICAL_INVALIDATION_KEY];
  return targetedInvalidationKeys(batch);
}

/**
 * The query roots the batch's own events name, with no canonical escalation.
 * These stay valid while a canonical refresh is in flight: each is narrower than
 * the whole-projection reseed, so issuing them costs one refetch apiece and
 * keeps the view honest instead of waiting out a refresh that may take several
 * ticks to settle.
 */
export function targetedInvalidationKeys(
  batch: SseBatch,
  activeProjectId: string | null = null,
): ReadonlyArray<readonly string[]> {
  let storage = false;
  let projects = false;
  const codeIndexProjects = new Set<string>();
  for (const event of batch.events) {
    if (!isRecord(event.payload)) continue;
    if (event.payload['family'] === 'storage_telemetry_invalidated') storage = true;
    if (event.payload['family'] === 'project_registry_changed') projects = true;
    if (event.payload['family'] === 'code_index_activity') {
      const projectId = eventProjectId(event);
      if (projectId !== null) codeIndexProjects.add(projectId);
    }
  }
  const keys: Array<readonly string[]> = [];
  if (storage) keys.push(['storage', 'telemetry']);
  // The registry root, taken from the module that owns every registry key, so
  // this reaches the listing and each per-project entry by prefix. Written as a
  // literal here, it named exactly one of the four keys that read the registry
  // and silently missed the rest, including the scope bar's, which is where
  // activation is reconciled.
  if (projects) keys.push([...projectRegistryInvalidationKey]);
  for (const projectId of codeIndexProjects) {
    keys.push(codeIndexFreshnessQueryKey({ kind: 'project', projectId }));
    if (projectId === activeProjectId) {
      keys.push(codeIndexFreshnessQueryKey({ kind: 'all' }));
    }
  }
  return keys;
}

const FRESHNESS_ROOT = codeIndexFreshnessQueryKey({ kind: 'all' }).slice(0, -1);

/**
 * Scope tokens whose graph reads a code-index freshness reading has outdated.
 *
 * A `code_index_activity` pulse only says paths were queued, and it already
 * refreshes freshness. The graph changes when a worktree seals a new generation,
 * which only freshness reports. So graph reads are invalidated on that
 * transition and nothing else. `sealed` is shared by every freshness query, so
 * a seal seen by both the project and the all-projects reading invalidates once.
 * A worktree seen for the first time is a baseline, not a change.
 */
export function sealedGenerationScopes(
  sealed: Map<string, string | null>,
  queryKey: readonly unknown[],
  data: unknown,
  activeProjectId: string | null,
): string[] {
  if (
    queryKey.length !== FRESHNESS_ROOT.length + 1
    || FRESHNESS_ROOT.some((part, index) => queryKey[index] !== part)
  ) {
    return [];
  }
  const result = data as EnvelopeResult<CodeIndexFreshnessPayloadV1> | undefined;
  if (result?.outcome !== 'envelope') return [];
  const { envelope } = result;
  let resealed = false;
  for (const worktree of envelope.payload.worktrees) {
    const root = worktree.worktree_root;
    const generation = worktree.latest_generation_id;
    if (sealed.has(root) && sealed.get(root) !== generation) resealed = true;
    sealed.set(root, generation);
  }
  if (!resealed) return [];
  // The route serves one project; its envelope names it. Graph routes under the
  // all-projects scope read the active project, so they share its seal.
  const projectId = envelope.scope.project_id;
  if (!projectId) return [String(queryKey[queryKey.length - 1])];
  const scopes = [scopeKey({ kind: 'project', projectId })];
  if (projectId === activeProjectId) scopes.push(scopeKey({ kind: 'all' }));
  return scopes;
}

/** Graph reads carry their scope token last, see `scopedQueryKey`. */
function isGraphReadIn(queryKey: readonly unknown[], scopes: readonly string[]): boolean {
  return queryKey[0] === 'graph' && scopes.includes(String(queryKey[queryKey.length - 1]));
}

/**
 * Await every invalidation and report the first rejection instead of treating it
 * as success. `Promise.allSettled` on its own hides failures, a rejected
 * invalidation still resolves the aggregate, which is how a refresh that never
 * happened came to clear the projection's stale flag.
 */
async function refreshFailure(invalidations: Array<Promise<void>>): Promise<string | null> {
  const results = await Promise.allSettled(invalidations);
  for (const result of results) {
    if (result.status === 'rejected') return describeRejection(result.reason);
  }
  return null;
}

function describeRejection(reason: unknown): string {
  if (reason instanceof Error) return reason.message;
  return typeof reason === 'string' && reason.length > 0 ? reason : 'canonical refresh rejected';
}

export function useEventsConnection(): SseConnection | null {
  return useContext(EventsContext);
}

/**
 * Subscribe a view to the coalesced render clock. Views must never subscribe to
 * the connection directly: that notifies once per frame and would re-render at
 * the arrival rate instead of the plan's ten renders/s/view ceiling.
 */
function useRenderTick(): (onStoreChange: () => void) => () => void {
  const clock = useContext(RenderClockContext);
  return useCallback(
    (onStoreChange: () => void) => (clock ? clock.subscribe(onStoreChange) : () => {}),
    [clock],
  );
}

/**
 * Whether the projection the views are drawing has been reconciled with the
 * stream, as a state that cannot be mistaken for health.
 *
 * A canonical refresh that REJECTS leaves the reducer stale on purpose and does
 * not retry on its own, because retrying a failing refresh every tick is the
 * storm the render clock exists to prevent. That is the right behaviour and it
 * has one consequence: without something rendering this, the dashboard would sit
 * on a projection it knows is stale while the link indicator still read `live`.
 * A connection can be perfectly healthy while the data behind it is not, so the
 * two are reported separately.
 */
export type ProjectionSync =
  /** Reconciled: no canonical signal is owed and none has failed. */
  | { readonly kind: 'synced' }
  /** A canonical refresh is running now. */
  | { readonly kind: 'resyncing' }
  /** Staleness is owed a refresh that has not started or completed. */
  | { readonly kind: 'stale'; readonly reason: string | null }
  /** A canonical refresh rejected; the projection is knowingly behind. */
  | { readonly kind: 'failed'; readonly reason: string }
  /** No connection is mounted, so there is nothing to reconcile against. */
  | { readonly kind: 'unmounted' };

/** Pure derivation, so the mapping is testable without a DOM or a clock. */
export function projectionSyncFrom(stats: SseReducerStats | null): ProjectionSync {
  if (stats === null) return { kind: 'unmounted' };
  const phase = stats.reseed;
  switch (phase.phase) {
    case 'failed':
      return { kind: 'failed', reason: phase.reason };
    case 'in_flight':
      return { kind: 'resyncing' };
    case 'superseded':
      // The refresh that settled was answering an older signal, so a newer one
      // is still owed: behind, not reconciled.
      return { kind: 'stale', reason: stats.refetchReason };
    case 'idle':
    case 'committed':
      return stats.stale || stats.canonicalRefreshOutstanding
        ? { kind: 'stale', reason: stats.refetchReason }
        : { kind: 'synced' };
    default: {
      const unhandled: never = phase;
      return unhandled;
    }
  }
}

/** Identity of a sync reading, so the snapshot stays referentially stable across
 * ticks that did not change it, `useSyncExternalStore` re-renders on every new
 * object, and `stats()` allocates one per call. */
function syncKey(sync: ProjectionSync): string {
  return sync.kind === 'failed' || sync.kind === 'stale'
    ? `${sync.kind}\u0000${sync.reason ?? ''}`
    : sync.kind;
}

export function useProjectionSync(): ProjectionSync {
  const connection = useEventsConnection();
  const subscribe = useRenderTick();
  const cache = useRef<{ key: string; value: ProjectionSync } | null>(null);
  const getSnapshot = useCallback(() => {
    const next = projectionSyncFrom(connection ? connection.reducer.stats() : null);
    const key = syncKey(next);
    if (cache.current === null || cache.current.key !== key) cache.current = { key, value: next };
    return cache.current.value;
  }, [connection]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useEventStreamState(): {
  state: SseConnectionState;
  lastEventAt: number | null;
} {
  const connection = useEventsConnection();
  const subscribe = useRenderTick();
  const state = useSyncExternalStore(subscribe, () =>
    connection ? connection.state() : 'offline',
  );
  return { state, lastEventAt: connection?.lastEventAt() ?? null };
}

/**
 * Live pulses for the activation visualizations. The revision is the render
 * trigger (a number, a stable snapshot for `useSyncExternalStore`); callers
 * read the pulse ring and apply only what is newer than what they last drew.
 * The revision advances with every accepted event, but it is only *observed* on
 * a render tick, so a burst redraws the ring at most ten times a second.
 */
export function useLiveActivity(): {
  pulses: readonly LiveActivityPulse[];
  revision: number;
} {
  const connection = useEventsConnection();
  const subscribe = useRenderTick();
  const revision = useSyncExternalStore(subscribe, () =>
    connection ? connection.activityRevision() : 0,
  );
  return { pulses: connection?.activity() ?? EMPTY_PULSES, revision };
}

const EMPTY_PULSES: readonly LiveActivityPulse[] = [];
