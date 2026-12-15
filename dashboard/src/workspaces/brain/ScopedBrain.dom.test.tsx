import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ScopedBrain } from './ScopedBrain.tsx';
import { useScope } from '../../data/scope/store.ts';
import { resolveFixture } from '../../../stories/fixtures/data.ts';
import { fixtureEnvelope } from '../../test/fixtureEnvelope.ts';

// The field is a canvas renderer; this suite is about which reads compose the
// surface and what it says when one of them is legitimately unavailable.
vi.mock('./BrainField.tsx', () => ({
  ScopedField: ({ nodes, caption }: { nodes: unknown[]; caption: unknown }) => (
    <div data-testid="scoped-field" data-node-count={nodes.length}>
      {caption as never}
    </div>
  ),
}));

/**
 * Wire-true bodies come from the shared fixture module, which is gated against
 * the generated contracts by `stories/fixtures/data.test.ts`. Taking them from
 * there rather than restating them means these five reads cannot drift into
 * shapes the daemon does not send, and each test overrides only the figures its
 * assertions name.
 */
const wire = (path: string) => resolveFixture(path) as Record<string, unknown>;

function wirePayload(path: string): Record<string, unknown> {
  const fixture = wire(path);
  return (fixture['payload'] ?? fixture) as Record<string, unknown>;
}

function withEnvelopePayload(
  payload: Record<string, unknown>,
  domainState = 'ready',
): Record<string, unknown> {
  return fixtureEnvelope(payload, domainState);
}

/**
 * The scoped readout renders `<dt>label</dt><dd>figure</dd>` per statistic.
 * Read the figure through its term: counting em dashes anywhere on the page
 * says only that something was withheld, not that the *right* figure was, so
 * it passes just as happily when a failed read is printed as a measured zero
 * and three unrelated readouts supply the dashes.
 */
function readout(label: string): string | null {
  return screen.getByText(label, { selector: 'dt' }).nextElementSibling?.textContent ?? null;
}

/** The registry backbone (src/dashboard/projects.rs `context`) resolves for
 * every registered project whether or not its graph is mounted. */
const CONTEXT = withEnvelopePayload(wirePayload('/api/projects/proj_x'));

/** Wire-true unseeded slice, cut down to two nodes and the edge between them.
 * `graph_service.rs::subgraph_payload` writes `seed_id`, `mode`, `nodes`,
 * `edges` and `capped` on every one of its three return paths, and each node is
 * a full `GraphNodeV1`, a body carrying only `id`/`kind`/`name`/`degree` is
 * one the daemon cannot produce, which is what this fixture used to be back
 * when Brain read the scoped gateway through its own all-optional copy of the
 * subgraph shape. */
const SUBGRAPH = (() => {
  const shared = wirePayload('/api/plugins/graph/subgraph');
  const nodes = (shared['nodes'] as Record<string, unknown>[]).slice(0, 2);
  const [alpha, beta] = nodes;
  return {
    ...shared,
    nodes,
    edges: [
      {
        source: alpha!['id'],
        target: beta!['id'],
        kind: 'calls',
        line: 41,
        source_name: null,
        target_name: null,
      },
    ],
  };
})();

const SUBGRAPH_ENVELOPE = withEnvelopePayload(SUBGRAPH);

/** An empty slice the daemon really can send: the read succeeded and found
 * nothing to draw. */
const SUBGRAPH_EMPTY = { ...SUBGRAPH, nodes: [], edges: [] };
const SUBGRAPH_EMPTY_ENVELOPE = withEnvelopePayload(SUBGRAPH_EMPTY);

const graphOverview = (
  totals: Record<string, number>,
  nodesByKind: ReadonlyArray<{ kind: string; count: number }> = [],
) =>
  withEnvelopePayload({
    ...wirePayload('/api/plugins/graph/overview'),
    totals,
    nodes_by_kind: nodesByKind,
  });

const MEMORY_PAYLOAD = wirePayload('/api/plugins/holographic/status');
const MEMORY_STATUS_ENVELOPE = withEnvelopePayload(MEMORY_PAYLOAD);
const ANALYTICS_PAYLOAD = wirePayload('/api/plugins/analytics/overview');
const ANALYTICS_ENVELOPE = withEnvelopePayload(ANALYTICS_PAYLOAD);

/** Routes each request to a canned body, mirroring the daemon: the scoped
 * gateway 404s with `not_found` when a project's graph is not mounted. */
function serve(routes: Record<string, { status: number; body: unknown }>) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const hit = Object.entries(routes).find(([path]) => url.includes(path));
    const { status, body } = hit?.[1] ?? { status: 404, body: { status: 'not_found' } };
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    } as Response;
  });
}

function renderScoped() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter><ScopedBrain projectId="proj_x" label="ai-train" /></MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('ScopedBrain', () => {
  beforeEach(() => {
    // The scoped reads must be rewritten through the project gateway from the
    // store's current scope.
    useScope.getState().selectProject('proj_x', 'ai-train');
  });

  afterEach(() => {
    useScope.getState().selectAllProjects();
    vi.unstubAllGlobals();
  });

  it('reads this project through the scoped gateway, not the active project', async () => {
    const fetchMock = serve({
      '/api/projects/proj_x/plugins/graph/subgraph': { status: 200, body: SUBGRAPH_ENVELOPE },
      '/api/projects/proj_x/plugins/graph/overview': {
        status: 200,
        body: graphOverview({ nodes: 12_873, edges: 41_206, files: 642 }),
      },
      '/api/projects/proj_x/plugins/holographic/status': { status: 200, body: MEMORY_STATUS_ENVELOPE },
      '/api/projects/proj_x/plugins/analytics/overview': { status: 200, body: ANALYTICS_ENVELOPE },
      '/api/projects/proj_x': { status: 200, body: CONTEXT },
    });
    vi.stubGlobal('fetch', fetchMock);
    renderScoped();

    await waitFor(() => expect(screen.getByTestId('scoped-field')).toBeTruthy());
    expect(screen.getByTestId('scoped-field').dataset['nodeCount']).toBe('2');

    // Every scoped read went through `/api/projects/{id}/…`; nothing asked the
    // daemon for the active project's state and labelled it as this one's.
    await waitFor(() => expect(fetchMock.mock.calls.map(([input]) => String(input)))
      .toContain('/api/projects/proj_x/plugins/graph/strata'));
    const scoped = fetchMock.mock.calls
      .map(([input]) => String(input))
      .filter((url) => url.includes('/plugins/'));
    expect(scoped.length).toBe(5);
    expect(scoped.every((url) => url.startsWith('/api/projects/proj_x/plugins/'))).toBe(
      true,
    );
    expect(fetchMock.mock.calls.map(([input]) => String(input))).toContain('/api/projects/proj_x');

    // Real readouts, from the project's scoped daemon APIs.
    expect(screen.getByText('12.9')).toBeTruthy();
    expect(screen.getByText('173')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'registered paths' })).toBeTruthy();
  });

  it('carries the pinned symbol and its project to Code, independent of later preview', async () => {
    vi.stubGlobal('fetch', serve({
      '/api/projects/proj_x/plugins/graph/subgraph': { status: 200, body: SUBGRAPH_ENVELOPE },
      '/api/projects/proj_x': { status: 200, body: CONTEXT },
    }));
    renderScoped();
    const symbols = await screen.findByRole('region', { name: 'Returned symbols' });
    const [first, second] = within(symbols).getAllByRole('button');
    fireEvent.click(first!);
    fireEvent.focus(second!);
    const link = screen.getByRole('link', { name: /Open symbol in Code/ });
    const url = new URL(link.getAttribute('href')!, 'https://localhost');
    expect(url.pathname).toBe('/code');
    expect(url.searchParams.get('scope')).toBe('proj_x');
    expect(url.searchParams.get('symbol')).toBe(SUBGRAPH.nodes[0]!['id']);
    fireEvent.click(screen.getByRole('button', { name: 'Clear symbol focus' }));
    expect(screen.getByRole('link', { name: /Open Code/ }).getAttribute('href')).not.toContain('symbol=');
  });

  it('uses the same editor line in the symbol list and the pin, including row zero', async () => {
    const node = { ...SUBGRAPH.nodes[0], file_path: 'mod.rs', start_line: 0 };
    vi.stubGlobal('fetch', serve({
      '/api/projects/proj_x/plugins/graph/subgraph': {
        status: 200, body: withEnvelopePayload({ ...SUBGRAPH, nodes: [node], edges: [] }),
      },
      '/api/projects/proj_x': { status: 200, body: CONTEXT },
    }));
    renderScoped();
    const symbols = await screen.findByRole('region', { name: 'Returned symbols' });
    fireEvent.click(within(symbols).getByRole('button'));
    expect(screen.getAllByText('mod.rs · L1')).toHaveLength(2);
  });

  it('withholds the field and Code pivot for a stale graph even with a ready payload', async () => {
    vi.stubGlobal('fetch', serve({
      '/api/projects/proj_x/plugins/graph/subgraph': {
        status: 200, body: {
          ...SUBGRAPH_ENVELOPE,
          freshness: { state: 'stale', observed_at_micros: null, watermark: null },
        },
      },
      '/api/projects/proj_x': { status: 200, body: CONTEXT },
    }));
    renderScoped();
    expect(await screen.findByText('The symbol slice is stale')).toBeTruthy();
    expect(screen.queryByTestId('scoped-field')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Returned symbols' })).toBeNull();
    expect(screen.getByRole('link', { name: /Open Code/ }).getAttribute('href')).not.toContain('symbol=');
  });

  it('shows every schema convergence state for the selected project', async () => {
    const schemaConvergences = [
      'pending',
      'running',
      'degraded',
      'completed',
    ].map((state, index) => ({
      store: 'profile-sessions',
      stage: 'registered_schema',
      state,
      started_at_micros: 42 + index,
      degraded_row: state === 'degraded' ? 'observation_id=obs-9' : null,
    }));
    vi.stubGlobal(
      'fetch',
      serve({
        '/api/projects/proj_x/doctor/findings': {
          status: 200,
          body: withEnvelopePayload({
            family_filter: null,
            entries: [],
            report_coverage: null,
            known_families: ['storage'],
            schema_convergences: schemaConvergences,
            storage_kind_statuses: [],
            note: 'schema convergence state',
          }, 'partial'),
        },
        '/api/projects/proj_x/plugins/graph/subgraph': {
          status: 200,
          body: SUBGRAPH_ENVELOPE,
        },
        '/api/projects/proj_x': { status: 200, body: CONTEXT },
      }),
    );

    renderScoped();

    expect(await screen.findByText('Schema convergence pending')).toBeTruthy();
    expect(screen.getByText('Schema convergence running')).toBeTruthy();
    expect(screen.getByText('Schema convergence degraded')).toBeTruthy();
    expect(screen.getByText('Schema convergence completed')).toBeTruthy();
  });

  it('does not infer an unmounted graph from a generic scoped read failure', async () => {
    vi.stubGlobal(
      'fetch',
      serve({
        '/api/projects/proj_x/plugins/graph/subgraph': {
          status: 500,
          body: { status: 'error' },
        },
        '/api/projects/proj_x': { status: 200, body: CONTEXT },
      }),
    );
    renderScoped();

    // The boundary chip plus the HUD's per-source accounting lines, several
    // sources say so, and each of them is telling the truth.
    await waitFor(() => expect(screen.getAllByText(/the read failed/i).length).toBeGreaterThan(0));
    expect(screen.queryByText(/graph field · not mounted/i)).toBeNull();
    expect(screen.queryByTestId('scoped-field')).toBeNull();
    // The independently successful registry backbone remains available.
    expect(screen.getByRole('heading', { name: 'registered paths' })).toBeTruthy();
  });

  /**
   * An empty default slice is a measurement, and saying otherwise withheld one.
   *
   * `graph_response` maps every read failure to 500 `read_failed`, so a 200
   * carrying no nodes is the daemon reporting that the unseeded slice found
   * nothing to draw. The surface used to answer that with "the generic response
   * cannot distinguish empty data from query failure", a claim about the
   * contract that the contract contradicts, and one that left a genuinely
   * empty project looking like a broken read forever.
   */
  it('reports an empty default slice as an empty graph, not as an unverifiable one', async () => {
    vi.stubGlobal(
      'fetch',
      serve({
        '/api/projects/proj_x/plugins/graph/subgraph': { status: 200, body: SUBGRAPH_EMPTY_ENVELOPE },
        '/api/projects/proj_x': { status: 200, body: CONTEXT },
      }),
    );
    renderScoped();

    // Named, so the statement is about this project rather than the surface.
    await waitFor(() =>
      expect(screen.getByText(/no symbols are indexed for ai-train/i)).toBeTruthy(),
    );
    expect(screen.queryByText(/unverified/i)).toBeNull();
    // The subgraph read SUCCEEDED, so no failure chip may replace the graph.
    // The unmocked secondary sources (overview, memory, analytics) truthfully
    // account for their own failed reads in the HUD list and nowhere else.
    for (const failure of screen.queryAllByText(/the read failed/i)) {
      expect(failure.tagName).toBe('LI');
    }
    expect(screen.queryByTestId('scoped-field')).toBeNull();
  });

  /**
   * The other empty slice the same route can send, which is not the same fact.
   * A seeded request whose query matched nothing returns `seed_id: null` with
   * `mode: "seeded"`, that says the search found no symbol, and says nothing
   * about whether the project is indexed. Reading `mode` is what keeps the two
   * apart; asserting the empty-graph sentence for both would be a fabrication.
   */
  it('does not call a seeded miss an empty graph', async () => {
    vi.stubGlobal(
      'fetch',
      serve({
        '/api/projects/proj_x/plugins/graph/subgraph': {
          status: 200,
          body: withEnvelopePayload({
            ...SUBGRAPH_EMPTY,
            mode: 'seeded',
            seed_id: null,
          }),
        },
        '/api/projects/proj_x': { status: 200, body: CONTEXT },
      }),
    );
    renderScoped();

    await waitFor(() => expect(screen.getByText(/no symbol matched/i)).toBeTruthy());
    expect(screen.queryByText(/no symbols are indexed/i)).toBeNull();
  });

  /**
   * The mirror of the case above, at the readout. Zero totals on a 200 are
   * counts that were really taken (`get_stats` runs `SELECT COUNT(*)`, and a
   * failure 500s), so withholding them printed a dash for a project that had
   * been measured as empty. The old rule was worse than that: it
   * blanked all three figures whenever ANY one was zero, so an indexed graph
   * with no edges lost its node and file counts too.
   */
  it('prints measured zero totals rather than withholding all three', async () => {
    vi.stubGlobal(
      'fetch',
      serve({
        '/api/projects/proj_x/plugins/graph/overview': {
          status: 200,
          body: graphOverview({ nodes: 0, edges: 0, files: 0 }),
        },
        '/api/projects/proj_x/plugins/graph/subgraph': { status: 200, body: SUBGRAPH_ENVELOPE },
        '/api/projects/proj_x': { status: 200, body: CONTEXT },
      }),
    );
    renderScoped();

    await waitFor(() => expect(screen.getByTestId('scoped-field')).toBeTruthy());
    expect(screen.queryByText(/graph totals are unverified/i)).toBeNull();
    expect(readout('nodes')).toBe('0');
    expect(readout('edges')).toBe('0');
    expect(readout('files')).toBe('0');
  });

  it('lists the scoped symbol kinds and accounts for symbols without a kind', async () => {
    vi.stubGlobal(
      'fetch',
      serve({
        '/api/projects/proj_x/plugins/graph/subgraph': { status: 200, body: SUBGRAPH_ENVELOPE },
        '/api/projects/proj_x/plugins/graph/overview': {
          status: 200,
          body: graphOverview({ nodes: 12_873, edges: 41_206, files: 642 }, [
            { kind: 'struct', count: 3_000 },
            { kind: 'function', count: 9_000 },
          ]),
        },
        '/api/projects/proj_x': { status: 200, body: CONTEXT },
      }),
    );
    renderScoped();

    const section = await screen.findByRole('region', { name: 'Symbols by kind' });
    const rows = within(section).getAllByRole('listitem').map((row) => row.textContent);
    expect(rows).toEqual(['function9,000', 'struct3,000']);
    expect(
      within(section).getByText('873 of 12,873 symbols carry no kind metadata and are not counted by kind'),
    ).toBeTruthy();
  });

  it('withholds graph totals when the overview read fails', async () => {
    vi.stubGlobal(
      'fetch',
      serve({
        '/api/projects/proj_x/plugins/graph/subgraph': { status: 200, body: SUBGRAPH_ENVELOPE },
        '/api/projects/proj_x/plugins/graph/overview': {
          status: 500,
          body: { status: 'read_failed', error: 'graph count query failed' },
        },
        '/api/projects/proj_x': { status: 200, body: CONTEXT },
      }),
    );
    renderScoped();

    await waitFor(() => expect(screen.getByTestId('scoped-field')).toBeTruthy());
    await waitFor(() => expect(readout('nodes')).toBe('—'));
    expect(readout('edges')).toBe('—');
    expect(readout('files')).toBe('—');
    expect(screen.queryByRole('region', { name: 'Symbols by kind' })).toBeNull();
    expect(screen.getByText(/Graph totals and symbol kinds: the read failed/)).toBeTruthy();
  });

  /**
   * The generated `available` and `exists` flags, honoured per source.
   *
   * Both payloads carry their counts as required non-nullable integers, so an
   * absent store answers with zeros, `available: false` and `exists: false`
   * are the only fields that say those zeros are not measurements. Reading the
   * numbers without the flags turned "no session or event source is available"
   * and
   * "this project has no memory store" into "nothing has happened here", which
   * is the one reading the reader cannot tell apart from real quiet.
   */
  it('withholds counts a source flagged unavailable, and says why', async () => {
    vi.stubGlobal(
      'fetch',
      serve({
        '/api/projects/proj_x/plugins/graph/subgraph': { status: 200, body: SUBGRAPH_ENVELOPE },
        '/api/projects/proj_x/plugins/graph/overview': {
          status: 200,
          body: graphOverview({ nodes: 1204, edges: 3300, files: 88 }),
        },
        '/api/projects/proj_x/plugins/holographic/status': {
          status: 200,
          body: withEnvelopePayload({
            ...MEMORY_PAYLOAD,
            exists: false,
            error: 'no memory store at /store/proj_x/memory.db',
            memory: { ...(MEMORY_PAYLOAD['memory'] as object), fact_count: 0, entity_count: 0 },
          }),
        },
        '/api/projects/proj_x/plugins/analytics/overview': {
          status: 200,
          body: withEnvelopePayload({
            ...ANALYTICS_PAYLOAD,
            available: false,
            usage: { ...(ANALYTICS_PAYLOAD['usage'] as object), available: false, event_count: 0 },
          }),
        },
        '/api/projects/proj_x': { status: 200, body: CONTEXT },
      }),
    );
    renderScoped();

    await waitFor(() => expect(screen.getByTestId('scoped-field')).toBeTruthy());
    // The graph read is fine and stays measured: unavailability is per source.
    expect(readout('nodes')).toBe('1,204');
    expect(readout('files')).toBe('88');
    // The flagged sources withhold rather than reporting their zeros.
    expect(readout('facts')).toBe('—');
    expect(readout('entities')).toBe('—');
    expect(readout('events')).toBe('—');
    // And each dash is accounted for, in the source's own words where it sent
    // any, a withheld figure the reader cannot explain reads as a bug.
    expect(screen.getByText(/no memory store at \/store\/proj_x\/memory\.db/)).toBeTruthy();
    expect(screen.getByText(/no session or event source is available/i)).toBeTruthy();
  });

  it('keeps a measured zero from an available source', async () => {
    // The counterpart, and the reason the flag is read instead of the number:
    // a store that IS available and counted zero has measured something, and
    // must not be blanked alongside one that measured nothing.
    vi.stubGlobal(
      'fetch',
      serve({
        '/api/projects/proj_x/plugins/graph/subgraph': { status: 200, body: SUBGRAPH_ENVELOPE },
        '/api/projects/proj_x/plugins/holographic/status': {
          status: 200,
          body: withEnvelopePayload({
            ...MEMORY_PAYLOAD,
            exists: true,
            error: '',
            memory: { ...(MEMORY_PAYLOAD['memory'] as object), fact_count: 0, entity_count: 12 },
          }),
        },
        '/api/projects/proj_x': { status: 200, body: CONTEXT },
      }),
    );
    renderScoped();

    await waitFor(() => expect(screen.getByTestId('scoped-field')).toBeTruthy());
    expect(readout('facts')).toBe('0');
    expect(readout('entities')).toBe('12');
    expect(screen.queryByText(/no memory store/i)).toBeNull();
  });

  /**
   * The registry backbone failing, told apart from a project that holds
   * nothing.
   *
   * `projects.rs::context` answers a typed envelope whose `status` is
   * `registry_unavailable` and whose `stores`/`aliases` are empty, so a
   * rail that read those arrays without checking `status` drew the exact
   * picture an empty project draws. The reason it sent is the difference
   * between "this project has no stores" and "nothing could be read".
   */
  it('does not draw an unreadable registry as a project holding nothing', async () => {
    vi.stubGlobal(
      'fetch',
      serve({
        '/api/projects/proj_x/plugins/graph/subgraph': { status: 200, body: SUBGRAPH_ENVELOPE },
        '/api/projects/proj_x': {
          status: 200,
          body: withEnvelopePayload(
            {
              status: 'registry_unavailable',
              error: 'unable to open /home/x/.tracedecay/global.db',
              is_active: null,
              project: null,
              aliases: [],
            },
            'partial',
          ),
        },
      }),
    );
    renderScoped();

    await waitFor(() => expect(screen.getByText('Source unavailable')).toBeTruthy());
    expect(screen.getByText(/unable to open \/home\/x\/\.tracedecay\/global\.db/)).toBeTruthy();
  });

  it('treats a typed 200 missing project as an absent deep link, not an unknown read', async () => {
    vi.stubGlobal(
      'fetch',
      serve({
        '/api/projects/proj_x/plugins/graph/subgraph': { status: 200, body: SUBGRAPH_ENVELOPE },
        '/api/projects/proj_x': {
          status: 200,
          body: withEnvelopePayload(
            {
              status: 'not_found',
              error: 'no project registered with id proj_x',
              is_active: null,
              project: null,
              aliases: [],
              stores: [],
            },
            'complete_zero_findings',
          ),
        },
      }),
    );
    renderScoped();

    expect(await screen.findByText('Complete · zero findings')).toBeTruthy();
    expect(screen.getByText(/no project registered with id proj_x/)).toBeTruthy();
    expect(screen.queryByText(/no response has been recorded/i)).toBeNull();
  });

  it('prints an em dash rather than a number it was never given', async () => {
    vi.stubGlobal(
      'fetch',
      serve({
        '/api/projects/proj_x/plugins/graph/subgraph': {
          status: 500,
          body: { status: 'error' },
        },
        '/api/projects/proj_x': { status: 200, body: CONTEXT },
      }),
    );
    renderScoped();

    await waitFor(() => expect(screen.getAllByText(/the read failed/i).length).toBeGreaterThan(0));
    for (const label of ['nodes', 'edges', 'files', 'facts', 'entities', 'events']) {
      expect(readout(label), `${label} was resolved from a failed read`).toBe('—');
    }
  });
});
