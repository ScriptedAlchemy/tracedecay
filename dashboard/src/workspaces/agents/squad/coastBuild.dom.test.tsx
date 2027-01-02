import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SquadView } from './SquadView.tsx';
import type { ProjectWork, RepositorySurvey, Squad } from './model.ts';
import { districtRoute, type DistrictSite } from './village/coastalDistrict.ts';
import { addresses, coastalRoute } from './village/coastalRoutes.ts';
import './village/CoastalWalk.tsx';

// The coast takes `limit` steps to build. `crowded` counts steps that shared a task with the one before.
const build = vi.hoisted(() => ({ steps: 0, crowded: 0, busy: false, retired: 0, scenes: 0, limit: 0, look: undefined as unknown,
  present: undefined as (() => void) | undefined, relabels: 0 }));
vi.mock('./village/world.ts', () => ({ mountWorld: () => ({
  update() {}, reset() {}, presence() {}, visit() {}, close() {}, wake() {}, seed: 1, software: false, raised: false,
  streets: () => ({ seed: 1, renderer: {}, wake() {}, release() {} }), viewpoint: () => ({ x: 0, y: 0, z: 0, width: 10 }),
}) }));
vi.mock('./village/coastalScene.ts', () => ({
  *raiseCoast() {
    let done = false;
    try {
      while (build.steps < build.limit) {
        build.steps++;
        if (build.busy) build.crowded++;
        build.busy = true;
        // Microtasks run once the task's own code has finished.
        queueMicrotask(() => { build.busy = false; });
        yield;
      }
      done = true;
      return { dispose() {} };
    } finally {
      if (!done) build.retired++;
    }
  },
  coastalScene(...args: unknown[]) {
    build.scenes++;
    build.present = args[5] as () => void;
    return { updateDistrict: (sites: DistrictSite[]) => [...addresses.map(coastalRoute), ...sites.map(districtRoute)],
      room() {}, position(...pose: unknown[]) { build.look = pose[2]; }, explore() {}, cast() {}, signs() {}, attend() {}, moor: () => false, close() {}, relabel() { build.relabels++; }, resized: () => false, render: () => false };
  },
}));

const frames = new Map<number, FrameRequestCallback>();
let frameId = 0;
beforeEach(() => {
  Object.assign(build, { steps: 0, crowded: 0, busy: false, retired: 0, scenes: 0, limit: Infinity, look: undefined, present: undefined, relabels: 0 });
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => { frames.set(++frameId, callback); return frameId; });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => { frames.delete(id); });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); frames.clear(); });

const model = (scope = 'one'): Squad => ({ scope, actors: [], requests: [], operations: [],
  coverage: { actors: 'complete', operations: 'complete', requests: 'complete', stale: false, reasons: [] } });
const survey: RepositorySurvey = { checkoutId: 'p', branch: 'main', head: 'h', baseline: null, shallow: false, count: 1, total: 1,
  partial: false, observedAt: 1, tips: [], changes: [], largest: [],
  entries: [{ path: 'a.ts', folder: false, files: 1, changed: 0, extension: '.ts' }] };
const work: ProjectWork = { startOnFoot: true, readMap: async () => survey, readIssues: vi.fn() };
const view = (scope?: string) => <SquadView model={model(scope)} selectedId={null} onSelect={vi.fn()} projectWork={work} />;
const wait = (ms: number) => act(() => new Promise<void>(resolve => { setTimeout(resolve, ms); }));

function runFrames(count: number) {
  const now = performance.now();
  act(() => {
    for (let i = 0; i < count; i++) {
      const pending = [...frames.values()];
      frames.clear();
      pending.forEach(callback => callback(now + 50 * i));
    }
  });
}

async function halfBuilt() {
  const page = render(view());
  const walk = await screen.findByRole('group', { name: 'Walk Bramblewick' });
  await waitFor(() => expect(within(walk).queryByRole('option', { name: 'a.ts' })).not.toBeNull(), { container: walk });
  await vi.waitFor(() => expect(build.steps).toBeGreaterThan(2));
  walk.focus();
  return { page, walk };
}

it('builds one step per task and retires a half-built coast once when the walk closes', async () => {
  const { page } = await halfBuilt();
  await vi.waitFor(() => expect(build.steps).toBeGreaterThan(10));
  expect(build.crowded).toBe(0);
  page.unmount();
  const { steps } = build;
  await wait(60);
  expect(build).toMatchObject({ steps, retired: 1, scenes: 0 });
});

it('goes on with the same build when the project changes', async () => {
  const { page } = await halfBuilt();
  const { steps } = build;
  page.rerender(view('two'));
  await wait(120);
  expect(build.retired).toBe(0);
  expect(build.steps).toBeGreaterThan(steps);
});

it('holds the walker until the coast stands and keeps nothing pressed before that', async () => {
  const { walk } = await halfBuilt();
  const button = (name: string) => within(walk).getByRole('button', { name });
  expect(screen.getByText('Opening streets…')).toBeTruthy();
  fireEvent.keyDown(walk, { key: 'ArrowUp' });
  const forward = button('Walk forward');
  forward.setPointerCapture = vi.fn();
  fireEvent.pointerDown(forward, { pointerId: 3, pointerType: 'touch', isPrimary: true, button: 0 });
  for (const name of ['Go to gate', 'Free walk', 'Harbor']) fireEvent.click(button(name));
  const footpath = within(walk).getByRole('combobox', { name: 'Village footpath' }) as HTMLSelectElement;
  const road = footpath.value;
  fireEvent.change(footpath, { target: { value: JSON.stringify(['path', 'p', 'a.ts']) } });
  const drag = () => {
    fireEvent.pointerDown(walk, { pointerId: 5, button: 0, clientX: 300, clientY: 200 });
    fireEvent.pointerMove(walk, { pointerId: 5, clientX: 200, clientY: 200 });
    fireEvent.pointerUp(walk, { pointerId: 5 });
  };
  walk.setPointerCapture = vi.fn();
  drag();
  runFrames(400);
  expect(walk.getAttribute('aria-disabled')).toBe('true');
  expect(walk.dataset.zone).toBe('Market square');
  build.limit = build.steps;
  await vi.waitFor(() => expect(build.scenes).toBe(1));
  await vi.waitFor(() => expect(walk.getAttribute('aria-disabled')).toBeNull());
  // The canvas stays blank until its first frame.
  expect(screen.getByText('Opening streets…')).toBeTruthy();
  act(() => build.present!());
  expect(screen.queryByText('Opening streets…')).toBeNull();
  expect(footpath.value).toBe(road);
  // Both presses are still held.
  runFrames(400);
  expect(build.look).toBeUndefined();
  expect(walk.dataset.zone).toBe('Market square');
  expect(button('Harbor').getAttribute('aria-pressed')).toBe('false');
  fireEvent.keyUp(walk, { key: 'ArrowUp' });
  fireEvent.pointerUp(forward, { pointerId: 3, pointerType: 'touch' });
  fireEvent.keyDown(walk, { key: 'ArrowUp' });
  runFrames(400);
  expect(walk.dataset.zone).toBe('Gate');
  drag();
  runFrames(5);
  expect(build.look).toBeDefined();
});

it('still leaves for the map while the coast is being built', async () => {
  const { walk } = await halfBuilt();
  fireEvent.click(within(walk).getByRole('button', { name: 'Map overview' }));
  expect(screen.queryByRole('group', { name: 'Walk Bramblewick' })).toBeNull();
  expect(screen.queryByText('Opening streets…')).toBeNull();
});

it('places the names again when a file card opens or grows while the street stands still', async () => {
  const observers = new Map<ResizeObserverCallback, Set<Element>>();
  vi.stubGlobal('ResizeObserver', class {
    seen = new Set<Element>();
    constructor(callback: ResizeObserverCallback) { observers.set(callback, this.seen); }
    observe(target: Element) { this.seen.add(target); }
    unobserve(target: Element) { this.seen.delete(target); }
    disconnect() { this.seen.clear(); }
  });
  const { walk } = await halfBuilt();
  build.limit = build.steps;
  await vi.waitFor(() => expect(walk.getAttribute('aria-disabled')).toBeNull());
  const watching = () => [...observers].find(([, seen]) => [...seen].some(part => part.matches('.td-coast-card')));
  expect(watching()).toBeUndefined();
  fireEvent.click(within(walk).getByRole('button', { name: 'Go to gate' }));
  runFrames(400);
  await vi.waitFor(() => expect(watching()).toBeDefined());
  const before = build.relabels;
  act(() => watching()![0]([], {} as ResizeObserver));
  expect(build.relabels).toBe(before + 1);
});
