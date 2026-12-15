import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type * as T from 'three';
import { afterEach, expect, it, vi } from 'vitest';
import type { RepositoryGraph } from '../model.ts';
import { box } from './models.ts';
import { Repository } from './Repository.tsx';
import * as repository from './repositoryScene.ts';

vi.mock('three', async original => ({
  ...await original<typeof T>(),
  WebGLRenderer: class {
    shadowMap = {};
    dispose() {}
    forceContextLoss() {}
  },
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function renderRoads(blockedGate: string) {
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  vi.spyOn<{ getContext(type: string): RenderingContext | null }, 'getContext'>(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    beginPath() {}, closePath() {}, ellipse() {}, fill() {}, fillRect() {}, fillText() {},
    moveTo() {}, lineTo() {}, quadraticCurveTo() {}, scale() {}, translate() {}, stroke() {},
    createLinearGradient: () => ({ addColorStop() {} }),
    getImageData: () => ({ data: [] }), putImageData() {},
  } as unknown as CanvasRenderingContext2D);
  const { repositoryScene } = repository;
  const build = vi.spyOn(repository, 'repositoryScene').mockImplementation((plots, seed, slots, world) =>
    repositoryScene(plots, seed, slots, world, (lot, entry) => {
      box(lot, '#888888', 0, 1, 0, 2, 2, entry.path === blockedGate ? 9 : 2);
    }));
  const entries = ['alpha', 'bravo', 'delta'].map(path => ({ path, extension: '.ts', files: 9, folder: true, changed: 0 }));
  const value = {
    checkoutId: 'fixture', head: 'one', branch: 'main', baseline: null, shallow: false,
    count: 27, total: 3, partial: false, observedAt: 1, tips: [], changes: [], entries, largest: entries,
  };
  const graph: RepositoryGraph = {
    checkoutId: value.checkoutId, head: value.head, generation: 'one', observedAt: 1, state: 'partial',
    nodes: entries.map(({ path }) => ({ id: path, path: path + '/index.ts', kind: 'file' })),
    edges: ['alpha', 'delta'].map(target => ({ id: target, source: 'bravo', target, kind: 'imports', authority: 'module_resolved' })),
    coverage: { filesListed: 27, filesIndexed: 27, unresolved: 0, truncated: false, limitations: [] },
  };
  const readGraph = vi.fn(async () => graph);
  function panel(observedAt: number) {
    const survey = { query: { directory: '', offset: 0, branches: false }, value: { ...value, observedAt }, rootData: value,
      go: vi.fn(), reset: vi.fn(), refresh: vi.fn(), busy: false, error: false };
    return <Repository survey={survey} scope="fixture-4jozy7" people={[]} visit={vi.fn()} stale={false} readGraph={readGraph} />;
  }
  const view = render(panel(1));
  return { scene: () => build.mock.results.at(-1)!.value, graph, readGraph, refresh: () => view.rerender(panel(2)) };
}

it('keeps a blocked bridge in the graph but offers only the walkable connection from the same gate', async () => {
  const { scene } = renderRoads('delta');
  await screen.findByText(/1 connection has no verified gate-to-gate road/);
  fireEvent.click(screen.getByText(/World key · 2 graph connections/));
  expect(scene().roads).toHaveLength(2);
  expect(scene().routes).toMatchObject([{ from: 'alpha', to: 'bravo' }]);
  const blocked = screen.getByText(/bravo ↔ delta/);
  fireEvent.click(blocked);
  fireEvent.click(within(blocked.closest('details')!).getByRole('button', { name: 'View bravo' }));
  expect(screen.getByRole('button', { name: 'Follow connection to alpha' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Follow connection to delta' })).toBeNull();
  expect(blocked.textContent).toBe('bravo ↔ delta · No verified gate-to-gate road');
  expect(screen.getByText('alpha ↔ bravo · Rural path')).toBeTruthy();
});

it('pauses free roam while rechecking drawn bridges even when neither gate-to-gate route is open', async () => {
  const { scene, graph, readGraph, refresh } = renderRoads('bravo');
  await screen.findByText(/2 connections have no verified gate-to-gate road/);
  expect(scene().roads).toHaveLength(2);
  expect(scene().routes).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: 'Free roam' }));
  const forward = screen.getByRole('button', { name: 'Walk forward' });
  let reply: (graph: RepositoryGraph) => void;
  readGraph.mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
  refresh();
  expect(forward.hasAttribute('disabled')).toBe(true);
  await act(async () => reply(graph));
  expect(forward.hasAttribute('disabled')).toBe(false);
});
