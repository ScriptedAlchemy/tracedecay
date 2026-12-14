import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Walk, type WalkBookmark } from './Walk.tsx';
import type { Plot } from './Repository.tsx';
import { worldMap } from './worldmap.ts';

const plots: Plot[] = ['src/a.ts', 'tests/b.ts', 'modules/c.ts'].map((path) => ({
  key: path,
  label: path,
  level: 0,
  entry: { path, folder: false, extension: '.ts', files: 1, changed: 0 },
}));
const snapshot = { checkoutId: 'fixture', head: null };
const world = worldMap(plots.map(plot => plot.entry!), snapshot, {
  ...snapshot, state: 'partial', generation: 'fixture', observedAt: 1,
  nodes: plots.map(plot => ({ id: plot.key, path: plot.key, kind: 'file' })),
  edges: [plots[0]!, plots[2]!].map(plot => ({ id: plot.key, source: plots[1]!.key,
    target: plot.key, kind: 'imports', authority: 'module_resolved' })),
  coverage: { filesListed: 3, filesIndexed: 3, unresolved: 0, truncated: false, limitations: [] },
});
function mount(walkable = true) {
  const frames = new Map<number, FrameRequestCallback>();
  let id = 0;
  const view = document.defaultView!;
  vi.spyOn(view, 'requestAnimationFrame').mockImplementation((callback) => {
    frames.set(++id, callback);
    return id;
  });
  vi.spyOn(view, 'cancelAnimationFrame').mockImplementation((key) => {
    frames.delete(key);
  });
  const step = (time: number) =>
    act(() => {
      const callbacks = [...frames.values()];
      frames.clear();
      callbacks.forEach((fn) => fn(time));
    });
  const graphics = {
    walk: () =>
      plots.filter(p => walkable && p.key !== plots[1]!.key).map((p) => ({
        path: p.key,
        near: 0.25,
        far: 0.75,
        length: 1,
        heading: 0,
        dx: 0,
        dz: 1,
        floor: () => 0,
      })),
    overview: vi.fn(),
    step: vi.fn(),
    paint: vi.fn(),
    focus: vi.fn(),
    turn: vi.fn(),
    cast: vi.fn(),
    close: vi.fn(),
  };
  const bookmark: WalkBookmark = {};
  const visit = vi.fn();
  const props = {
    graphics,
    plots,
    world,
    bookmark,
    visit,
    exit: vi.fn(),
    inspectable: true,
    residents: () => [],
    visitResident: vi.fn(),
  };
  const ui = render(
    <>
      <Walk {...props} />
      <input />
    </>,
  );
  const region = screen.getByRole('group', { name: 'Walk the repository' });
  return { ...ui, graphics, region, frames, bookmark, step, visit, props };
}
afterEach(() => {
  vi.restoreAllMocks();
});

it('releases the guided scene when every physical graph approach is withheld', () => {
  const { region, bookmark, graphics, frames, unmount } = mount(false);
  expect(region.dataset.zone).toBe('No walkable graph routes');
  expect(bookmark.pose).toBeUndefined();
  fireEvent.keyDown(region, { key: 'ArrowUp' });
  expect(frames.size).toBe(0);
  expect(graphics.overview).not.toHaveBeenCalled();
  unmount();
  expect(graphics.overview).toHaveBeenCalledOnce();
});

it('switches between the harbor and overlook without moving and returns to the street on arrow input', () => {
  const { region, bookmark, graphics, props } = mount();
  const start = bookmark.pose;
  const harbor = screen.getByRole('button', { name: 'Harbor' });
  const overlook = screen.getByRole('button', { name: 'Overlook' });
  fireEvent.click(harbor);
  expect(harbor.getAttribute('aria-pressed')).toBe('true');
  expect(graphics.step).toHaveBeenLastCalledWith(start, 0, { view: 'harbor', yaw: 0, pitch: 0 });
  fireEvent.click(overlook);
  expect(bookmark.look?.view).toBe('overlook');
  expect(bookmark.pose).toBe(start);
  fireEvent.click(overlook);
  expect(bookmark.look).toBeUndefined();
  fireEvent.click(harbor);
  fireEvent.keyDown(region, { key: 'ArrowUp' });
  fireEvent.keyUp(region, { key: 'ArrowUp' });
  expect(harbor.getAttribute('aria-pressed')).toBe('false');
  expect(bookmark.pose!.distance).toBeGreaterThan(0);
  fireEvent.click(screen.getByRole('button', { name: 'Islands' }));
  expect(screen.queryByRole('group', { name: 'Viewpoints' })).toBeNull();
  fireEvent.keyDown(region, { key: 'Escape' });
  expect(props.exit).toHaveBeenCalledWith(start!.path);
});

it('clears the viewpoint handler when refreshed graph routes become unavailable', () => {
  const { region, bookmark, graphics, frames, props, rerender } = mount();
  fireEvent.click(screen.getByRole('button', { name: 'Harbor' }));
  expect(bookmark.look?.view).toBe('harbor');
  rerender(<Walk {...props} graphics={{ ...graphics, walk: () => [] }} />);
  const rendered = graphics.step.mock.calls.length;
  fireEvent.click(screen.getByRole('button', { name: 'Harbor' }));
  fireEvent.keyDown(region, { key: 'ArrowUp' });
  expect(region.dataset.zone).toBe('No walkable graph routes');
  expect(bookmark.look).toBeUndefined();
  expect(bookmark.pose).toBeUndefined();
  expect(graphics.step).toHaveBeenCalledTimes(rendered);
  expect(frames.size).toBe(0);
});

it('leaves letter keys and shortcuts alone and stops immediately when the walker loses focus', () => {
  const { region, frames, bookmark, step } = mount();
  for (const key of 'wasdWASD') expect(fireEvent.keyDown(region, { key })).toBe(true);
  expect(fireEvent.keyDown(region, { key: 'ArrowLeft', metaKey: true })).toBe(true);
  expect(frames.size).toBe(0);
  expect(fireEvent.keyDown(region, { key: 'ArrowUp' })).toBe(false);
  const first = bookmark.pose!.distance;
  step(0);
  step(performance.now() + 50);
  expect(bookmark.pose!.distance).toBeGreaterThan(first);
  act(() => screen.getByRole('textbox').focus());
  expect(region.textContent).toContain('Walk paused');
  const last = bookmark.pose;
  expect(frames.size).toBe(0);
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'ArrowUp' });
  step(performance.now() + 500);
  expect(bookmark.pose).toEqual(last);
});

it('uses arrow keys to choose a road, walks to its gate and preserves the step through refresh', () => {
  const { region, bookmark, step, visit, props, rerender, unmount, frames } = mount();
  const first = bookmark.pose!.path;
  fireEvent.keyDown(region, { key: 'ArrowRight' });
  const other = bookmark.pose!.path;
  expect(first).not.toEqual(other);
  fireEvent.keyDown(region, { key: 'ArrowUp' });
  const start = performance.now();
  for (let i = 1; i <= 80; i++) step(start + i * 80);
  fireEvent.keyUp(region, { key: 'ArrowUp' });
  expect(region.dataset.zone).toBe('Gate');
  expect(frames.size).toBe(0);
  fireEvent.keyDown(region, { key: 'Enter' });
  expect(visit).toHaveBeenCalledWith(plots.find((p) => p.key === other));
  const saved = bookmark.pose;
  rerender(
    <>
      <Walk {...props} plots={[...plots].reverse()} />
      <input />
    </>,
  );
  expect(bookmark.pose).toEqual(saved);
  fireEvent.keyDown(region, { key: 'ArrowDown' });
  expect(frames.size).toBe(1);
  unmount();
  expect(frames.size).toBe(0);
});

it('keeps a held arrow moving on a refreshed road without switching to the overview', () => {
  const { region, graphics, bookmark, step, props, rerender } = mount();
  fireEvent.keyDown(region, { key: 'ArrowUp' });
  const start = bookmark.pose!.distance;
  rerender(<><Walk {...props} plots={[...plots].reverse()} /><input /></>);
  step(performance.now() + 60);
  expect(bookmark.pose!.distance).toBeGreaterThan(start);
  expect(graphics.overview).not.toHaveBeenCalled();
  fireEvent.keyUp(region, { key: 'ArrowUp' });
});

it('keeps street and island distances separate and returns to the selected map address', () => {
  const { bookmark, region, props } = mount();
  expect(region.dataset.islands).toBe('false');
  fireEvent.keyDown(region, { key: 'ArrowRight' });
  fireEvent.keyDown(region, { key: 'ArrowUp' });
  fireEvent.keyUp(region, { key: 'ArrowUp' });
  expect(bookmark.pose!.distance).toBeGreaterThan(0);
  const path = bookmark.pose!.path;
  const islands = screen.getByRole('button', { name: 'Islands' });
  act(() => islands.focus());
  fireEvent.click(islands);
  expect(region.dataset.islands).toBe('true');
  expect(bookmark.pose).toEqual({ path, distance: 0, side: 0, facing: 1 });
  expect(document.activeElement).toBe(region);
  fireEvent.click(screen.getByRole('button', { name: 'Street' }));
  expect(region.dataset.islands).toBe('false');
  fireEvent.keyDown(region, { key: 'm', metaKey: true });
  expect(props.exit).not.toHaveBeenCalled();
  fireEvent.keyDown(region, { key: 'm' });
  expect(props.exit).toHaveBeenCalledWith(path);
});

it('orbits only with a captured drag and recentres at a new destination', () => {
  const { bookmark, region, props, rerender } = mount();
  region.setPointerCapture = vi.fn();
  const pose = bookmark.pose;
  function pointer(type: string, x: number) {
    const event = new MouseEvent(type, { clientX: x, clientY: 40, bubbles: true });
    Object.defineProperty(event, 'pointerId', { value: 3 });
    fireEvent(region, event);
  }
  pointer('pointermove', 200);
  expect(bookmark.look).toBeUndefined();
  pointer('pointerdown', 200);
  pointer('pointermove', 150);
  pointer('lostpointercapture', 150);
  const look = bookmark.look;
  expect(look?.yaw).toBeGreaterThan(0);
  pointer('pointermove', 90);
  rerender(<Walk {...props} plots={[...plots].reverse()} />);
  expect(bookmark.pose).toEqual(pose);
  expect(bookmark.look).toEqual(look);
  fireEvent.keyDown(screen.getByRole('group', { name: 'Walk the repository' }), { key: 'ArrowLeft' });
  expect(bookmark.look).toBeUndefined();
});

it('opens the character’s own agent details and retires the label when the thread leaves', () => {
  const { rerender, props, graphics } = mount();
  const visitResident = vi.fn();
  const resident = (threadId: string) => ({
    actor: {
      id: JSON.stringify(['thread', threadId]), threadId, name: 'Scout', provider: 'test',
      link: 'root' as const, parentId: null, status: null, startedAt: null, endedAt: null,
    },
    active: [], place: 0, requests: 0,
  });
  const current = resident('current');
  const shop = resident('shop');
  const gate = resident('gate');
  const residents = (plot: Plot) => plot === plots[1] ? [shop] : [gate];
  rerender(<Walk {...props} traveller={current} residents={residents} visitResident={visitResident} />);
  for (const [role, person] of [['traveller', current], ['fox', shop], ['gate', gate]] as const) {
    fireEvent.click(screen.getByRole('button', { name: new RegExp(role + ' · ' + person.actor.threadId) }));
    expect(visitResident).toHaveBeenLastCalledWith(person.actor.id);
  }
  expect(screen.queryByRole('button', { name: /rabbit/ })).toBeNull();
  rerender(<Walk {...props} />);
  expect(screen.queryByRole('button', { name: /Visit Scout/ })).toBeNull();
  expect(graphics.cast).toHaveBeenLastCalledWith([], undefined);
});
