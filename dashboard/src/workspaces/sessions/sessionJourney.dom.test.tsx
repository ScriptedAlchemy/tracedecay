import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse, type JsonBodyType } from 'msw';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveFixture } from '../../../stories/fixtures/data.ts';
import { fixtureServer } from '../../../stories/fixtures/handlers.ts';
import { useScope } from '../../data/scope/store.ts';
import { RouteChunkBoundary } from '../../app/RouteChunkBoundary.tsx';
import { WORKSPACES } from '../../app/workspaceCatalog.ts';

const server = fixtureServer();
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
beforeEach(() => {
  server.use(
    http.post('*/api/feedback/proximity', () =>
      HttpResponse.json(resolveFixture('/api/feedback/proximity') as JsonBodyType),
    ),
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  useScope.getState().selectProject('tracedecay', 'Project one', 'active');
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  server.resetHandlers();
  useScope.getState().selectAllProjects();
});
afterAll(() => server.close());

const address = { pathname: '', search: '' };
function LocationProbe() {
  const location = useLocation();
  address.pathname = location.pathname;
  address.search = location.search;
  return null;
}

async function renderJourney(entry: string) {
  // Finish cold module transforms before the DOM queries start their clocks.
  // Navigation still uses the real route boundaries and workspace loaders.
  const routes = WORKSPACES.filter(({ path }) => ['sessions', 'agents', 'loom'].includes(path));
  await Promise.all(routes.map(({ load }) => load()));

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          {routes.map(({ path, load }) => (
            <Route key={path} path={path} element={<RouteChunkBoundary load={load} />} />
          ))}
        </Routes>
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function expectScoped() {
  const params = new URLSearchParams(address.search);
  expect(params.get('scope')).toBe('tracedecay');
  expect(params.get('scopeLabel')).toBe('Project one');
}

const pivots = () => screen.getByRole('navigation', { name: 'Open this session in' });

describe('session investigation journey', () => {
  it('follows one session from Sessions to Agents to Loom and back, in scope', async () => {
    await renderJourney('/sessions?scope=tracedecay&scopeLabel=Project+one&sessionId=session.codex.child&sessionProvider=codex');
    const sessionsInspector = await screen.findByRole('complementary', { name: 'Inspector' });
    expect(within(sessionsInspector).getByText('session.codex.child')).toBeTruthy();

    await userEvent.click(within(pivots()).getByRole('link', { name: /Open in Agents/ }));
    expect(address.pathname).toBe('/agents');
    expectScoped();
    const inAgents = await screen.findByRole('region', { name: 'Selected session' });
    const sessionLink = within(inAgents).getByRole('link', { name: /Open in Sessions/ });
    const selected = new URL(sessionLink.getAttribute('href')!, 'https://dashboard.test');
    expect(selected.searchParams.get('sessionId')).toBe('session.codex.child');
    expect(selected.searchParams.get('sessionProvider')).toBe('codex');

    await userEvent.click(within(pivots()).getByRole('link', { name: /Open in Loom/ }));
    expect(address.pathname).toBe('/loom');
    expectScoped();
    const thread = await screen.findByRole('region', { name: 'Loaded execution' });
    expect(thread.textContent).toContain('session.codex.child');
    expect(thread.textContent).toContain('codex');

    await userEvent.click(within(pivots()).getByRole('link', { name: /Open in Sessions/ }));
    expect(address.pathname).toBe('/sessions');
    expectScoped();
    expect(new URLSearchParams(address.search).get('sessionId')).toBe('session.codex.child');
    expect(new URLSearchParams(address.search).get('sessionProvider')).toBe('codex');
    const back = await screen.findByRole('complementary', { name: 'Inspector' });
    expect(within(back).getByText('session.codex.child')).toBeTruthy();
  }, 30_000);
});
