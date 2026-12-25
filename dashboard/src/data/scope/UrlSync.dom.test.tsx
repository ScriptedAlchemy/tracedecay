import { act, render, waitFor } from '@testing-library/react';
import { lazy, type ComponentType } from 'react';
import { createMemoryRouter, MemoryRouter, Outlet, RouterProvider, useSearchParams } from 'react-router';
import { beforeEach, describe, expect, it } from 'vitest';
import { ScopeUrlSync } from './UrlSync.tsx';
import { scopeWritable, useScope, type RegistryReading } from './store.ts';

/** A measured answer about the selected project: its canonical name, and whether
 * it is the active one. */
function measured(label: string, isActive = true): RegistryReading {
  return { state: 'measured', label, isActive };
}

let currentSearch = '';
let setSearch: (next: string) => void = () => {
  throw new Error('SearchProbe is not mounted');
};
function SearchProbe() {
  const [params, setParams] = useSearchParams();
  currentSearch = params.toString();
  setSearch = (next) => setParams(new URLSearchParams(next));
  return null;
}

function mount(initialEntry: string) {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <ScopeUrlSync />
      <SearchProbe />
    </MemoryRouter>,
  );
}

describe('ScopeUrlSync', () => {
  beforeEach(() => {
    useScope.setState({ scope: { kind: 'all' } });
    currentSearch = '';
  });

  it('applies a scope deep link to the store as an unresolved identity', async () => {
    mount('/costs?scope=proj_abc&scopeLabel=tracedecay');
    await waitFor(() => {
      const scope = useScope.getState().scope;
      expect(scope).toEqual({
        kind: 'project',
        projectId: 'proj_abc',
        label: 'tracedecay',
        // A URL says which project, never whether it is the active one. The
        // link must not be able to talk the dashboard into offering a write:
        // arriving `active` would enable controls the gateway then refuses.
        activation: 'unresolved',
      });
    });
    expect(scopeWritable(useScope.getState().scope).state).toBe('unknown');
  });

  it('keeps a registry-corrected label when an unrelated search param changes', async () => {
    // The reason the URL-to-store guard keys on the id alone. Once the registry
    // replaces the link's label, the store's label no longer matches the URL's
    //, and a guard that compared labels would read that as a different scope,
    // re-apply the stale claim, and drop the scope back to `unresolved`. The
    // correction has to survive a filter change.
    mount('/costs?scope=proj_abc&scopeLabel=Stale%20Bookmark%20Name');
    await waitFor(() =>
      expect(useScope.getState().scope).toMatchObject({ label: 'Stale Bookmark Name' }),
    );
    act(() => useScope.getState().reconcileScope(measured('Canonical Name')));
    expect(useScope.getState().scope).toMatchObject({
      label: 'Canonical Name',
      activation: 'active',
    });

    act(() => setSearch('scope=proj_abc&scopeLabel=Stale%20Bookmark%20Name&window=7d'));
    await waitFor(() => expect(currentSearch).toContain('window=7d'));
    expect(useScope.getState().scope).toMatchObject({
      label: 'Canonical Name',
      activation: 'active',
    });
    expect(scopeWritable(useScope.getState().scope)).toEqual({
      state: 'writable',
      target: 'Canonical Name',
    });
  });

  it('carries a registry-corrected label into the URL', async () => {
    // So the link stops asserting a name the registry contradicted: without
    // this the address bar keeps the stale label, and a reload shows it again
    // until the registry answers.
    mount('/costs?scope=proj_abc&scopeLabel=Stale%20Bookmark%20Name');
    await waitFor(() =>
      expect(useScope.getState().scope).toMatchObject({ label: 'Stale Bookmark Name' }),
    );
    act(() => useScope.getState().reconcileScope(measured('Canonical Name')));
    await waitFor(() => expect(currentSearch).toContain('scopeLabel=Canonical+Name'));
    expect(currentSearch).toContain('scope=proj_abc');
    // Corrected, not duplicated.
    expect(currentSearch).not.toContain('Stale');
  });

  it('returns to an unresolved identity when the link names a different project', async () => {
    mount('/costs?scope=proj_abc&scopeLabel=tracedecay');
    await waitFor(() =>
      expect(useScope.getState().scope).toMatchObject({ projectId: 'proj_abc' }),
    );
    act(() => useScope.getState().reconcileScope(measured('tracedecay')));

    act(() => setSearch('scope=proj_other&scopeLabel=other'));
    await waitFor(() =>
      expect(useScope.getState().scope).toMatchObject({ projectId: 'proj_other' }),
    );
    // The previous project's resolved activation says nothing about this one.
    expect(useScope.getState().scope).toMatchObject({ activation: 'unresolved' });
    expect(scopeWritable(useScope.getState().scope).state).toBe('unknown');
  });

  it('writes a selection into the URL and clears it on all-projects', async () => {
    mount('/brain');
    act(() => useScope.getState().selectProject('proj_xyz', 'lynx'));
    await waitFor(() => {
      expect(currentSearch).toContain('scope=proj_xyz');
      expect(currentSearch).toContain('scopeLabel=lynx');
    });
    act(() => useScope.getState().selectAllProjects());
    await waitFor(() => expect(currentSearch).not.toContain('scope='));
  });

  it('drops the pinned Brain symbol when leaving its project', async () => {
    mount('/brain?scope=proj_abc&scopeLabel=project&brainSymbol=record&field=atlas');
    await waitFor(() => expect(useScope.getState().scope).toMatchObject({ projectId: 'proj_abc' }));
    expect(currentSearch).toContain('brainSymbol=record');
    act(() => useScope.getState().selectAllProjects());
    await waitFor(() => expect(currentSearch).not.toContain('brainSymbol='));
    expect(currentSearch).toContain('field=atlas');
  });

  it('defaults a scopeless URL to all-projects', async () => {
    useScope.setState({
      scope: { kind: 'project', projectId: 'proj_old', label: 'old', activation: 'active' },
    });
    mount('/knowledge');
    await waitFor(() => expect(useScope.getState().scope).toEqual({ kind: 'all' }));
  });

  it.each([
    ['clears a project picked together with the page', '/settings', '/code?scope=proj_a&scopeLabel=Alpha'],
    ['clears the project a page is opened under', '/settings?scope=proj_a&scopeLabel=Alpha', '/code?scope=proj_a&scopeLabel=Alpha'],
  ])('%s while that page is still loading', async (_name, start, target) => {
    let load!: (module: { default: ComponentType }) => void;
    const chunk = new Promise<{ default: ComponentType }>((resolve) => { load = resolve; });
    const Code = lazy(() => chunk);
    const router = createMemoryRouter(
      [{
        element: <><ScopeUrlSync /><Outlet /></>,
        children: [
          { path: '/settings', element: <p>settings page</p> },
          { path: '/code', element: <Code /> },
        ],
      }],
      { initialEntries: [start] },
    );
    const view = render(<RouterProvider router={router} />);
    await act(async () => {
      useScope.getState().selectProject('proj_a', 'Alpha');
      await router.navigate(target);
    });
    expect(view.getByText('settings page')).toBeTruthy();

    await act(async () => useScope.getState().selectAllProjects());
    await act(async () => load({ default: () => <p>code page</p> }));

    expect(await view.findByText('code page')).toBeTruthy();
    expect(router.state.location.pathname + router.state.location.search).toBe('/code');
    expect(useScope.getState().scope).toEqual({ kind: 'all' });
  });
});
