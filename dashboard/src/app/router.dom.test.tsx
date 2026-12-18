// @vitest-environment jsdom

import { act, cleanup, render, screen } from '@testing-library/react';
import { isValidElement, type ReactElement } from 'react';
import { RouterProvider } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDashboardRouter } from './router.tsx';
import { INDEX_WORKSPACE, WORKSPACES } from './workspaceCatalog.ts';

// Each workspace page is replaced by a marker so the real catalog loaders and
// route table are exercised without mounting twelve data-driven surfaces.
vi.mock('../workspaces/brain/BrainPage.tsx', () => ({ BrainPage: () => 'page:brain' }));
vi.mock('../workspaces/explorer/ExplorerPage.tsx', () => ({ ExplorerPage: () => 'page:explorer' }));
vi.mock('../workspaces/loom/LoomPage.tsx', () => ({ LoomPage: () => 'page:loom' }));
vi.mock('../workspaces/sessions/SessionsPage.tsx', () => ({ SessionsPage: () => 'page:sessions' }));
vi.mock('../workspaces/agents/AgentsPage.tsx', () => ({ AgentsPage: () => 'page:agents' }));
vi.mock('../workspaces/code/CodePage.tsx', () => ({ CodePage: () => 'page:code' }));
vi.mock('../workspaces/knowledge/KnowledgePage.tsx', () => ({ KnowledgePage: () => 'page:knowledge' }));
vi.mock('../workspaces/delivery/DeliveryPage.tsx', () => ({ DeliveryPage: () => 'page:delivery' }));
vi.mock('../workspaces/automations/AutomationsPage.tsx', () => ({ AutomationsPage: () => 'page:automations' }));
vi.mock('../workspaces/observatory/ObservatoryPage.tsx', () => ({ ObservatoryPage: () => 'page:observatory' }));
vi.mock('../workspaces/costs/CostsPage.tsx', () => ({ CostsPage: () => 'page:costs' }));
vi.mock('../workspaces/settings/SettingsPage.tsx', () => ({ SettingsPage: () => 'page:settings' }));
vi.mock('./shell/Shell', async () => {
  const { createElement } = await import('react');
  const { Outlet } = await import('react-router');
  return { Shell: () => createElement(Outlet) };
});

type Router = ReturnType<typeof createDashboardRouter>;

let mounted: Router | null = null;

function mountAt(url: string): Router {
  window.history.replaceState(null, '', url);
  const router = createDashboardRouter();
  mounted = router;
  render(<RouterProvider router={router} />);
  return router;
}

async function goTo(router: Router, to: string) {
  await act(async () => {
    await router.navigate(to);
  });
}

async function goBack(router: Router) {
  await act(async () => {
    await router.navigate(-1);
  });
}

afterEach(() => {
  cleanup();
  mounted?.dispose();
  mounted = null;
  window.history.replaceState(null, '', '/');
});

describe('createDashboardRouter', () => {
  it('routes the catalog in rail order and shares the index loader with Brain', () => {
    const router = createDashboardRouter();
    try {
      const children = router.routes[0]?.children ?? [];
      const loaders = children.map((child) => {
        expect(isValidElement(child.element)).toBe(true);
        return (child.element as ReactElement<{ load: unknown }>).props.load;
      });
      expect(children.map((child) => child.index === true ? '/' : child.path)).toEqual([
        '/',
        ...WORKSPACES.map((workspace) => workspace.path),
      ]);
      expect(loaders).toEqual([
        INDEX_WORKSPACE.load,
        ...WORKSPACES.map((workspace) => workspace.load),
      ]);
      expect(loaders[0]).toBe(loaders[1]);
    } finally {
      router.dispose();
    }
  });

  it('opens the standalone dashboard at Brain and at a deep workspace link', async () => {
    const index = mountAt('/');
    expect(await screen.findByText('page:brain')).toBeTruthy();
    cleanup();
    index.dispose();

    mountAt('/code');
    expect(await screen.findByText('page:code')).toBeTruthy();
    expect(screen.queryByText('page:brain')).toBeNull();
  });

  it('renders every catalog workspace at its own route', async () => {
    const router = mountAt('/');
    expect(await screen.findByText('page:brain')).toBeTruthy();
    for (const workspace of WORKSPACES) {
      await goTo(router, `/${workspace.path}`);
      expect(await screen.findByText(`page:${workspace.path}`)).toBeTruthy();
    }
  });

  it('returns to the previous workspace on Back', async () => {
    const router = mountAt('/code');
    expect(await screen.findByText('page:code')).toBeTruthy();

    await goTo(router, '/loom');
    expect(await screen.findByText('page:loom')).toBeTruthy();
    expect(window.location.pathname).toBe('/loom');

    await goBack(router);
    expect(await screen.findByText('page:code')).toBeTruthy();
    expect(window.location.pathname).toBe('/code');
  });
});
