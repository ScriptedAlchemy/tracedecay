/**
 * Graph reads follow sealed code-index generations, not activity pulses.
 *
 * A `code_index_activity` pulse means paths were queued, so it refreshes the
 * freshness read. Only when that read reports a newly sealed generation are the
 * graph reads stale. This mounts the real provider over the real wire shape and
 * counts graph fetches across a burst of pulses with and without a new seal.
 */
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EventsProvider } from './useEvents.tsx';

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

const SCOPE = 'project:project.alpha';

/** A code-index pulse as the activity lane flushes it: sparse revisions. */
function pulse(revision: number) {
  return {
    stream: 'dashboard_activity',
    run_id: 'registered-observability-v1',
    event_revision: revision,
    entity_revision: revision,
    scope: { project_id: 'project.alpha', storage_mode: 'profile_sharded', store_root: '/s' },
    observation_time_micros: 1_700_000_000_000_000 + revision,
    source_watermark: { source: 'dashboard_activity_lane', watermark: String(revision) },
    coverage: { completeness: 'complete', denominator: 1 },
    kind: { family: 'code_index_activity', count: 1, files: 1, detail: null },
  };
}

let generation = 'gen-1';
let freshnessFetches = 0;
let graphFetches = 0;
let shownGeneration: string | undefined;
/** Holds the first graph answer back, as a slow daemon would. */
let graphGate: Promise<void> | null = null;

function Reads() {
  useQuery({
    queryKey: ['code-index', 'freshness', SCOPE],
    queryFn: () => {
      freshnessFetches += 1;
      return {
        outcome: 'envelope',
        envelope: {
          scope: { project_id: 'project.alpha', storage_mode: 'profile_sharded', store_root: '/s' },
          payload: {
            note: '',
            worktrees: [{ worktree_root: '/repo/alpha', latest_generation_id: generation }],
          },
        },
      };
    },
  });
  const graph = useQuery({
    queryKey: ['graph', 'overview', SCOPE],
    queryFn: async () => {
      graphFetches += 1;
      const answer = { generation };
      if (graphFetches === 1) await graphGate;
      return answer;
    },
    staleTime: 60_000,
  });
  shownGeneration = graph.data?.generation;
  return null;
}

async function emitPulses(source: FakeEventSource, from: number) {
  const settledFreshness = freshnessFetches;
  act(() => {
    // Revisions skip, as coalesced flushes do; none of this is loss.
    for (let i = 0; i < 5; i += 1) source.emit('code_index_activity', pulse(from + i * 3));
  });
  await waitFor(() => expect(freshnessFetches).toBeGreaterThan(settledFreshness));
}

beforeEach(() => {
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
  FakeEventSource.instances = [];
  generation = 'gen-1';
  freshnessFetches = 0;
  graphFetches = 0;
  shownGeneration = undefined;
  graphGate = null;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  FakeEventSource.instances = [];
});

describe('graph reads follow sealed code-index generations', () => {
  it('refetches graph reads once per new seal and never for pulses alone', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <EventsProvider url="/api/events">
          <Reads />
        </EventsProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
    const source = FakeEventSource.instances[0]!;
    await waitFor(() => expect(graphFetches).toBe(1));

    // Queued paths, same sealed generation: freshness refreshes, graph does not.
    await emitPulses(source, 10);
    await emitPulses(source, 30);
    expect(graphFetches).toBe(1);

    // A new generation seals: the next freshness read reports it, once.
    generation = 'gen-2';
    await emitPulses(source, 50);
    await waitFor(() => expect(graphFetches).toBe(2));

    await emitPulses(source, 70);
    expect(graphFetches).toBe(2);

    // Pulses on the sparse lane never escalated to a whole-cache refresh.
    const registry = client.getQueryCache().findAll({ queryKey: ['projects'] });
    expect(registry.every((query) => query.state.dataUpdateCount + query.state.errorUpdateCount <= 1)).toBe(true);
  });

  it('replaces a first graph read that was still in flight when the generation sealed', async () => {
    let land!: () => void;
    graphGate = new Promise((resolve) => { land = resolve; });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <EventsProvider url="/api/events">
          <Reads />
        </EventsProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
    await waitFor(() => expect(graphFetches).toBe(1));

    generation = 'gen-2';
    await emitPulses(FakeEventSource.instances[0]!, 10);
    await act(async () => {
      land();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await waitFor(() => expect(shownGeneration).toBe('gen-2'));
    expect(graphFetches).toBe(2);
  });
});
