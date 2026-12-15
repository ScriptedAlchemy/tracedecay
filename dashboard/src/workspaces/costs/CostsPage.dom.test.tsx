import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { EChartsOption } from 'echarts';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FIXTURES, resolveFixture } from '../../../stories/fixtures/data.ts';
import type { SavingsModelsPayloadV1 } from '../../contracts/generated.ts';
import { fixtureEnvelope } from '../../test/fixtureEnvelope.ts';
import { CostsPage } from './CostsPage.tsx';

/** Every option the spend field handed its chart instance, in order. jsdom has
 * no canvas, so the registered ECharts build is replaced by a recorder; the
 * option itself is the claim under test, not the pixels. */
const appliedOptions: EChartsOption[] = [];

vi.mock('../../viz/chart/echarts.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../viz/chart/echarts.ts')>()),
  init: () => ({
    setOption: (option: EChartsOption) => {
      appliedOptions.push(option);
    },
    resize: () => {},
    dispose: () => {},
  }),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  appliedOptions.length = 0;
});

type LineSeries = { name?: string; lineStyle?: { opacity?: number; type?: string }; data?: unknown[] };

function lastSeries(): LineSeries[] {
  const option = appliedOptions.at(-1);
  const series = option?.series;
  return (Array.isArray(series) ? series : series ? [series] : []) as LineSeries[];
}

describe('CostsPage provider spend attribution', () => {
  it('inspects contributions without canvas and pivots inside the URL provider scope', async () => {
    const user = userEvent.setup();
    const { location } = renderCosts({ route: '/costs?range=7d' });
    const field = await screen.findByRole('region', { name: 'Compare measured usage and estimated spend' });
    const pick = within(field).getByRole('combobox', { name: 'Inspect contribution' });
    await user.selectOptions(pick, 'codex');
    expect(location.current?.search).toBe('?range=7d&provider=codex');
    const pivot = within(field).getByRole('combobox', { name: 'Compare by' });
    await user.selectOptions(pivot, 'model');
    const models = within(pick).getAllByRole('option');
    expect(models).toHaveLength(2);
    expect(models.every((option) => option.textContent?.startsWith('codex · '))).toBe(true);
    await user.selectOptions(pick, within(pick).getByRole('option', { name: /gpt-5.3-codex-high/ }));
    expect(field.textContent).toMatch(/Unpriced · .*tokens · 0 of .* events priced/);
    await user.selectOptions(within(field).getByRole('combobox', { name: 'Scale unit' }), 'tokens');
    expect(within(field).getByRole('listbox').getAttribute('aria-label')).toMatch(/Tokens by Model/);
    await user.selectOptions(pivot, 'day');
    expect(within(pick).getAllByRole('option')).toHaveLength(7);
    expect(within(pick).getAllByRole('option').every((option) =>
      /^codex · \d{4}-\d{2}-\d{2}$/.test(option.textContent ?? ''),
    )).toBe(true);
    expect(location.current?.search).toBe('?range=7d&provider=codex');
    const summary = screen.getByText(/Inspect daily series/);
    await user.click(summary);
    expect(summary.closest('details')?.open).toBe(true);
    await user.click(summary);
    expect(summary.closest('details')?.open).toBe(false);
    expect(document.activeElement).toBe(summary);
  });

  it('discloses daily truncation even when the selected provider falls entirely outside the buckets', async () => {
    const body = structuredClone(resolveFixture('/api/plugins/savings/models', '?range=all')) as SavingsModelsPayloadV1;
    const usage = body.provider_usage;
    const provider = usage.by_provider.find(row => row.provider === 'codex')!;
    usage.by_provider_day = usage.by_provider_day.filter(row => row.provider !== provider.provider);
    renderCosts({ route: '/costs?provider=codex', modelsResponse: { status: 200, body } });
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'Compare by' }), 'day');
    const field = screen.getByRole('region', { name: 'Compare measured usage and estimated spend' });
    const dated = provider.usage_events - provider.undated_events;
    expect(dated).toBeGreaterThan(0);
    expect(field.textContent).toContain(`Partial daily series · 0 of ${dated.toLocaleString()} dated events shown`);
    expect(screen.getByText(/UTC day buckets, aggregated/).textContent).toContain('Partial daily series');
    expect(screen.queryByText(/No dated usage/)).toBeNull();
  });

  it('does not substitute the first day when a refresh drops the inspected day', async () => {
    const user = userEvent.setup();
    const body = structuredClone(resolveFixture('/api/plugins/savings/models', '?range=7d')) as SavingsModelsPayloadV1;
    const { client } = renderCosts({
      route: '/costs?provider=codex&range=7d', modelsResponse: { status: 200, body },
    });
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Compare by' }), 'day');
    const pick = screen.getByRole('combobox', { name: 'Inspect contribution' }) as HTMLSelectElement;
    await user.selectOptions(pick, pick.options[1]!);
    const removed = pick.value;
    body.provider_usage.by_provider_day = body.provider_usage.by_provider_day.filter(
      row => JSON.stringify([row.provider, row.day]) !== removed,
    );
    await act(async () => { await client.invalidateQueries({ queryKey: ['savings', 'models'] }); });
    expect(await screen.findByText('Selection outside the current reading')).toBeTruthy();
    expect(pick.value).toBe('');
    await user.click(screen.getByRole('button', { name: 'Next contribution' }));
    expect(pick.value).not.toBe('');
    expect(pick.value).not.toBe(removed);
  });

  it('distinguishes an observed empty range from a zero bill', async () => {
    const body = structuredClone(resolveFixture('/api/plugins/savings/models', '?range=all')) as Record<string, unknown>;
    body.provider_usage = {
      available: true, pricing_revision: null, undated_events: 0,
      by_model: [], by_day: [], by_provider: [], by_provider_day: [],
    };
    renderCosts({ modelsResponse: { status: 200, body } });
    expect(await screen.findByText(/No usage observed in this range/)).toBeTruthy();
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(screen.queryByText('$0.00')).toBeNull();
  });

  it('draws one priced-spend line per provider, distinguished by style as well as hue', async () => {
    renderCosts({ route: '/costs?range=7d' });
    await screen.findByRole('region', { name: 'Provider spend detail table' });
    await waitFor(() => expect(lastSeries().length).toBe(4));
    const series = lastSeries();
    expect(series.map((entry) => entry.name)).toEqual(['claude', 'codex', 'gemini', 'cursor']);
    expect(series.map((entry) => entry.lineStyle?.type)).toEqual(['solid', 'dashed', 'dotted', 'solid']);
    // Cursor is unpriced on every day: its line is all gaps, never a zero.
    expect(series[3]?.data?.every((value) => value === null)).toBe(true);
    expect(series[0]?.data?.some((value) => typeof value === 'number' && value > 0)).toBe(true);
    // Seven UTC day buckets for a seven-day window.
    const option = appliedOptions.at(-1) as { xAxis?: { data?: string[] } } | undefined;
    expect(option?.xAxis?.data?.length).toBe(7);
    expect(option?.xAxis?.data?.[0]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('dims the other series while a provider is inspected and restores them after', async () => {
    const user = userEvent.setup();
    renderCosts({ route: '/costs?range=7d' });
    const legend = await screen.findByRole('group', { name: 'Provider legend and scope' });
    await waitFor(() => expect(lastSeries().length).toBe(4));

    await user.hover(within(legend).getByRole('button', { name: /^gemini,/ }));
    await waitFor(() => {
      const series = lastSeries();
      expect(series.find((entry) => entry.name === 'gemini')?.lineStyle?.opacity).toBe(1);
      expect(series.find((entry) => entry.name === 'claude')?.lineStyle?.opacity).toBe(0.25);
    });

    await user.unhover(within(legend).getByRole('button', { name: /^gemini,/ }));
    fireEvent.mouseLeave(legend);
    await waitFor(() => {
      expect(lastSeries().every((entry) => entry.lineStyle?.opacity === 1)).toBe(true);
    });
  });

  it('attributes priced spend by provider and discloses the coverage of every total', async () => {
    renderCosts();

    // The ledger renders the fixture's four providers with their pricing
    // classes kept apart: one priced, one partial, one unpriced, one priced.
    const table = await screen.findByRole('region', { name: 'Provider spend detail table' });
    const rows = within(table).getAllByRole('row').filter((row) => row.hasAttribute('data-provider'));
    expect(rows.map((row) => row.getAttribute('data-provider'))).toEqual([
      'claude',
      'codex',
      'gemini',
      'cursor',
    ]);
    expect(within(rows[1]!).getByText('partially priced')).toBeTruthy();
    expect(within(rows[3]!).getByText('unpriced')).toBeTruthy();
    // An unpriced provider prints no dollars, and no dollar cell says $0.00.
    expect(within(rows[3]!).getAllByText('—').length).toBeGreaterThan(0);
    expect(within(table).queryByText('$0.00')).toBeNull();

    // The total says what it includes.
    const coverage = screen.getByText(/The total includes .* observed usage events/);
    expect(coverage.textContent).toMatch(/pricing coverage/);
    expect(coverage.textContent).toMatch(/are unpriced and contribute no dollars/);

    // The authority panel files providers by class.
    const priced = document.querySelector('[data-pricing-class="priced"]');
    expect(priced?.textContent).toContain('claude');
    expect(priced?.textContent).toContain('gemini');
    const partial = document.querySelector('[data-pricing-class="partial"]');
    expect(partial?.textContent).toContain('codex');
    const unpriced = document.querySelector('[data-pricing-class="unpriced"]');
    expect(unpriced?.textContent).toContain('cursor');
  });

  it('inspects on hover without changing the query, and scopes on click', async () => {
    const user = userEvent.setup();
    const { location } = renderCosts();

    const legend = await screen.findByRole('group', { name: 'Provider legend and scope' });
    const codex = within(legend).getByRole('button', { name: /^codex,/ });

    await user.hover(codex);
    const inspector = document.querySelector('[data-costs-inspector]');
    expect(inspector?.getAttribute('data-costs-inspector')).toBe('inspected');
    expect(inspector?.getAttribute('data-provider')).toBe('codex');
    // Hover reveals exact model rows, priced and unpriced kept apart.
    const modelRows = document.querySelectorAll('[data-costs-model-rows] li');
    expect(modelRows.length).toBe(2);
    expect(document.querySelector('[data-model="gpt-5.3-codex-high"]')?.getAttribute('data-model-pricing')).toBe('unpriced');
    expect(document.querySelector('[data-model="gpt-5.3-codex-high"]')?.textContent).toMatch(
      /rate UNAVAILABLE · no applicable canonical rate/,
    );
    // Hover never touched the address.
    expect(location.current?.search).toBe('');
    expect(codex.getAttribute('aria-pressed')).toBe('false');

    await user.click(codex);
    expect(location.current?.search).toBe('?provider=codex');
    expect(codex.getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelector('[data-costs-selection]')?.getAttribute('data-costs-selection')).toBe('codex');
    // The ledger row carries the same selection: one selection, seen twice.
    const table = screen.getByRole('region', { name: 'Provider spend detail table' });
    expect(document.querySelector('tr[data-provider="codex"]')?.getAttribute('data-selected')).toBe('true');
    expect(document.querySelector('tr[data-provider="claude"]')?.getAttribute('data-selected')).toBeNull();

    // Clicking the scoped provider again clears the scope.
    await user.click(codex);
    expect(location.current?.search).toBe('');
  });

  it('traverses the legend with arrow keys, scopes with Enter, and clears with Escape', async () => {
    const user = userEvent.setup();
    const { location } = renderCosts();

    const legend = await screen.findByRole('group', { name: 'Provider legend and scope' });
    const buttons = within(legend).getAllByRole('button');
    // Roving tabindex: exactly one legend row is in the tab sequence.
    expect(buttons.filter((button) => button.tabIndex === 0)).toHaveLength(1);

    act(() => buttons[0]!.focus());
    await waitFor(() =>
      expect(document.querySelector('[data-costs-inspector]')?.getAttribute('data-provider')).toBe('claude'),
    );
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(buttons[1]);
    await user.keyboard('{End}');
    expect(document.activeElement).toBe(buttons[3]);
    await user.keyboard('{Home}');
    expect(document.activeElement).toBe(buttons[0]);

    await user.keyboard('{Enter}');
    expect(location.current?.search).toBe('?provider=claude');
    await user.keyboard('{Escape}');
    expect(location.current?.search).toBe('');
  });

  it('reads the range from the address and asks the daemon for exactly that window', async () => {
    const user = userEvent.setup();
    const { location } = renderCosts({ route: '/costs?range=7d' });

    const tablist = await screen.findByRole('tablist', { name: 'Spend range' });
    expect(within(tablist).getByRole('tab', { name: '7 days' }).getAttribute('aria-selected')).toBe('true');
    const fetchMock = vi.mocked(fetch);
    const modelsCalls = () =>
      fetchMock.mock.calls
        .map(([input]) => new URL(String(input), 'http://localhost'))
        .filter((url) => url.pathname === '/api/plugins/savings/models')
        .map((url) => url.searchParams.get('range'));
    await screen.findByRole('region', { name: 'Provider spend detail table' });
    expect(modelsCalls()).toEqual(['7d']);

    await user.click(within(tablist).getByRole('tab', { name: 'Today' }));
    expect(location.current?.search).toBe('?range=today');
    await screen.findAllByText(/usage observed since 00:00 UTC today/);
    await waitFor(() => expect(modelsCalls()).toEqual(['7d', 'today']));

    // The all-time window is the address's default and is not written.
    await user.click(within(tablist).getByRole('tab', { name: 'All time' }));
    expect(location.current?.search).toBe('');
  });

  it('keeps a scoped provider the range does not carry visible as such', async () => {
    renderCosts({ route: '/costs?provider=mistral' });
    await screen.findByRole('region', { name: 'Provider spend detail table' });
    const selection = screen.getByText(/Costs \/ mistral/);
    expect(selection.textContent).toContain('not in this range');
    // Nothing can be scoped to it, so the inspector idles rather than inventing a row.
    expect(document.querySelector('[data-costs-inspector]')?.getAttribute('data-costs-inspector')).toBe('idle');
    expect(document.querySelector('tr[data-selected="true"]')).toBeNull();
  });

  it('exposes the drawn series as an exact table with gaps and unpriced buckets named', async () => {
    const user = userEvent.setup();
    renderCosts({ route: '/costs?range=today' });
    await user.click(await screen.findByText('series as table'));
    const table = screen.getByRole('region', { name: 'Priced spend series as a table' });
    const headers = within(table).getAllByRole('columnheader').map((cell) => cell.textContent);
    expect(headers).toEqual(['UTC day', 'claude', 'codex', 'gemini', 'cursor']);
    const cells = within(table).getAllByRole('cell').map((cell) => cell.textContent ?? '');
    // Cursor is unpriced every day: its bucket says so instead of drawing zero.
    expect(cells.some((text) => /^unpriced · [\d,]+ ev$/.test(text))).toBe(true);
    // Codex is partially priced: the drawn figure names what it excludes.
    expect(cells.some((text) => /^\$[\d,.]+ · [\d,]+ unpriced$/.test(text))).toBe(true);
  });

  it('renders a failed attribution read as an error, not an empty ledger', async () => {
    // `savings_api::models` answers an encoding fault with HTTP 500; the
    // payload ladder reports the status and nothing else is invented.
    renderCosts({
      modelsResponse: { status: 500, body: { status: 'contract_invalid', error: 'encode failed' } },
    });

    expect((await screen.findAllByText(/HTTP 500/)).length).toBeGreaterThan(0);
    expect(screen.getAllByText('Error').length).toBeGreaterThan(0);
    expect(screen.queryByRole('region', { name: 'Provider spend detail table' })).toBeNull();
    expect(screen.queryByText('$0.00')).toBeNull();
    // The overview-fed panels still stand: pricing authority and savings windows.
    expect(await screen.findByText('bundled')).toBeTruthy();
    expect(screen.getByText(/saved · all time/i)).toBeTruthy();
  });

  it('renders a typed read_failed body as an error carrying the daemon sentence', async () => {
    // A 503 with the route's own `status`/`error` discriminant is the shape the
    // payload ladder admits as a typed refusal; the sentence reaches the reader.
    renderCosts({
      modelsResponse: {
        status: 503,
        body: {
          available: false,
          status: 'read_failed',
          error: 'session store locked by another writer',
          range: 'all',
          since: null,
          models: [],
          daily: [],
          provider_usage_coverage: null,
          provider_usage: {
            available: false,
            pricing_revision: null,
            undated_events: null,
            by_model: [],
            by_day: [],
            by_provider: [],
            by_provider_day: [],
          },
        },
      },
    });

    expect((await screen.findAllByText(/session store locked by another writer/)).length).toBeGreaterThan(0);
    expect(screen.getAllByText('Error').length).toBeGreaterThan(0);
    expect(screen.queryByRole('region', { name: 'Provider spend detail table' })).toBeNull();
  });

  it('renders a partial provider-usage aggregate as partial, never as attributed zeros', async () => {
    const payload = structuredClone(resolveFixture('/api/plugins/savings/models', '?range=all')) as Record<string, unknown>;
    payload['provider_usage_coverage'] = 'partial';
    payload['provider_usage'] = {
      available: false,
      pricing_revision: null,
      undated_events: null,
      by_model: [],
      by_day: [],
      by_provider: [],
      by_provider_day: [],
    };
    renderCosts({ modelsResponse: { status: 200, body: payload } });

    expect(
      (await screen.findAllByText(/the provider usage aggregate is partial; exact per-provider attribution needs a complete aggregate/))
        .length,
    ).toBeGreaterThan(0);
    expect(screen.getAllByText('Partial').length).toBeGreaterThan(0);
    expect(screen.queryByText('$0.00')).toBeNull();
  });

  it('renders an unmounted session store as typed unavailable', async () => {
    renderCosts({
      modelsResponse: {
        status: 200,
        body: {
          available: false,
          status: null,
          error: null,
          range: 'all',
          since: 0,
          models: [],
          daily: [],
          provider_usage_coverage: null,
          provider_usage: {
            available: false,
            pricing_revision: null,
            undated_events: null,
            by_model: [],
            by_day: [],
            by_provider: [],
            by_provider_day: [],
          },
        },
      },
    });
    expect((await screen.findAllByText(/the session store is not mounted for this scope/)).length).toBeGreaterThan(0);
    expect(screen.getAllByText('Source unavailable').length).toBeGreaterThan(0);
    expect(screen.queryByText('Error')).toBeNull();
  });

  it('keeps the attribution alive when the savings overview read fails, and vice versa', async () => {
    renderCosts({ overviewStatus: 503 });
    // Attribution still renders from its own read.
    expect(await screen.findByRole('region', { name: 'Provider spend detail table' })).toBeTruthy();
    // The overview-fed panels report their own failure rather than blanking.
    expect(screen.getAllByText('Error').length).toBeGreaterThan(0);
    expect(screen.getAllByText(/HTTP 503/).length).toBeGreaterThan(0);
  });

  it('renders failed and unmounted savings ledgers distinctly beside a healthy attribution', async () => {
    const failed = savingsOverviewPayload();
    failed['savings'] = {
      available: false,
      db: '/fast/projects/tracedecay/.tracedecay/savings.db',
      error: 'failed to read savings ledger',
      ledger: null,
      recording: null,
    };
    renderCosts({ overview: failed });
    expect(await screen.findByText(/savings ledger read failed: failed to read savings ledger/)).toBeTruthy();
    expect(screen.queryByText(/saved · all time/i)).toBeNull();
  });

  it('reads the canonical cost projection once per refresh, from /api/costs alone', async () => {
    const { fetch: fetchMock } = renderCosts();
    const calls = (pathname: string) =>
      fetchMock.mock.calls.filter(
        ([input]) => new URL(String(input), 'http://localhost').pathname === pathname,
      ).length;

    const tokens = await screen.findByText('provider tokens');
    expect(screen.getByText('41,882,140')).toBeTruthy();
    expect(calls('/api/costs')).toBe(1);
    expect(calls('/api/plugins/savings/overview')).toBe(1);

    const canonical = tokens.closest('section[aria-label="Canonical cost observations"]');
    expect(canonical).toBeTruthy();
    fireEvent.click(within(canonical as HTMLElement).getByRole('button', { name: /refresh/i }));
    await waitFor(() => expect(calls('/api/costs')).toBe(2));
    expect(calls('/api/plugins/savings/overview')).toBe(1);
  });

  it('reports a failed canonical cost read in its own section without a second projection', async () => {
    const { fetch: fetchMock } = renderCosts({ costsStatus: 503 });
    const canonical = await screen.findByRole('region', { name: 'Canonical cost observations' });
    expect(await within(canonical).findByText(/HTTP 503/)).toBeTruthy();
    expect(within(canonical).queryByText('provider tokens')).toBeNull();
    expect(await screen.findByRole('region', { name: 'Provider spend detail table' })).toBeTruthy();
    expect(
      fetchMock.mock.calls.filter(
        ([input]) => new URL(String(input), 'http://localhost').pathname === '/api/costs',
      ),
    ).toHaveLength(1);
  });

  it('reports the saved-token window matching the range as count only', async () => {
    renderCosts({ route: '/costs?range=30d' });
    const headline = await screen.findByText(/saved · 30d/i);
    expect(headline).toBeTruthy();
    expect(screen.getByText(/They are not priced/)).toBeTruthy();
    const active = document.querySelector('[data-saved-window="last_30d"]');
    expect(active?.querySelector('.text-accent')).toBeTruthy();
  });

  it('dims unrelated ledger rows while a provider is inspected from the table', async () => {
    renderCosts();
    const table = await screen.findByRole('region', { name: 'Provider spend detail table' });
    const claude = within(table).getByRole('button', { name: 'claude' });
    fireEvent.mouseEnter(claude.closest('tr')!);
    expect(document.querySelector('tr[data-provider="claude"]')?.getAttribute('data-inspected')).toBe('true');
    expect(document.querySelector('tr[data-provider="codex"]')?.className).toMatch(/opacity-50/);
    fireEvent.mouseLeave(table);
    expect(document.querySelector('tr[data-provider="claude"]')?.getAttribute('data-inspected')).toBeNull();
  });
});

/* ------------------------------------------------------------------------ */

function LocationProbe({ into }: { into: { current: ReturnType<typeof useLocation> | null } }) {
  into.current = useLocation();
  return null;
}

/**
 * The page issues independent reads. Each route is served its own fixture so
 * a failure injected into one cannot masquerade as a failure of another.
 */
function renderCosts(options: {
  route?: string;
  overview?: Record<string, unknown>;
  overviewStatus?: number;
  modelsResponse?: { status: number; body: unknown };
  costsStatus?: number;
} = {}) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost');
    const pathname = url.pathname;
    if (pathname === '/api/costs' && options.costsStatus !== undefined) {
      return new Response('{}', {
        status: options.costsStatus,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (pathname === '/api/plugins/savings/overview') {
      // A non-2xx overview is a proxy or daemon fault with no envelope behind
      // it; a 503 carrying a valid envelope would be read as that envelope.
      if (options.overviewStatus !== undefined && options.overviewStatus >= 400) {
        return new Response('{}', {
          status: options.overviewStatus,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify(fixtureEnvelope(options.overview ?? savingsOverviewPayload())),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (pathname === '/api/plugins/savings/models') {
      const response = options.modelsResponse ?? {
        status: 200,
        body: resolveFixture(pathname, url.search),
      };
      return new Response(JSON.stringify(response.body), {
        status: response.status,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify(resolveFixture(pathname, url.search)), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  const location: { current: ReturnType<typeof useLocation> | null } = { current: null };
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[options.route ?? '/costs']}>
        <LocationProbe into={location} />
        <CostsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { fetch: fetchMock, location, client };
}

function savingsOverviewPayload(): Record<string, unknown> {
  const fixture = structuredClone(FIXTURES['/api/plugins/savings/overview']) as {
    payload: Record<string, unknown>;
  };
  return fixture.payload;
}
