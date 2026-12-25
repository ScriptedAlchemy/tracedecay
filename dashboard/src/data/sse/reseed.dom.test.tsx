import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveFixture } from '../../../stories/fixtures/data.ts';
import { DashboardEnvelopeV1Schema, ProjectsPayloadV1Schema } from '../../contracts/generated.ts';
import { codeIndexFreshnessQueryKey } from '../query/codeIndexFreshness.ts';
import { projectRegistryListKey } from '../query/projectRegistry.ts';
import { UNSCOPED_CACHE_KEY } from '../scope/store.ts';
import type { SseConnection } from './connect.ts';
import { MAX_QUEUED_EVENTS, type SseReducerStats } from './types.ts';
import { EventsProvider, useEventsConnection } from './useEvents.tsx';

type Listener = (event: MessageEvent<string>) => void;

class FakeEventSource {
  static readonly CLOSED = 2;
  static instances: FakeEventSource[] = [];

  readonly listeners = new Map<string, Listener[]>();
  readyState = 1;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: Listener | null = null;

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }

  addEventListener(name: string, listener: Listener) {
    const listeners = this.listeners.get(name) ?? [];
    listeners.push(listener);
    this.listeners.set(name, listeners);
  }

  emit(name: string, data: unknown) {
    const event = { data: JSON.stringify(data) } as MessageEvent<string>;
    for (const listener of this.listeners.get(name) ?? []) listener(event);
  }

  close() {
    this.readyState = FakeEventSource.CLOSED;
  }
}

/** The render clock's period in `useEvents.tsx`: one tick, one batch boundary. */
const RENDER_TICK_MS = 100;

/** Generation is the trailing segment of `run_id` (see `connect.ts`). */
const RUN_ID = 'run-1-1700000000000000';
const RECONNECTED_RUN_ID = 'run-2-1700000000000001';

/** A family the batch mapper routes to no targeted key: pure gap/overflow fuel. */
const NEUTRAL_FAMILY = 'code_index_invalidated';

function frame(stream: string, family: string, revision: number, runId = RUN_ID) {
  return {
    stream,
    run_id: runId,
    event_revision: revision,
    entity_revision: revision,
    scope: {
      project_id: 'project.alpha',
      storage_mode: 'profile_sharded',
      store_root: '/stores/project.alpha',
    },
    observation_time_micros: 1_700_000_000_000_000 + revision,
    source_watermark: null,
    coverage: { completeness: 'complete', denominator: 1 },
    kind: { family },
  };
}

/**
 * `invalidateQueries` under this file's control: every call parks until a case
 * resolves or rejects it, which is what keeps a refresh "in flight" for as long
 * as the case needs without any real elapsed time.
 */
function controlledInvalidation(client: QueryClient) {
  const parked: Array<{ resolve: () => void; reject: (reason: unknown) => void }> = [];
  const spy = vi.spyOn(client, 'invalidateQueries').mockImplementation(
    () =>
      new Promise<void>((resolve, reject) => {
        parked.push({ resolve: () => resolve(), reject });
      }),
  );
  return {
    spy,
    resolveAll: () => {
      for (const refresh of parked.splice(0)) refresh.resolve();
    },
    rejectAll: (reason: unknown) => {
      for (const refresh of parked.splice(0)) refresh.reject(reason);
    },
  };
}

/**
 * Settling a refresh starts a short microtask chain: the invalidation settles,
 * the transaction commits or aborts, and any follow-up is issued. Draining a
 * fixed handful of hops inside `act` runs that chain to quiescence
 * deterministically, with no timer and no sleep.
 */
async function settleRefreshes(action: () => void): Promise<void> {
  await act(async () => {
    action();
    for (let hop = 0; hop < 8; hop += 1) await Promise.resolve();
  });
}

let connection: SseConnection | null = null;

function Probe() {
  connection = useEventsConnection();
  return null;
}

function reducerStats(): SseReducerStats {
  if (connection === null) throw new Error('EventsProvider published no connection');
  return connection.reducer.stats();
}

function newClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

function setActiveProject(client: QueryClient, projectId: string) {
  const envelope = DashboardEnvelopeV1Schema(ProjectsPayloadV1Schema).parse(
    resolveFixture('/api/projects'),
  );
  client.setQueryData([...projectRegistryListKey, UNSCOPED_CACHE_KEY], {
    outcome: 'envelope',
    envelope: { ...envelope, payload: { ...envelope.payload, active_project_id: projectId } },
  });
}

function mount(client: QueryClient) {
  return render(
    <QueryClientProvider client={client}>
      <EventsProvider url="/api/events">
        <Probe />
      </EventsProvider>
    </QueryClientProvider>,
  );
}

async function tick(emit?: () => void): Promise<void> {
  await act(async () => {
    emit?.();
    vi.advanceTimersByTime(RENDER_TICK_MS);
  });
}

/** Open a canonical refresh with a revision gap and leave it in flight. */
async function openRefreshWithGap(source: FakeEventSource): Promise<void> {
  await tick(() => {
    source.emit('code_index_activity', frame('code_index_activity', NEUTRAL_FAMILY, 1));
    source.emit('code_index_activity', frame('code_index_activity', NEUTRAL_FAMILY, 5));
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('EventSource', FakeEventSource);
  // The provider reads the registry itself, so a refresh needs a daemon that
  // answers it.
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(resolveFixture('/api/projects'))));
  FakeEventSource.instances = [];
  connection = null;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  FakeEventSource.instances = [];
});

describe('SSE canonical refresh, events during the window', () => {
  it('serves a gapless storage update during an overflow refresh with no cached reading', async () => {
    const client = newClient();
    const queryKey = ['storage', 'telemetry', 'all'];
    const snapshotRevision = MAX_QUEUED_EVENTS + 1;
    let finishSnapshot!: (revision: number) => void;
    const snapshot = new Promise<number>((resolve) => { finishSnapshot = resolve; });
    const queryFn = vi.fn<() => Promise<number>>()
      .mockRejectedValueOnce(new Error('initial read failed'))
      .mockReturnValueOnce(snapshot)
      .mockResolvedValue(snapshotRevision + 1);
    const observer = new QueryObserver(client, { queryKey, queryFn });
    const unsubscribe = observer.subscribe(() => {});
    try {
      mount(client);
      const source = FakeEventSource.instances[0]!;
      const storage = (revision: number) =>
        source.emit('storage_telemetry', frame('storage_telemetry', 'storage_telemetry_invalidated', revision));
      await tick();
      expect(client.getQueryState(queryKey)?.status).toBe('error');

      await tick(() => {
        storage(snapshotRevision);
        // A different stream overflows the queue, leaving storage contiguous.
        for (let revision = 1; revision <= MAX_QUEUED_EVENTS; revision++) {
          source.emit('heartbeat', frame('heartbeat', 'heartbeat', revision));
        }
      });
      expect(reducerStats().reseed).toEqual({ phase: 'in_flight', epoch: 1 });
      expect(queryFn).toHaveBeenCalledTimes(2);

      await tick(() => storage(snapshotRevision + 1));
      await settleRefreshes(() => finishSnapshot(snapshotRevision));
      expect(client.getQueryData(queryKey)).toBe(snapshotRevision + 1);
      expect(reducerStats()).toMatchObject({
        stale: false,
        canonicalEpoch: 1,
        reseed: { phase: 'committed', epoch: 1 },
      });
    } finally {
      unsubscribe();
    }
  });

  it('invalidates the targeted key of an event that lands mid-refresh', async () => {
    const client = newClient();
    const refresh = controlledInvalidation(client);
    mount(client);
    const source = FakeEventSource.instances[0]!;

    await openRefreshWithGap(source);
    expect(refresh.spy).toHaveBeenCalledTimes(1);
    expect(refresh.spy).toHaveBeenCalledWith(undefined, { throwOnError: true });

    await tick(() => {
      source.emit('project_registry', frame('project_registry', 'project_registry_changed', 1));
      source.emit('project_registry', frame('project_registry', 'project_registry_changed', 5));
    });

    expect(refresh.spy).toHaveBeenCalledTimes(2);
    expect(refresh.spy).toHaveBeenLastCalledWith({ queryKey: ['projects'] }, { throwOnError: true });
  });
});

describe('SSE canonical refresh, signals during the window', () => {
  it('serves a gap raised mid-refresh with exactly one follow-up', async () => {
    const client = newClient();
    const refresh = controlledInvalidation(client);
    mount(client);
    const source = FakeEventSource.instances[0]!;

    await openRefreshWithGap(source);
    expect(refresh.spy).toHaveBeenCalledTimes(1);

    await tick(() => {
      source.emit('code_index_activity', frame('code_index_activity', NEUTRAL_FAMILY, 20));
    });
    expect(refresh.spy).toHaveBeenCalledTimes(1);

    // The refresh settles. It was issued before the gap, so it commits nothing
    // and one follow-up runs.
    await settleRefreshes(() => refresh.resolveAll());
    expect(refresh.spy).toHaveBeenCalledTimes(2);
    expect(refresh.spy).toHaveBeenLastCalledWith(undefined, { throwOnError: true });

    // One follow-up, not a storm: contiguous traffic keeps the clock ticking
    // through the follow-up's own window without adding a third refresh, and
    // its commit ends the chain because no newer signal arrived.
    for (let revision = 21; revision <= 25; revision += 1) {
      await tick(() => {
        source.emit('code_index_activity', frame('code_index_activity', NEUTRAL_FAMILY, revision));
      });
    }
    expect(refresh.spy).toHaveBeenCalledTimes(2);

    await settleRefreshes(() => refresh.resolveAll());
    for (let revision = 26; revision <= 30; revision += 1) {
      await tick(() => {
        source.emit('code_index_activity', frame('code_index_activity', NEUTRAL_FAMILY, revision));
      });
    }
    expect(refresh.spy).toHaveBeenCalledTimes(2);
    expect(reducerStats().canonicalRefreshOutstanding).toBe(false);
  });

  it('serves epoch 2 on the same connection after the active project changes', async () => {
    const client = newClient();
    setActiveProject(client, 'project.beta');
    const refresh = controlledInvalidation(client);
    mount(client);
    const source = FakeEventSource.instances[0]!;
    const originalConnection = connection;

    await tick(() => source.emit('control', frame('dashboard_activity', 'resume_gap', 1)));
    expect(reducerStats().reseed).toEqual({ phase: 'in_flight', epoch: 1 });

    await act(async () => {
      source.emit('control', frame('dashboard_activity', 'resume_gap', 2));
      setActiveProject(client, 'project.alpha');
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(connection).toBe(originalConnection);
    await tick();
    expect(reducerStats()).toMatchObject({
      canonicalEpoch: 2,
      reseed: { phase: 'in_flight', epoch: 1 },
    });
    expect(refresh.spy).toHaveBeenCalledTimes(1);

    await settleRefreshes(() => refresh.resolveAll());
    expect(reducerStats().reseed).toEqual({ phase: 'in_flight', epoch: 2 });
    expect(refresh.spy).toHaveBeenCalledTimes(2);
    await settleRefreshes(() => refresh.resolveAll());
    expect(reducerStats()).toMatchObject({
      supersededEpoch: 2,
      reseed: { phase: 'committed', epoch: 2 },
    });

    await tick(() => {
      source.emit('code_index_activity', frame('code_index_activity', 'code_index_activity', 1));
    });
    expect(refresh.spy).toHaveBeenCalledTimes(4);
    expect(refresh.spy).toHaveBeenLastCalledWith(
      { queryKey: codeIndexFreshnessQueryKey({ kind: 'all' }) },
      { throwOnError: true },
    );
  });

  it('does not start an outstanding follow-up after the connection unmounts', async () => {
    const client = newClient();
    const refresh = controlledInvalidation(client);
    const { unmount } = mount(client);
    const source = FakeEventSource.instances[0]!;

    await tick(() => source.emit('control', frame('dashboard_activity', 'resume_gap', 1)));
    await tick(() => source.emit('control', frame('dashboard_activity', 'resume_gap', 2)));
    expect(reducerStats()).toMatchObject({
      canonicalEpoch: 2,
      reseed: { phase: 'in_flight', epoch: 1 },
    });
    unmount();

    await settleRefreshes(() => refresh.resolveAll());
    expect(source.readyState).toBe(FakeEventSource.CLOSED);
    expect(refresh.spy).toHaveBeenCalledTimes(1);
  });

  it('follows an overflow refresh with one more refresh for a later gap', async () => {
    const client = newClient();
    const refresh = controlledInvalidation(client);
    mount(client);
    const source = FakeEventSource.instances[0]!;
    const emit = (revision: number) =>
      source.emit('code_index_activity', frame('code_index_activity', NEUTRAL_FAMILY, revision));
    await tick(() => {
      for (let revision = 1; revision <= MAX_QUEUED_EVENTS + 1; revision++) emit(revision);
    });
    expect(reducerStats()).toMatchObject({ stale: true, reseed: { phase: 'in_flight', epoch: 1 } });
    await tick(() => emit(MAX_QUEUED_EVENTS + 2));
    expect(refresh.spy).toHaveBeenCalledTimes(1);
    await settleRefreshes(refresh.resolveAll);
    expect(refresh.spy).toHaveBeenCalledTimes(2);
    expect(reducerStats()).toMatchObject({ stale: true, reseed: { phase: 'in_flight', epoch: 2 } });
    await settleRefreshes(refresh.resolveAll);
    expect(reducerStats()).toMatchObject({ stale: false, supersededEpoch: 2 });
    expect(refresh.spy).toHaveBeenCalledTimes(2);
  });

  it('does not forgive an overflow raised mid-refresh', async () => {
    const client = newClient();
    const refresh = controlledInvalidation(client);
    mount(client);
    const source = FakeEventSource.instances[0]!;

    await openRefreshWithGap(source);
    expect(refresh.spy).toHaveBeenCalledTimes(1);
    expect(reducerStats().stale).toBe(false);

    // The queue overflows while that refresh is still in flight.
    await tick(() => {
      for (let revision = 6; revision <= 6 + MAX_QUEUED_EVENTS; revision += 1) {
        source.emit('code_index_activity', frame('code_index_activity', NEUTRAL_FAMILY, revision));
      }
    });
    expect(reducerStats().stale).toBe(true);
    expect(refresh.spy).toHaveBeenCalledTimes(1);

    // Committing a refresh that was issued before the overflow must not clear
    // the staleness the overflow raised: those events are still missing.
    await settleRefreshes(() => refresh.resolveAll());
    expect(reducerStats().stale).toBe(true);
    expect(refresh.spy).toHaveBeenCalledTimes(2);

    // Only the refresh that covers the overflow clears it.
    await settleRefreshes(() => refresh.resolveAll());
    expect(reducerStats().stale).toBe(false);
  });
});

describe('SSE canonical refresh, failure is not success', () => {
  it('retains stale data and leaves the epoch unsuperseded when an active query errors', async () => {
    const client = newClient();
    const queryKey = ['dashboard-reading'];
    client.setQueryData(queryKey, 'old data');
    const observer = new QueryObserver(client, {
      queryKey,
      staleTime: Infinity,
      queryFn: async () => {
        throw new Error('refetch failed');
      },
    });
    const unsubscribe = observer.subscribe(() => {});
    try {
      mount(client);
      const source = FakeEventSource.instances[0]!;
      await tick(() => {
        for (let revision = 1; revision <= MAX_QUEUED_EVENTS + 1; revision += 1) {
          source.emit('code_index_activity', frame('code_index_activity', NEUTRAL_FAMILY, revision));
        }
      });

      expect(client.getQueryState(queryKey)).toMatchObject({
        status: 'error',
        data: 'old data',
        isInvalidated: true,
      });
      expect(reducerStats()).toMatchObject({
        stale: true,
        canonicalEpoch: 1,
        supersededEpoch: 0,
        reseed: { phase: 'failed', epoch: 1, reason: 'refetch failed' },
      });
    } finally {
      unsubscribe();
    }
  });

  it('retains stale, the typed failure, and the watermarks when it rejects', async () => {
    const client = newClient();
    const refresh = controlledInvalidation(client);
    mount(client);
    const source = FakeEventSource.instances[0]!;

    await tick(() => {
      for (let revision = 1; revision <= MAX_QUEUED_EVENTS + 1; revision += 1) {
        source.emit('code_index_activity', frame('code_index_activity', NEUTRAL_FAMILY, revision));
      }
    });
    expect(refresh.spy).toHaveBeenCalledTimes(1);
    expect(reducerStats().lastEventRevision).toBe(MAX_QUEUED_EVENTS);

    await settleRefreshes(() => refresh.rejectAll(new Error('daemon unreachable')));

    const failed = reducerStats();
    expect(failed.stale).toBe(true);
    expect(failed.reseed).toEqual({
      phase: 'failed',
      epoch: 1,
      reason: 'daemon unreachable',
    });
    // A refresh that never happened superseded nothing, so the sequencing
    // memory it would have replaced is still there.
    expect(failed.lastEventRevision).toBe(MAX_QUEUED_EVENTS);
    // Nor is a failure a retry trigger: re-issuing the identical refresh every
    // tick is the storm the coalescing clock exists to prevent.
    await tick(() => {
      source.emit('code_index_activity', frame('code_index_activity', NEUTRAL_FAMILY, MAX_QUEUED_EVENTS + 2));
    });
    expect(refresh.spy).toHaveBeenCalledTimes(1);

    // A newer signal is a new attempt, though, here a reconnect.
    await tick(() => {
      source.emit('code_index_activity', frame('code_index_activity', NEUTRAL_FAMILY, 1, RECONNECTED_RUN_ID));
    });
    expect(refresh.spy).toHaveBeenCalledTimes(2);
    expect(refresh.spy).toHaveBeenLastCalledWith(undefined, { throwOnError: true });
  });

  it.each([
    [{ outcome: 'offline' }, 'the daemon is unreachable'],
    [{ outcome: 'transport', state: 'error', detail: 'HTTP 502' }, 'HTTP 502'],
  ])('does not commit when a read resolves as %j', async (failure, reason) => {
    const client = newClient();
    const queryKey = ['dashboard-reading'];
    client.setQueryData(queryKey, { outcome: 'ok', data: 'old' });
    const observer = new QueryObserver<unknown>(client, {
      queryKey,
      staleTime: Infinity,
      queryFn: async () => failure,
    });
    const unsubscribe = observer.subscribe(() => {});
    try {
      mount(client);
      await openRefreshWithGap(FakeEventSource.instances[0]!);
      expect(reducerStats()).toMatchObject({
        canonicalEpoch: 1,
        supersededEpoch: 0,
        reseed: { phase: 'failed', epoch: 1, reason },
      });
    } finally {
      unsubscribe();
    }
  });

  it('commits when the daemon answered with a refusal', async () => {
    const client = newClient();
    const queryKey = ['dashboard-reading'];
    client.setQueryData(queryKey, { outcome: 'ok', data: 'old' });
    const observer = new QueryObserver<unknown>(client, {
      queryKey,
      staleTime: Infinity,
      queryFn: async () => ({ outcome: 'denied' }),
    });
    const unsubscribe = observer.subscribe(() => {});
    try {
      mount(client);
      await openRefreshWithGap(FakeEventSource.instances[0]!);
      expect(reducerStats()).toMatchObject({
        supersededEpoch: 1,
        reseed: { phase: 'committed', epoch: 1 },
      });
    } finally {
      unsubscribe();
    }
  });

  it('escalates a failed targeted refetch to the canonical path', async () => {
    const client = newClient();
    const queryKey = ['storage', 'telemetry'];
    client.setQueryData(queryKey, 'old data');
    const queryFn = vi.fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('targeted refetch failed'))
      .mockResolvedValueOnce('current data');
    const observer = new QueryObserver(client, { queryKey, queryFn, staleTime: Infinity });
    const unsubscribe = observer.subscribe(() => {});
    try {
      mount(client);
      const source = FakeEventSource.instances[0]!;
      await tick(() => {
        source.emit('storage_telemetry', frame('storage_telemetry', 'storage_telemetry_invalidated', 1));
      });

      expect(queryFn).toHaveBeenCalledTimes(2);
      expect(client.getQueryData(queryKey)).toBe('current data');
      expect(reducerStats()).toMatchObject({
        supersededEpoch: 1,
        reseed: { phase: 'committed', epoch: 1 },
      });
    } finally {
      unsubscribe();
    }
  });
});
