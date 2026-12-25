import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse, type JsonBodyType } from 'msw';
import { MemoryRouter, useLocation } from 'react-router';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { resolveFixture } from '../../../stories/fixtures/data.ts';
import { faultHandler, fixtureServer } from '../../../stories/fixtures/handlers.ts';
import { useScope } from '../../data/scope/store.ts';
import { AgentsPage } from './AgentsPage.tsx';
import { districtRoute, type DistrictSite } from './squad/village/coastalDistrict.ts';
import { addresses, coastalRoute } from './squad/village/coastalRoutes.ts';

vi.mock('./squad/village/world.ts', () => ({
  mountWorld: () => ({
    update() {}, reset() {}, presence() {}, visit() {}, close() {},
    streets: () => ({ seed: 12, renderer: {}, wake() {}, release() {} }),
    viewpoint: () => ({ x: 0, y: 0, z: 0, width: 10 }),
  }),
}));
vi.mock('./squad/village/coastalScene.ts', () => ({
  *raiseCoast() {},
  coastalScene: () => ({
    updateDistrict: (sites: DistrictSite[]) => [...addresses.map(coastalRoute), ...sites.map(districtRoute)],
    room() {}, step() {}, position() {}, cast() {}, signs() {}, attend() {}, moor() {}, close() {},
  }),
}));

const server = fixtureServer();
const analyticsReads: string[] = [];
beforeAll(() => {
  server.listen({ onUnhandledFrame: 'error' });
  server.events.on('request:start', ({ request }) => {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith('/api/plugins/analytics/')) analyticsReads.push(pathname);
  });
});
afterEach(() => {
  useScope.getState().selectAllProjects();
  analyticsReads.length = 0;
  server.resetHandlers();
  vi.unstubAllGlobals();
});
afterAll(() => server.close());

const address = { search: '' };
function AddressProbe() {
  address.search = useLocation().search;
  return null;
}

const inspector = () => document.querySelector('[data-agent-inspector]')!;
const control = (id: string) =>
  document.querySelector<HTMLElement>(`[data-topology-control="session"][data-topology-id="${id}"]`)!;

function renderAgents(entry: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <AddressProbe />
        <AgentsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function renderClassic(entry = '/agents?view=topology') {
  renderAgents(entry);
  const line = await screen.findByText(/^\d+ sessions · \d+ drawn · \d+ generations$/);
  const [, read, drawn] = /^(\d+) sessions · (\d+) drawn/.exec(line.textContent!)!;
  expect(drawn).toBe(read);
}

describe('agents views', () => {
  it('travels to a registered worktree by project ID and drops the previous session', async () => {
    renderAgents('/agents?sessionId=session.cursor.solo&sessionProvider=cursor');
    const option = await screen.findByRole('option', { name: /tracedecay-wt$/ });
    const picker = screen.getByRole('combobox', { name: 'Travel to project' });
    fireEvent.change(picker, { target: { value: option.getAttribute('value') } });
    await waitFor(() => expect(useScope.getState().scope).toMatchObject({
      kind: 'project', projectId: 'tracedecay-wt', activation: 'selected',
    }));
    await waitFor(() => expect(address.search).not.toContain('session.cursor.solo'));
  });

  it('keeps the current session when the destination is refused after listing', async () => {
    server.use(faultHandler('*/api/projects/tracedecay-wt', 'forbidden'));
    renderAgents('/agents?sessionId=session.cursor.solo&sessionProvider=cursor');
    await screen.findByRole('option', { name: /tracedecay-wt$/ });
    fireEvent.change(screen.getByRole('combobox', { name: 'Travel to project' }), {
      target: { value: 'tracedecay-wt' },
    });
    expect(await screen.findByText('Project access unavailable')).toBeTruthy();
    expect(useScope.getState().scope).toEqual({ kind: 'all' });
    expect(address.search).toContain('session.cursor.solo');
    expect(screen.getByRole('region', { name: 'Selected agent' })).toBeTruthy();
  });

  it('cancels a pending visit when another project is chosen', async () => {
    let pending: AbortSignal | undefined;
    server.use(http.get('*/api/projects/tracedecay-wt', async ({ request }) => {
      pending = request.signal;
      await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }));
      return HttpResponse.json(resolveFixture('/api/projects/tracedecay-wt') as JsonBodyType);
    }));
    renderAgents('/agents');
    await screen.findByRole('option', { name: /tracedecay-wt$/ });
    const picker = screen.getByRole('combobox', { name: 'Travel to project' });
    fireEvent.change(picker, { target: { value: 'tracedecay-wt' } });
    await waitFor(() => expect(pending?.aborted).toBe(false));
    fireEvent.change(picker, { target: { value: 'tracedecay' } });
    await waitFor(() => expect(useScope.getState().scope).toMatchObject({
      kind: 'project', projectId: 'tracedecay', activation: 'active',
    }));
    expect(pending?.aborted).toBe(true);
  });

  it('keeps playable access without session observations and removes it on withdrawal', async () => {
    const path = '/api/plugins/analytics/subagent-tree';
    const fixture = resolveFixture(path) as { payload: Record<string, unknown> };
    server.use(http.get('*/api/projects/tracedecay/plugins/analytics/subagent-tree', () => HttpResponse.json({
      ...fixture, domain_state: 'unknown',
      payload: { ...fixture.payload, available: false, nodes: [], source: 'session_store_unavailable' },
    } as JsonBodyType)));
    useScope.getState().selectProject('tracedecay', 'Current checkout', 'active');
    renderAgents('/agents');
    expect(await screen.findByRole('button', { name: 'Retry village' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Repository' })).toBeNull();
    expect(screen.getByText(/Subagent tree unavailable/)).toBeTruthy();
    await screen.findByRole('option', { name: /tracedecay-wt$/ });
    act(() => useScope.getState().reconcileScope({ state: 'absent', reason: 'Withdrawn' }));
    expect(screen.queryByRole('button', { name: 'Repository' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry village' })).toBeNull();
    const picker = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Travel to project' });
    expect(picker.selectedOptions[0]?.disabled).toBe(true);
    fireEvent.change(picker, { target: { value: 'tracedecay-wt' } });
    await waitFor(() => expect(useScope.getState().scope).toMatchObject({ projectId: 'tracedecay-wt' }));
  });

  it('cancels the on-foot survey and clears the chosen road when access is withdrawn', async () => {
    vi.stubGlobal('WebGL2RenderingContext', class {});
    vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
    let survey: AbortSignal | undefined;
    server.use(
      http.get('*/api/projects/tracedecay/plugins/graph/verified-directory', async ({ request }) => {
        survey = request.signal;
        await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }));
        return new HttpResponse(null, { status: 403 });
      }),
    );
    useScope.getState().selectProject('tracedecay', 'Current checkout', 'active');
    renderAgents('/agents');
    await waitFor(() => expect(document.querySelector('.td-town')?.getAttribute('data-ready')).toBe('true'));
    await act(() => vi.dynamicImportSettled());
    const walk = await screen.findByRole('group', { name: 'Walk Bramblewick' });
    await waitFor(() => expect(walk.getAttribute('aria-disabled')).toBeNull());
    const road = within(walk).getByRole<HTMLSelectElement>('combobox', { name: 'Village footpath' });
    const initial = road.value;
    const destination = [...road.options].find(option => option.value !== initial)!;
    fireEvent.change(road, { target: { value: destination.value } });
    expect(road.value).toBe(destination.value);
    await waitFor(() => expect(survey?.aborted).toBe(false));
    act(() => useScope.getState().reconcileScope({ state: 'absent', reason: 'Withdrawn' }));
    expect(survey?.aborted).toBe(true);
    expect(walk.isConnected).toBe(false);
    act(() => useScope.getState().reconcileScope({ state: 'measured', label: 'Current checkout', isActive: true }));
    const returned = await screen.findByRole('group', { name: 'Walk Bramblewick' });
    await waitFor(() => expect(returned.getAttribute('aria-disabled')).toBeNull());
    expect(returned.dataset.zone).toBe('Market square');
    expect(within(returned).getByRole<HTMLSelectElement>('combobox', { name: 'Village footpath' }).value).toBe(initial);
  });

  it('withholds travel destinations when the registry denies a populated response', async () => {
    const fixture = resolveFixture('/api/projects') as Record<string, unknown>;
    server.use(http.get('*/api/projects', () => HttpResponse.json({
      ...fixture, authorization: { outcome: 'denied' },
    } as JsonBodyType)));
    renderAgents('/agents');
    expect(await screen.findByText('Project list unavailable')).toBeTruthy();
    expect(screen.queryByRole('option', { name: /tracedecay-wt$/ })).toBeNull();
  });

  it('opens bare Agents in Squad and reads analytics only when a classic view is chosen', async () => {
    renderAgents('/agents');
    const views = screen.getByRole('navigation', { name: 'Agents view' });
    expect(within(views).getByRole('button', { name: 'Squad', current: 'page' })).toBeTruthy();
    const board = await screen.findByRole('region', { name: 'Squad map' });
    expect(address.search).toBe('');
    expect(analyticsReads).toEqual(['/api/plugins/analytics/subagent-tree']);
    expect(screen.queryByRole('region', { name: 'Attention' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Requests' }));
    expect(screen.getByText('Request observations are unavailable.')).toBeTruthy();

    fireEvent.click(within(board).getByRole('button', { name: 'Cursor, Retained session' }));
    const selected = screen.getByRole('region', { name: 'Selected agent' });
    expect(within(selected).getByRole('heading', { name: 'Cursor' })).toBeTruthy();
    expect(within(selected).getByText('Last observed')).toBeTruthy();
    expect(new URLSearchParams(address.search)).toEqual(new URLSearchParams({
      sessionId: 'session.cursor.solo', sessionProvider: 'cursor',
    }));
    expect(screen.getByRole('link', { name: 'Open in Sessions' }).getAttribute('href'))
      .toBe('/sessions?sessionId=session.cursor.solo&sessionProvider=cursor');

    fireEvent.click(within(views).getByRole('button', { name: 'Topology' }));
    expect(new URLSearchParams(address.search).get('view')).toBe('topology');
    await waitFor(() => {
      expect(analyticsReads).toContain('/api/plugins/analytics/usage');
      expect(analyticsReads).toContain('/api/plugins/analytics/diagnostics');
    });
    expect(inspector().getAttribute('data-agent-inspector-id')).toBe('cursor:session.cursor.solo');
    expect(inspector().getAttribute('data-agent-inspector-mode')).toBe('selected');

    fireEvent.click(within(views).getByRole('button', { name: 'Squad' }));
    expect(new URLSearchParams(address.search).get('view')).toBeNull();
    expect(screen.getByRole('region', { name: 'Selected agent' })).toBeTruthy();
    fireEvent.click(within(screen.getByRole('region', { name: 'Squad map' })).getByRole('button', { name: 'Cursor, Retained session' }));
    expect(address.search).toBe('');
    expect(screen.queryByRole('region', { name: 'Selected agent' })).toBeNull();
  });

  it('moves a legacy link from pending to absent and retains its session pivots', async () => {
    renderAgents('/agents?sessionId=gone');
    expect(screen.getByText(/Looking for linked session gone in the delegation tree/)).toBeTruthy();
    expect(await screen.findByText(/Linked session gone is not in the delegation tree/)).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Selected agent' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Open in Sessions' }).getAttribute('href')).toBe('/sessions?sessionId=gone');
  });

  it('retains an unavailable legacy link for the session workspace', async () => {
    server.use(faultHandler('*/api/plugins/analytics/subagent-tree', 'server_error'));
    renderAgents('/agents?sessionId=gone');
    expect(await screen.findByText(/Linked session gone cannot be placed/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open in Sessions' }).getAttribute('href')).toBe('/sessions?sessionId=gone');
  });

  it('lets the exact tree resolve a provider-less link with two matches', async () => {
    const path = '/api/plugins/analytics/subagent-tree';
    const fixture = resolveFixture(path) as { payload: { nodes: Array<Record<string, unknown>> } };
    const nodes = fixture.payload.nodes.map((node) => node.provider === 'claude'
      ? { ...node, session_id: 'session.cursor.solo' }
      : node);
    server.use(http.get(`*${path}`, () => HttpResponse.json({
      ...fixture, payload: { ...fixture.payload, nodes },
    } as JsonBodyType)));
    renderAgents('/agents?sessionId=session.cursor.solo');
    expect(await screen.findByText(/names more than one session in the delegation tree/)).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Selected agent' })).toBeNull();
    const exactTree = screen.getByText(/exact tree · 5 sessions/).closest('details')!;
    fireEvent.click(within(exactTree).getByText(/exact tree · 5 sessions/));
    fireEvent.click(within(exactTree).getByRole('button', { name: /^Claude/ }));
    expect(new URLSearchParams(address.search).get('sessionProvider')).toBe('claude');
    expect(screen.queryByRole('region', { name: 'Selected agent' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Agent details' }));
    expect(within(screen.getByRole('region', { name: 'Selected agent' })).getByRole('heading', { name: 'Claude' })).toBeTruthy();
  });

  it('draws topology rings by kind and lights cores by sessions beneath', async () => {
    await renderClassic();
    expect(document.querySelector('[data-agents-view]')!.getAttribute('data-agents-view')).toBe('topology');
    const rings = [...document.querySelectorAll('[data-topology-ring]')].map((node) => [
      node.getAttribute('data-topology-ring'),
      node.getAttribute('data-topology-core'),
    ]);
    expect(rings).toEqual([
      ['origin', '0.36'],
      ['cut', '0.06'],
      ['origin', '0.06'],
      ['delegate', '0.249'],
      ['delegate', '0.06'],
    ]);
    fireEvent.mouseEnter(control('codex:session.codex.child'));
    const card = document.querySelector('[data-topology-hovercard="codex:session.codex.child"]')!;
    expect(card.textContent).toContain('beneath1');
    expect(card.textContent).toContain('span1,400 s');
    expect(card.textContent).toContain('tokens357,250 tokenspartial');
    expect(inspector().getAttribute('data-agent-inspector-mode')).toBe('inspecting');
    expect(control('codex:session.codex.child').getAttribute('aria-pressed')).toBe('false');
  });

  it('a selection lifts its subtree with a halo while the rest dims', async () => {
    await renderClassic();
    fireEvent.click(control('codex:session.codex.child'));
    fireEvent.mouseLeave(screen.getByRole('group', { name: 'Delegation topology field' }));
    await waitFor(() => expect(inspector().getAttribute('data-agent-inspector-mode')).toBe('selected'));
    expect(document.querySelectorAll('[data-topology-selected]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-topology-halo]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-topology-lifted]')).toHaveLength(1);
    expect(control('codex:session.codex.root').className).toContain('opacity-40');
    expect(control('codex:session.codex.grandchild').className).not.toContain('opacity-40');
  });

  it('timeline is a view kept in the address, with open ends, inferred joins and a recency ramp', async () => {
    await renderClassic();
    fireEvent.click(document.querySelector('[data-agents-view-option="timeline"]')!);
    await waitFor(() => expect(address.search).toBe('?view=timeline'));
    expect(screen.getByText('Delegation timeline · read-only')).toBeTruthy();
    expect(
      [...document.querySelectorAll('[data-delegation-timeline] [data-topology-control="session"]')].map((node) =>
        node.getAttribute('data-topology-id'),
      ),
    ).toEqual([
      'codex:session.codex.root',
      'codex:session.codex.child',
      'codex:session.codex.grandchild',
      'claude:session.claude.orphan',
      'cursor:session.cursor.solo',
    ]);
    expect(document.querySelectorAll('[data-timeline-bracket="spawn"]')).toHaveLength(2);
    expect(document.querySelectorAll('[data-timeline-bracket="join"]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-timeline-bar="open"]')).toHaveLength(1);
    expect(document.querySelector('[data-timeline-lane="0"]')!.getAttribute('data-timeline-peak')).toBe('2');
    expect(
      [...document.querySelectorAll('[data-timeline-recency]')].map((node) => node.getAttribute('data-timeline-recency')),
    ).toEqual(['0.4', '0.267', '0.4', '0.225', '0.308']);

    fireEvent.click(control('codex:session.codex.child'));
    await waitFor(() => expect(inspector().getAttribute('data-agent-inspector-mode')).toBe('selected'));
    expect(control('codex:session.codex.child').getAttribute('aria-pressed')).toBe('true');
  });

  it('opens on the view the address names', async () => {
    await renderClassic('/agents?view=timeline');
    expect(document.querySelector('[data-agents-view]')!.getAttribute('data-agents-view')).toBe('timeline');
    expect(document.querySelector('[data-delegation-timeline]')).not.toBeNull();
  });

  it('timeline ends inspection when the pointer moves off a row onto the empty field', async () => {
    await renderClassic('/agents?view=timeline');
    const child = control('codex:session.codex.child');
    fireEvent.mouseEnter(child);
    expect(inspector().getAttribute('data-agent-inspector-mode')).toBe('inspecting');
    const ground = screen.getByRole('group', { name: 'Delegation timeline field' }).querySelector('svg')!;
    fireEvent.mouseLeave(child, { relatedTarget: ground });
    expect(inspector().getAttribute('data-agent-inspector-mode')).toBe('default');
  });
});
