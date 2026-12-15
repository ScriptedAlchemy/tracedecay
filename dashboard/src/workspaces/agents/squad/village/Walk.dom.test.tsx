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
const graph = (origin: Plot) => worldMap(plots.map(plot => plot.entry!), snapshot, {
  ...snapshot, state: 'partial', generation: 'fixture', observedAt: 1,
  nodes: plots.map(plot => ({ id: plot.key, path: plot.key, kind: 'file' })),
  edges: plots.filter(plot => plot !== origin).map(plot => ({ id: plot.key, source: origin.key,
    target: plot.key, kind: 'imports', authority: 'module_resolved' })),
  coverage: { filesListed: 3, filesIndexed: 3, unresolved: 0, truncated: false, limitations: [] },
});
const world = graph(plots[1]!);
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
        position: () => ({ yaw: Math.PI }),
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

it('withdraws guided travel when the origin plot or its address disappears', () => {
  const { props, bookmark, rerender, region, frames } = mount();
  fireEvent.keyDown(region, { key: 'ArrowUp' });
  for (const change of [
    { plots: plots.filter(plot => plot !== plots[1]) },
    { places: () => new Map([[plots[0]!.key, 0]]) },
    { plots: plots.map(plot => plot !== plots[1] ? plot : { ...plot, entry: { ...plot.entry!, files: 0 } }) },
  ]) {
    rerender(<><Walk {...props} {...change} /><input /></>);
    expect(region.dataset.zone).toBe('No walkable graph routes');
    expect(bookmark.pose).toBeUndefined();
    expect(frames.size).toBe(0);
  }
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
  rerender(<><Walk {...props} inspectable={false} /><input /></>);
  expect(screen.getByRole('status').textContent).toContain('Inspect files in a thread workspace');
  expect(screen.queryByRole('button', { name: 'Inspect file' })).toBeNull();
  fireEvent.keyDown(region, { key: 'Enter' });
  expect(visit).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(region, { key: 'ArrowDown' });
  expect(frames.size).toBe(1);
  unmount();
  expect(frames.size).toBe(0);
});

it('keeps the same fraction of the bridge crossed when both ends move', () => {
  const { props, bookmark, step, region, rerender } = mount();
  fireEvent.keyDown(region, { key: 'ArrowUp' });
  const now = performance.now();
  for (let i = 1; i <= 18; i++) step(now + i * 80);
  fireEvent.keyUp(region, { key: 'ArrowUp' });
  expect(region.dataset.zone).toBe('Bridge');
  const fraction = (bookmark.pose!.distance - 0.25) / 0.5;
  const walk = () => props.graphics.walk().map(r => ({ ...r, near: 0.5, far: 0.8 }));
  rerender(<><Walk {...props} graphics={{ ...props.graphics, walk }} /><input /></>);
  expect(region.dataset.zone).toBe('Bridge');
  expect(bookmark.pose!.distance).toBeCloseTo(0.5 + fraction * 0.3);
});

it('discards travel and viewpoint when a different origin leads to the same destination', () => {
  const { props, bookmark, region, rerender } = mount();
  fireEvent.keyDown(region, { key: 'ArrowUp' });
  fireEvent.click(screen.getByRole('button', { name: 'Harbor' }));
  const path = bookmark.pose!.path;
  expect(bookmark.pose!.distance).toBeGreaterThan(0);
  const other = plots.find(plot => plot !== plots[1] && plot.key !== path)!;
  rerender(<><Walk {...props} world={graph(other)} /><input /></>);
  expect(bookmark.pose).toEqual({ path, distance: 0, side: 0, facing: 1 });
  expect(bookmark.look).toBeUndefined();
});

it('keeps position but releases input on a new generation, and resets on a replacement edge', () => {
  const { props, bookmark, region, frames, rerender } = mount();
  fireEvent.keyDown(region, { key: 'ArrowUp' });
  const start = bookmark.pose;
  const next = { ...world, generation: 'next', routes: world.routes.map(route => ({
    ...route, edges: route.edges.map(edge => ({ ...edge, id: 'new-' + edge.id })),
  })) };
  rerender(<><Walk {...props} world={next} /><input /></>);
  expect(bookmark.pose).toEqual(start);
  expect(frames.size).toBe(0);
  fireEvent.keyUp(region, { key: 'ArrowUp' });
  fireEvent.keyDown(region, { key: 'ArrowUp' });
  expect(frames.size).toBe(1);
  const routes = next.routes.map(route => ({ ...route, edges: route.edges.map(edge => ({ ...edge, kind: 'calls' })) }));
  rerender(<><Walk {...props} world={{ ...next, routes }} /><input /></>);
  expect(bookmark.pose!.distance).toBe(0);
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

it('returns to the selected map address from the guided street', () => {
  const { bookmark, region, props } = mount();
  expect(screen.queryByRole('button', { name: /^(Islands|Street)$/ })).toBeNull();
  fireEvent.keyDown(region, { key: 'ArrowRight' });
  fireEvent.keyDown(region, { key: 'ArrowUp' });
  fireEvent.keyUp(region, { key: 'ArrowUp' });
  expect(bookmark.pose!.distance).toBeGreaterThan(0);
  const path = bookmark.pose!.path;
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

function holdControl(name: string) {
  const button = screen.getByRole('button', { name });
  button.setPointerCapture = vi.fn();
  return (type: string, pointerId: number) => {
    const event = new MouseEvent(type, { bubbles: true, button: 0 });
    Object.defineProperty(event, 'pointerId', { value: pointerId });
    fireEvent(button, event);
  };
}

it('keeps the keyboard hold when a pointer releases during verification of the chosen road', () => {
  const { region, bookmark, props, rerender, step, frames } = mount();
  const pointer = holdControl('Walk forward');
  fireEvent.keyDown(region, { key: 'ArrowRight' });
  const path = bookmark.pose!.path;
  fireEvent.keyDown(region, { key: 'ArrowRight', repeat: true });
  fireEvent.keyUp(region, { key: 'ArrowRight' });
  fireEvent.keyDown(region, { key: 'ArrowUp' });
  const distance = bookmark.pose!.distance;
  pointer('pointerdown', 1);
  expect(bookmark.pose!.distance).toBe(distance);
  expect(frames.size).toBe(1);
  const [previousFrame] = frames.values();
  rerender(<><Walk {...props} checking /><input /></>);
  act(() => previousFrame!(performance.now() + 50));
  expect(bookmark.pose!.distance).toBe(distance);
  expect(frames.size).toBe(0);
  pointer('pointerup', 1);
  pointer('lostpointercapture', 1);
  rerender(<><Walk {...props} plots={[...plots]} /><input /></>);
  expect(document.activeElement).toBe(region);
  expect(frames.size).toBe(1);
  step(performance.now() + 50);
  expect(bookmark.pose).toMatchObject({ path, side: 0 });
  expect(bookmark.pose!.distance).toBeGreaterThan(distance);
  fireEvent.keyUp(region, { key: 'ArrowUp' });
  expect(frames.size).toBe(0);
});

it('releases only the matching pointer and ignores duplicate releases after cancellation', () => {
  const { region, frames, step, bookmark, graphics } = mount();
  const pointer = holdControl('Walk forward');
  pointer('pointerdown', 1);
  pointer('pointerdown', 2);
  const distance = bookmark.pose!.distance;
  pointer('pointerup', 1);
  pointer('lostpointercapture', 1);
  fireEvent.keyUp(region, { key: 'ArrowUp' });
  expect(frames.size).toBe(1);
  step(performance.now() + 50);
  expect(bookmark.pose!.distance).toBeGreaterThan(distance);
  pointer('pointercancel', 2);
  expect(frames.size).toBe(0);
  graphics.step.mockClear();
  pointer('lostpointercapture', 2);
  expect(graphics.step).not.toHaveBeenCalled();
});

it('does not resume a pointer released during verification or restart on an unrelated release', () => {
  const { region, props, rerender, frames, step } = mount();
  const pointer = holdControl('Walk forward');
  pointer('pointerdown', 7);
  rerender(<><Walk {...props} checking /><input /></>);
  pointer('pointerup', 7);
  rerender(<><Walk {...props} /><input /></>);
  expect(frames.size).toBe(0);
  fireEvent.keyDown(region, { key: 'ArrowDown' });
  const now = performance.now();
  step(now + 50);
  step(now + 100);
  expect(region.dataset.zone).toBe('Graph junction');
  expect(frames.size).toBe(0);
  pointer('lostpointercapture', 7);
  expect(frames.size).toBe(0);
});

it('holds a focused movement button through repeat and independent pointer and click input', () => {
  const { frames, bookmark, step } = mount();
  const button = screen.getByRole('button', { name: 'Walk forward' });
  const pointer = holdControl('Walk forward');
  act(() => button.focus());
  expect(fireEvent.keyDown(button, { key: 'Enter' })).toBe(false);
  const distance = bookmark.pose!.distance;
  expect(distance).toBeGreaterThan(0);
  fireEvent.keyDown(button, { key: 'Enter', repeat: true });
  pointer('pointerdown', 5);
  pointer('lostpointercapture', 5);
  fireEvent.click(button, { detail: 0 });
  expect(document.activeElement).toBe(button);
  expect(bookmark.pose!.distance).toBe(distance);
  expect(frames.size).toBe(1);
  step(performance.now() + 50);
  expect(bookmark.pose!.distance).toBeGreaterThan(distance);
  fireEvent.keyUp(button, { key: 'Enter' });
  expect(frames.size).toBe(0);
});

it('turns a tap and an accessibility click into visible individual steps without an animation hold', () => {
  const { bookmark, frames } = mount();
  const button = screen.getByRole('button', { name: 'Walk forward' });
  const pointer = holdControl('Walk forward');
  act(() => button.blur());
  fireEvent.click(button, { detail: 0 });
  const first = bookmark.pose!.distance;
  expect(first).toBeGreaterThan(.014);
  pointer('pointerdown', 2);
  pointer('pointerup', 2);
  fireEvent.click(button, { detail: 1 });
  expect(bookmark.pose!.distance).toBeCloseTo(first * 2);
  expect(frames.size).toBe(0);
});
