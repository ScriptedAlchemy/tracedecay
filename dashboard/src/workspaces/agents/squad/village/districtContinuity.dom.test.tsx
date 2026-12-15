import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import * as T from 'three';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { GraphQuery, MapQuery, RepositoryGraph, RepositorySurvey } from '../model.ts';
import { squadHash } from '../layout.ts';
import { Repository, useSurvey } from './Repository.tsx';
import { estate } from './estate.ts';
import { repositoryScene } from './repositoryScene.ts';

vi.mock('three', async (original) => ({
  ...await original<typeof T>(),
  WebGLRenderer: class {
    shadowMap = {};
    dispose() {}
    forceContextLoss() {}
  },
}));
vi.mock('./repositoryScene.ts', { spy: true });
vi.mock('./estate.ts', { spy: true });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

async function readGraph({ checkoutId, head, paths }: GraphQuery): Promise<RepositoryGraph> {
  return {
    checkoutId, head, generation: 'fixture-' + paths.length, state: 'partial', observedAt: 1,
    nodes: paths.map(id => ({ id, path: id + '/index.ts', kind: 'file' })),
    edges: paths.filter(id => paths.includes('bravo') && id !== 'bravo').map(id => ({
      id: 'imports-' + id, source: 'bravo', target: id, kind: 'imports', authority: 'module_resolved',
    })),
    coverage: { filesListed: paths.length, filesIndexed: paths.length, unresolved: 0, truncated: false, limitations: [] },
  };
}

async function places(paths: string[]) {
  const scene = vi.mocked(repositoryScene);
  // Flush the survey debounce and the graph response before reading the painted scene.
  await act(() => vi.advanceTimersByTimeAsync(300));
  const world = scene.mock.lastCall?.[3];
  expect(world?.generation).toBe('fixture-' + paths.length);
  expect(world?.routes).toHaveLength(paths.length - 1);
  const result = scene.mock.results.at(-1);
  if (result?.type !== 'return') throw new Error('Missing repository scene');
  const { sites } = result.value;
  expect([...sites.keys()].sort()).toEqual(paths);
  scene.mockClear();
  return Object.fromEntries([...sites].map(([path, { lot, gate }]) => [
    path, { building: lot.getWorldPosition(new T.Vector3()).toArray(), gate: gate.toArray() },
  ]));
}

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  vi.spyOn<{ getContext(type: string): RenderingContext | null }, 'getContext'>(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    beginPath() {}, closePath() {}, ellipse() {}, fill() {}, fillRect() {}, fillText() {},
    moveTo() {}, lineTo() {}, quadraticCurveTo() {}, scale() {}, translate() {}, stroke() {},
    createLinearGradient: () => ({ addColorStop() {} }),
    getImageData: () => ({ data: [] }), putImageData() {},
  } as unknown as CanvasRenderingContext2D);
});

it('keeps existing buildings and gates in place as a hub gains a neighbor, through search and remount', async () => {
  vi.useFakeTimers();
  let folders = ['bravo', 'charlie', 'delta'];
  async function readMap({ search }: MapQuery): Promise<RepositorySurvey> {
    const largest = folders.map(path => ({ path, extension: '.ts', files: 9, folder: true, changed: 0 }));
    const entries = largest.filter(entry => !search || entry.path.includes(search));
    return {
      checkoutId: 'fixture', head: 'fixture-commit', branch: 'main', baseline: null, shallow: false,
      count: folders.length * 9, total: entries.length, partial: false, observedAt: 1,
      tips: [], changes: [], entries, largest,
    };
  }
  const scope = 'fixture-4jozy7';
  expect(squadHash(scope)).toBe(42);
  function VillageMap() {
    const survey = useSurvey(readMap, false, 'files');
    return <Repository survey={survey} scope={scope} readGraph={readGraph}
      people={[]} visit={() => {}} stale={false} />;
  }

  const view = render(<VillageMap />);
  const original = await places(folders);
  folders = ['alpha', ...folders];
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  const expanded = await places(folders);
  expect.soft(expanded, 'adding alpha').toMatchObject(original);

  view.unmount();
  render(<VillageMap />);
  expect.soft(await places(folders), 'fresh renderer').toEqual(expanded);

  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'charlie' } });
  fireEvent.click(screen.getByRole('button', { name: 'Find' }));
  expect.soft(await places(['charlie']), 'filtered street').toEqual({ charlie: expanded.charlie });
  fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
  expect(await places(folders), 'return from search').toEqual(expanded);
});

it('explores beyond six districts and a survey boundary without resetting a sparse world', async () => {
  const folders = Array.from({ length: 15 }, (_, index) => ({
    path: 'district-' + index, extension: '.ts', folder: true, files: 8, changed: 0,
  }));
  let total = 6;
  async function readMap({ offset }: MapQuery): Promise<RepositorySurvey> {
    return {
      checkoutId: 'sparse', branch: 'main', head: 'one', baseline: null, shallow: false,
      count: total * 8, total, partial: false, observedAt: total, tips: [], changes: [],
      largest: offset ? [] : folders.slice(0, 6),
      entries: folders.slice(offset, Math.min(total, offset + 12)),
    };
  }
  function VillageMap() {
    const survey = useSurvey(readMap, false, 'files');
    return <Repository survey={survey} scope="sparse" people={[]} visit={() => {}} stale={false} />;
  }
  const view = render(<VillageMap />);
  const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
  const scene = () => vi.mocked(repositoryScene).mock.results.at(-1)!.value;
  await screen.findByTitle('district-5', {}, { timeout: 3000 });
  await waitFor(() => expect(scene().sites.size).toBe(6));
  const gates = new Map([...scene().sites].map(([key, site]) => [key, site.gate.toArray()]));
  total = folders.length;
  click('Refresh');
  await screen.findByText(/120 files/, {}, { timeout: 3000 });
  for (const [key, gate] of gates) expect(scene().sites.get(key)?.gate.toArray()).toEqual(gate);
  click('Free roam');
  const renderer = vi.mocked(estate).mock.results.at(-1)!.value;
  fireEvent.change(screen.getByRole('combobox', { name: 'Travel to gate' }), { target: { value: 'district-5' } });
  click('Turn right');
  const location = renderer.location();
  expect(location?.path).toBe('district-5');
  for (const [step, next] of [['All streets', 0], ['Next ›', 4], ['Next ›', 8], ['Next ›', 12], ['‹ Previous', 8]] as const) {
    click(step);
    await waitFor(() => expect(scene().sites.has('district-' + next)).toBe(true));
    expect(scene().sites.size).toBeLessThanOrEqual(6);
    expect(scene().sites.get('district-5')?.gate.toArray()).toEqual(gates.get('district-5'));
    expect(renderer.location()).toEqual(location);
    expect(scene().roads).toEqual([]);
  }
  fireEvent.change(screen.getByRole('combobox', { name: 'Travel to gate' }), { target: { value: 'district-10' } });
  expect(renderer.location()?.path).toBe('district-10');
  view.unmount();
});

it('pauses free roam on the bridge until the same graph is verified', async () => {
  const entries = ['bravo', 'charlie'].map(path => ({ path, extension: '.ts', files: 9, folder: true, changed: 0 }));
  const query = { directory: '', offset: 0, branches: false };
  const graph = await readGraph({ paths: entries.map(e => e.path), checkoutId: 'fixture', head: 'one' });
  let reply: (graph: RepositoryGraph) => void;
  const read = () => new Promise<RepositoryGraph>(resolve => { reply = resolve; });
  function panel(observedAt: number, permitted = true) {
    const value = {
      checkoutId: graph.checkoutId, head: graph.head, branch: 'main', baseline: null, shallow: false,
      count: 18, total: 2, partial: false, observedAt, tips: [], changes: [], entries, largest: entries,
    };
    const survey = { query, value, rootData: value, go: vi.fn(), reset: vi.fn(), refresh: vi.fn(), busy: false, error: false };
    return <Repository survey={survey} scope="fixture-4jozy7" people={[]} visit={vi.fn()} stale={false} readGraph={permitted ? read : undefined} />;
  }
  const view = render(panel(1));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Free roam' }).hasAttribute('disabled')).toBe(false));
  const renderer = vi.mocked(estate).mock.results.at(-1)!.value;
  const paint = vi.spyOn(renderer, 'paint');
  await act(async () => reply(graph));
  const scene = () => vi.mocked(repositoryScene).mock.results.at(-1)!.value;
  const { points } = scene().routes[0]!;
  const { x, y, z } = points[Math.floor(points.length / 2)]!;
  function onBridge() {
    const [plots, overview, address, , world, slots] = paint.mock.lastCall!;
    act(() => renderer.paint(plots, overview, address, { x, y, z, bearing: 1.2, tilt: 0.25 }, world, slots));
    expect(renderer.save()).toMatchObject({ x, z });
  }
  function atGate() {
    const pose = renderer.save()!;
    expect([...scene().sites.values()].some(({ gate }) => gate.x === pose.x && gate.z === pose.z)).toBe(true);
  }
  const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
  click('Free roam');
  onBridge();
  const crossing = renderer.save();
  const surface = screen.getByLabelText(/^Free roam through/);
  const frame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(41);
  const cancel = vi.spyOn(window, 'cancelAnimationFrame');
  fireEvent.keyDown(surface, { key: 'ArrowUp' });
  expect(frame).toHaveBeenCalled();
  view.rerender(panel(2));
  expect(cancel).toHaveBeenCalledWith(41);
  expect(renderer.save()).toEqual(crossing);
  frame.mockClear();
  fireEvent.keyDown(surface, { key: 'ArrowUp' });
  click('Walk forward');
  expect(renderer.save()).toEqual(crossing);
  await act(async () => reply({ ...graph, observedAt: 2 }));
  expect(frame).not.toHaveBeenCalled();
  expect(renderer.save()).toEqual(crossing);
  expect(scene().roads).toHaveLength(1);
  click('Turn right');
  expect(renderer.save()!.bearing).toBeGreaterThan(crossing!.bearing);

  view.rerender(panel(3));
  const replacement = { ...graph, generation: 'replacement' };
  await act(async () => reply(replacement));
  atGate();
  onBridge();
  view.rerender(panel(4));
  await act(async () => reply({ ...replacement, edges: graph.edges.map(edge => ({ ...edge, kind: 'calls' })) }));
  atGate();
  onBridge();
  view.rerender(panel(5));
  view.rerender(panel(6, false));
  await act(async () => reply(replacement));
  atGate();
  expect(scene().roads).toEqual([]);
});
