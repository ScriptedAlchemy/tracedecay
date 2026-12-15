/**
 * The TRACE drill-in, against the wire-true neighbors fixture.
 *
 * What this suite protects: the readouts tell the truth about what is left
 * out, every drawn symbol is a focusable plate control AND a list row, hover
 * and focus inspect without re-centring, and every call link is drawn.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TraceView, type TraceFocus } from './TraceView.tsx';
import { resolveFixture } from '../../../stories/fixtures/data.ts';

const FOCUS: TraceFocus = {
  id: 'sym-0',
  kind: 'function',
  name: 'resolve_context',
  file_path: 'src/dashboard/graph_service.rs',
  start_line: 212,
  degree: 24,
};

/** Requests issued, so the depth claim can be checked against them. */
let requested: string[] = [];

function mockFetch(override?: (url: string) => Response | undefined) {
  requested = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requested.push(url);
      const forced = override?.(url);
      if (forced) return forced;
      const { pathname, search } = new URL(url, 'http://localhost');
      return new Response(JSON.stringify(resolveFixture(pathname, search)), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
}

function renderTrace(onClose = vi.fn(), onFocusChange?: (node: TraceFocus) => void) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  const utils = render(
    <QueryClientProvider client={client}>
      <TraceView focus={FOCUS} onClose={onClose} {...(onFocusChange ? { onFocusChange } : {})} />
    </QueryClientProvider>,
  );
  return { ...utils, onClose };
}

beforeEach(() => {
  // jsdom lays nothing out; give the plate's host a real column width.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    width: 926,
    height: 600,
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: 926,
    bottom: 600,
    toJSON: () => ({}),
  });
  // jsdom has neither; the surface must not depend on either existing.
  vi.stubGlobal('ResizeObserver', undefined);
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('TraceView', () => {
  it('fetches one hop for the focus and then expands its neighbours for hop 2', async () => {
    mockFetch();
    renderTrace();
    await screen.findByText(/symbols on the field/i);
    const neighborCalls = requested.filter((url) => url.includes('/neighbors'));
    expect(neighborCalls[0]).toContain('/node/sym-0/neighbors');
    // The endpoint's own hard cap is asked for explicitly rather than left to
    // the server default, so the coverage figures are computed against a
    // stated limit.
    expect(neighborCalls[0]).toContain('limit=200');
    await waitFor(() => {
      expect(requested.filter((url) => url.includes('/neighbors')).length).toBeGreaterThan(1);
    });
  });

  it('says the wire carried no contains edges rather than inventing membranes', async () => {
    mockFetch((url) => {
      if (!url.includes('/neighbors')) return undefined;
      const { pathname, search } = new URL(url, 'http://localhost');
      const fixture = resolveFixture(pathname, search) as Record<string, unknown>;
      const payload = fixture.payload as {
        edges?: Array<{ kind?: string }>;
        edges_by_kind?: Array<{ kind?: string }>;
      };
      return new Response(
        JSON.stringify({
          ...fixture,
          payload: {
            ...payload,
            edges: (payload.edges ?? []).filter((edge) => edge.kind !== 'contains'),
            edges_by_kind: (payload.edges_by_kind ?? []).filter((e) => e.kind !== 'contains'),
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    const { container } = renderTrace();
    await screen.findByText(/symbols on the field/i);
    await waitFor(() => {
      // The strip prints the absence as a reading in its own right, the word
      // `absent`, not a blank and not a zero, and refuses the inference that
      // would make it comfortable.
      const readout = container.querySelector('[data-testid="trace-readout"]')!.textContent ?? '';
      expect(readout).toMatch(/Types enteredabsent/);
      expect(readout).toContain('the payload carried no contains edges');
      expect(readout).toContain('not a claim about whether these symbols have types');
      const plate = container.querySelector('[data-trace-field="plate"] svg')!.textContent ?? '';
      expect(plate).toContain('ENCLOSUREabsent');
    });
  });

  it('draws every drawn symbol as a plate control and as a list row', async () => {
    mockFetch();
    const { container } = renderTrace();
    await screen.findByText(/symbols on the field/i);
    await waitFor(() => expect(container.querySelector('[data-trace-field="plate"] [data-ring="-2"]')).not.toBeNull());
    const field = container.querySelector('[data-trace-field="plate"] svg')!;
    expect(field.getAttribute('aria-label')).toMatch(
      /^Call neighbourhood of resolve_context as an anatomy plate, callers left and callees right on one call-site scale\./,
    );
    expect(field.getAttribute('aria-label')).not.toMatch(/tributar|delta/);
    const targets = field.querySelectorAll('[data-node]');
    const list = container.querySelector('ol')!;
    const items = within(list).getAllByRole('listitem');
    const drawnCount = Number(
      /(\d+) drawn/.exec(screen.getByText(/drawn · ordered by hop/).textContent ?? '')?.[1],
    );
    expect(items.length).toBe(drawnCount);
    expect(targets.length).toBe(drawnCount);
    expect(field.textContent).toContain('7 symbols · 45 sites');
    expect(field.textContent).toContain('ONE SCALE · CALL SITES PER CHANNEL');
    expect(field.textContent).toContain('52 of 90 links run between neighbours: connector only, no bar');
    // Every call link is a connector, and nothing on the surface animates.
    expect(field.querySelectorAll('[data-connectors] > path')).toHaveLength(90);
    expect(container.querySelector('canvas')).toBeNull();
    expect(screen.queryByRole('radiogroup')).toBeNull();
  });

  it('inspects on hover and focus, lifts the lit route, and re-centres only on Enter', async () => {
    mockFetch();
    const onFocusChange = vi.fn();
    const { container } = renderTrace(vi.fn(), onFocusChange);
    await waitFor(() => expect(container.querySelector('[data-trace-field="plate"] [data-ring="-2"]')).not.toBeNull());
    const node = container.querySelector<SVGGElement>('[data-trace-field="plate"] [data-ring="-2"]')!;
    const name = node.getAttribute('aria-label')!.split(' · ')[0]!;
    const readout = container.querySelector('[data-trace-inspect]')!;
    expect(readout.textContent).toMatch(/^Hover or focus a symbol/);
    expect(container.querySelectorAll('[data-lit]')).toHaveLength(0);
    const user = userEvent.setup();
    await user.hover(node);
    expect(readout.textContent).toMatch(new RegExp(`^${name} · `));
    // Its own links plus the hop-1 route inward are lifted in cyan.
    expect(container.querySelectorAll('[data-lit]').length).toBeGreaterThanOrEqual(2);
    expect(onFocusChange).not.toHaveBeenCalled();
    await user.unhover(node);
    // Focus inspects the same way; the 2px ring itself keys off
    // `:focus-visible`, which jsdom does not model, so it is checked in Chrome.
    act(() => node.focus());
    expect(readout.textContent).toMatch(new RegExp(`^${name} · `));
    await user.keyboard('{Enter}');
    expect(onFocusChange).toHaveBeenCalledWith(expect.objectContaining({ id: node.getAttribute('data-node'), name }));
  });

  it('returns to the spine on Escape and on the back control', async () => {
    mockFetch();
    const user = userEvent.setup();
    const { onClose } = renderTrace();
    await screen.findByText(/symbols on the field/i);

    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: /back to spine/i }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('shows a truthful state instead of an empty field when the read fails', async () => {
    mockFetch((url) =>
      url.includes('/neighbors')
        ? new Response('nope', { status: 500, statusText: 'boom' })
        : undefined,
    );
    const { container } = renderTrace();
    await waitFor(() => {
      expect(container.querySelector('[data-state="error"]')).toBeTruthy();
    });
    expect(screen.getByText(/nothing is being invented in its place/i)).toBeTruthy();
    expect(container.querySelector('[data-trace-field]')).toBeNull();
  });

  it('does not treat an empty neighbor envelope as a measured zero', async () => {
    mockFetch((url) => {
      if (!url.includes('/neighbors')) return undefined;
      const { pathname, search } = new URL(url, 'http://localhost');
      const fixture = resolveFixture(pathname, search) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          ...fixture,
          payload: {
            ...(fixture.payload as Record<string, unknown>),
            callers: [],
            callees: [],
            edges: [],
            edges_by_kind: [],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    const { container } = renderTrace();
    await waitFor(() => {
      expect(container.querySelector('[data-state="partial"]')).toBeTruthy();
    });
    expect(screen.getByText(/call-edge result is unverified/i)).toBeTruthy();
    expect(screen.queryByText(/measured zero/i)).toBeNull();
  });

  it('refetches the root and hop-two results and replaces stale expansion evidence', async () => {
    const rootUrl = `/api/plugins/graph/node/${FOCUS.id}/neighbors?limit=200`;
    const firstExpansionPath = '/api/plugins/graph/node/sym-24/neighbors';
    let expansionGeneration = 0;
    let expansionReads = 0;
    mockFetch((url) => {
      const parsed = new URL(url, 'http://localhost');
      if (parsed.pathname === rootUrl) {
        return new Response(
          JSON.stringify(resolveFixture(parsed.pathname, parsed.search)),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (parsed.pathname === firstExpansionPath) {
        expansionGeneration += 1;
        expansionReads += 1;
        const fixture = resolveFixture(parsed.pathname, parsed.search) as Record<string, unknown>;
        const payload = fixture.payload as Record<string, unknown>;
        const addedCaller = expansionGeneration === 1 ? 'stale-hop-two' : 'fresh-hop-two';
        const addedCallee =
          expansionGeneration === 1 ? 'fresh-hop-two' : 'fresh-hop-two-refetched';
        const callerTemplate = (payload.callers as unknown[])[0] as Record<string, unknown>;
        const calleeTemplate = (payload.callees as unknown[])[0] as Record<string, unknown>;
        const addedCallerRow = {
          ...callerTemplate,
          id: addedCaller,
          name: addedCaller,
          qualified_name: addedCaller,
          file_path: expansionGeneration === 1 ? 'src/stale.rs' : 'src/fresh-caller.rs',
          start_line: 1,
          degree: 24,
        };
        const addedCalleeRow = {
          ...calleeTemplate,
          id: addedCallee,
          name: addedCallee,
          qualified_name: addedCallee,
          file_path: 'src/fresh.rs',
          start_line: 2,
          degree: 24,
        };
        return new Response(
          JSON.stringify({
            ...fixture,
            payload: {
              ...payload,
              callers: [
                ...(payload.callers as unknown[]),
                ...Array.from({ length: 24 }, () => addedCallerRow),
              ],
              callees: [
                ...(payload.callees as unknown[]),
                ...Array.from({ length: 24 }, () => addedCalleeRow),
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return undefined;
    });
    const { container } = renderTrace();
    await screen.findByText(/symbols on the field/i);
    await waitFor(() => expect(expansionReads).toBeGreaterThan(0));
    await waitFor(() => {
      const nodes = [...container.querySelectorAll('[data-node]')].map((node) => node.getAttribute('data-node'));
      if (!nodes.includes('stale-hop-two')) {
        // Added rows beyond the drawing budgets may be list-only; make the
        // expected evidence use an existing drawn seed channel instead.
        throw new Error(`stale node absent; nodes=${nodes.join(',')}`);
      }
    });

    await userEvent.setup().click(screen.getByRole('button', { name: /refetch/i }));

    await waitFor(() =>
      expect(container.querySelector(`[data-node="fresh-hop-two"]`)).not.toBeNull(),
    );
    expect(container.querySelector(`[data-node="stale-hop-two"]`)).toBeNull();
    expect(container.querySelector('[data-node="fresh-hop-two-refetched"]')).not.toBeNull();
  });

  it('removes second-hop links when the root moves to a newer generation', async () => {
    let refreshed = false;
    mockFetch((url) => {
      if (!refreshed || !url.includes('/node/sym-0/neighbors')) return undefined;
      const { pathname, search } = new URL(url, 'http://localhost');
      return Response.json({
        ...(resolveFixture(pathname, search) as object),
        version: { entity_version: null, graph_version: 'new-generation' },
      });
    });
    const { container } = renderTrace();
    const secondHop = () => container.querySelector('[data-ring="-2"], [data-ring="2"]');
    await waitFor(() => expect(secondHop()).not.toBeNull());
    refreshed = true;
    await userEvent.setup().click(screen.getByRole('button', { name: /refetch/i }));
    await waitFor(() => expect(secondHop()).toBeNull());
    expect(container.querySelector('[data-trace-field="plate"]')).not.toBeNull();
  });

  it('removes an expansion that becomes a typed refusal on refetch', async () => {
    const path = '/api/plugins/graph/node/sym-24/neighbors';
    let generation = 0;
    mockFetch((url) => {
      const parsed = new URL(url, 'http://localhost');
      if (parsed.pathname === path) {
        generation += 1;
        if (generation === 1) {
          const fixture = resolveFixture(path, parsed.search) as Record<string, unknown>;
          const payload = fixture.payload as Record<string, unknown>;
          const uniqueId = 'refusal-only-hop-two';
          const row = {
            ...((payload.callers as unknown[])[0] as Record<string, unknown>),
            id: uniqueId,
            name: uniqueId,
            qualified_name: uniqueId,
            file_path: 'src/refusal-only.rs',
            degree: 999,
          };
          return new Response(
            JSON.stringify({
              ...fixture,
              payload: { ...payload, callers: Array.from({ length: 24 }, () => row), callees: [] },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            ...(resolveFixture(path, parsed.search) as Record<string, unknown>),
            domain_state: 'denied',
            payload: null,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return undefined;
    });
    const { container } = renderTrace();
    await screen.findByText(/symbols on the field/i);
    await waitFor(() =>
      expect(container.querySelector('[data-node="refusal-only-hop-two"]')).not.toBeNull(),
    );

    await userEvent.setup().click(screen.getByRole('button', { name: /refetch/i }));

    await waitFor(() => expect(generation).toBeGreaterThan(1));
    await waitFor(() =>
      expect(container.querySelector('[data-node="refusal-only-hop-two"]')).toBeNull(),
    );
    expect(container.querySelector('[data-trace-field="plate"]')).not.toBeNull();
  });
});
