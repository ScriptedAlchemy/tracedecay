import { act, fireEvent, render, screen } from '@testing-library/react';
import { PerspectiveCamera } from 'three';
import { afterEach, expect, it, vi } from 'vitest';
import type { ProjectTravel } from '../model.ts';
import { useRegionWalk } from './RegionWalk.tsx';
import { frameRoute } from './coastalScene.ts';
import { GuidedWalk, type WalkBookmark } from './Walk.tsx';
import type { Plot } from './useSurvey.ts';
import { districtPlaces, districtRoute, regionStreet, surveySize } from './coastalDistrict.ts';
import { landTable } from './landTable.testHelper.ts';
import { warningsByPlot, worldMap } from './worldmap.ts';

const entries = ['src/a.ts', 'tests/b.ts', 'modules/c.ts'].map(path => ({
  path, folder: false, extension: '.ts', files: 1, changed: 0,
}));
const census = { entries, checkoutId: 'fixture', total: entries.length, largest: [] };
const sites = districtPlaces([], census);
const plots: Plot[] = sites.map(({ key, label, entry }) => ({ key, label, ...(entry && { entry }) }));
const streets = () => sites.map(districtRoute);

function mount(start = streets) {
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
  const graphics = { release: vi.fn(), step: vi.fn(() => 0), cast: vi.fn() };
  const bookmark: WalkBookmark = {};
  const visit = vi.fn();
  const props = {
    graphics, plots, start, bookmark, visit,
    exit: vi.fn(),
    inspectable: true,
    residents: () => [],
    visitResident: vi.fn(),
    boats: [],
    review: {
      enabled: false, available: false, pending: false, graph: undefined,
      plots: warningsByPlot(entries, undefined), toggle: vi.fn(),
    },
    village: {
      workspace: false, projects: false, shop: [], harbor: null,
      graph: worldMap(entries, undefined, undefined),
      symbols: () => null, gate: () => null, guide: () => undefined, arrive: vi.fn(),
    },
  };
  const ui = render(
    <>
      <GuidedWalk {...props} />
      <input />
    </>,
  );
  const region = screen.getByRole('group', { name: 'Walk Bramblewick' });
  return { ...ui, graphics, region, frames, bookmark, step, visit, props };
}
afterEach(() => {
  vi.restoreAllMocks();
});

it('releases the scene on unmount even when no footpaths were available', () => {
  const { region, bookmark, graphics, frames, unmount } = mount(() => []);
  expect(region.dataset.zone).toBe('No footpaths available');
  expect(bookmark.pose).toBeUndefined();
  fireEvent.keyDown(region, { key: 'ArrowUp' });
  expect(frames.size).toBe(0);
  expect(graphics.release).not.toHaveBeenCalled();
  unmount();
  expect(graphics.release).toHaveBeenCalledOnce();
});

it('shows code warnings for the entry at the footpath and gate, then clears them on refresh', () => {
  const { props, rerender } = mount();
  const path = entries[0]!.path;
  const review = { ...props.review, enabled: true, plots: warningsByPlot(entries, {
    candidates: [{ id: 'fn', path, name: 'helper', startLine: 3 }],
    unmounted: [{ path, manifest: 'package.json', ecosystem: 'npm', package: 'app' }],
    limited: false,
  }) };
  rerender(<GuidedWalk {...props} review={review} />);
  const label = '⚠ ' + path + ' · 1 unused candidate · 1 unmounted file';
  expect(screen.getByRole('option', { name: label })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Go to gate' }));
  expect(screen.getByRole('status').textContent).toContain(label);
  rerender(<GuidedWalk {...props} />);
  expect(screen.getByRole('status').textContent).not.toContain('⚠');
});

it('switches between the harbor and overlook without moving and returns to the street on arrow input', () => {
  const { region, bookmark, graphics, props } = mount();
  const start = bookmark.pose;
  const harbor = screen.getByRole('button', { name: 'Harbor' });
  const overlook = screen.getByRole('button', { name: 'Overlook' });
  fireEvent.click(harbor);
  expect(harbor.getAttribute('aria-pressed')).toBe('true');
  expect(graphics.step).toHaveBeenLastCalledWith(start, 0, { view: 'harbor', yaw: 0, pitch: 0 }, false);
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
  expect(props.exit).toHaveBeenCalledOnce();
});

it('finishes the last project step before key-up and holds that address through Overlook', async () => {
  const { props, bookmark, step, rerender, frames } = mount();
  const project = { id: 'harbor', label: 'Harbor', group: 'Team' };
  const gate = districtPlaces([project])[0]!;
  const charts = { path: 'charts', folder: true, files: 3, changed: 0, extension: '' };
  const road = districtRoute(regionStreet(project, 'harbor-tree', [charts], landTable([project.id]), 0)[0]!);
  const visit = vi.fn();
  const travel: ProjectTravel = {
    currentId: 'orchard', places: [project], title: 'Projects', picker: null, visit,
    readRegion: async () => ({
      checkoutId: 'harbor-tree', head: 'tip', branch: 'main', baseline: null, shallow: false,
      count: 1, total: 1, partial: false, observedAt: 1, changes: [], tips: [], largest: [],
      entries: [charts],
    }),
  };
  function Crossing() {
    const region = useRegionWalk('orchard', travel);
    const plots = [gate, ...region.sites];
    return <GuidedWalk {...props} plots={plots} start={() => plots.map(districtRoute)}
      village={{ ...props.village, region, enterRegion: key => key === gate.key ? { project, directory: '' } : undefined,
        gate: key => region.sites[0]?.key === key && region.gate(region.sites[0]) }} />;
  }
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    rerender(<Crossing />);
    const walk = screen.getByRole('group', { name: 'Walk Bramblewick' });
    fireEvent.click(screen.getByRole('button', { name: 'Go to gate' }));
    fireEvent.keyDown(walk, { key: 'ArrowUp' });
    await act(async () => { await vi.advanceTimersByTimeAsync(650); });
    // The gate stands on the shore of the project's own band, so the walk
    // there takes as long as its distance requires. Find the first frame at
    // the door; the next frame still advances the walker. Key-up follows the
    // arrival controls.
    const address = road.path;
    let base = 100;
    for (; base <= 30_000 && !(walk.dataset.road === address && walk.dataset.zone === 'Gate'); base += 100) step(base + .2);
    base -= 100;
    expect(walk.dataset.road).toBe(address);
    expect(walk.dataset.zone).toBe('Gate');
    expect(walk.dataset.follow).toBe('walking');
    expect(screen.queryByRole('region', { name: 'Project street' })).toBeNull();
    const approaching = bookmark.pose!;
    // The walker finishes its last step within a few frames of the threshold.
    for (let frame = 0; frame < 4 && !screen.queryByRole('region', { name: 'Project street' }); frame++) {
      base += 100;
      step(base + .2);
    }
    expect(screen.getByRole('region', { name: 'Project street' })).toBeTruthy();
    fireEvent.keyUp(walk, { key: 'ArrowUp' });
    const stopped = bookmark.pose!;
    expect(stopped).toEqual({ path: address, distance: road.length, side: 0, facing: 1 });
    expect(stopped.distance).toBeGreaterThan(approaching.distance);
    expect(walk.dataset.follow).toBeUndefined();
    expect(frames.size).toBe(0);
    const camera = new PerspectiveCamera();
    const pose = () => {
      expect(props.graphics.step).toHaveBeenLastCalledWith(stopped, 0, bookmark.look, false);
      const { at, facing } = frameRoute(camera, road, stopped, bookmark.look);
      return { at, facing };
    };
    const before = pose();
    expect(road.position(approaching).at.z).toBeGreaterThan(before.at.z);
    const eye = camera.position.clone();
    const overlook = screen.getByRole('button', { name: 'Overlook' });
    for (const raised of [true, false]) {
      fireEvent.click(overlook);
      step(base + (raised ? 200 : 300));
      expect(walk.dataset.road).toBe(address);
      expect(bookmark.pose).toEqual(stopped);
      expect(pose()).toEqual(before);
      if (raised) expect(camera.position.y).toBeGreaterThan(eye.y);
      else expect(camera.position).toEqual(eye);
    }
    fireEvent.click(screen.getByRole('button', { name: 'Walk back to gate' }));
    for (let time = base + 350; time <= base + 11_000; time += 100) step(time);
    expect(walk.dataset.road).toBe(gate.key);
    expect(walk.dataset.follow).toBeUndefined();
    expect(bookmark.pose!.distance).toBe(districtRoute(gate).length);
    expect(visit).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('ignores a held Escape that reaches the walk after an inner panel closed', () => {
  const { region, props } = mount();
  region.focus();
  fireEvent.keyDown(region, { key: 'Escape', repeat: true });
  expect(props.exit).not.toHaveBeenCalled();
  fireEvent.keyDown(region, { key: 'Escape' });
  expect(props.exit).toHaveBeenCalledOnce();
});

it('clears the viewpoint handler when refreshed streets become unavailable', () => {
  const { region, bookmark, graphics, frames, props, rerender } = mount();
  fireEvent.click(screen.getByRole('button', { name: 'Harbor' }));
  expect(bookmark.look?.view).toBe('harbor');
  rerender(<GuidedWalk {...props} start={() => []} />);
  const rendered = graphics.step.mock.calls.length;
  fireEvent.click(screen.getByRole('button', { name: 'Harbor' }));
  fireEvent.keyDown(region, { key: 'ArrowUp' });
  expect(region.dataset.zone).toBe('No footpaths available');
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

it('releases a held arrow when an embedded field gets focus and leaves its editing keys alone', () => {
  const { props, rerender, region, frames, bookmark } = mount();
  const village = { ...props.village, requests: <input aria-label="Search projects" /> };
  rerender(<GuidedWalk {...props} village={village} />);
  fireEvent.keyDown(region, { key: 'ArrowUp' });
  expect(frames.size).toBe(1);
  const field = screen.getByRole('textbox', { name: 'Search projects' });
  act(() => field.focus());
  expect(frames.size).toBe(0);
  const before = bookmark.pose;
  for (const key of ['ArrowDown', 'ArrowLeft', 'm', 'Escape']) expect(fireEvent.keyDown(field, { key })).toBe(true);
  expect(document.activeElement).toBe(field);
  expect(bookmark.pose).toBe(before);
  expect(props.exit).not.toHaveBeenCalled();
});

it('keeps a held key moving through slow paints without replaying a long stall', () => {
  const { region, step, bookmark, graphics } = mount();
  vi.spyOn(window.performance, 'now').mockReturnValue(1000);
  fireEvent.keyDown(region, { key: 'ArrowUp' });
  const first = bookmark.pose!.distance;
  graphics.step.mockClear();
  step(1240);
  expect(bookmark.pose!.distance - first).toBeCloseTo(0.235 * 0.24, 6);
  expect(graphics.step).toHaveBeenCalledOnce();
  const beforeStall = bookmark.pose!.distance;
  step(6240);
  expect(bookmark.pose!.distance - beforeStall).toBeCloseTo(0.235 * 0.32, 6);
  fireEvent.keyUp(region, { key: 'ArrowUp' });
  const stopped = bookmark.pose;
  step(7000);
  expect(bookmark.pose).toBe(stopped);
});

it('stops a held key when Command goes down, since macOS never reports its release', () => {
  const { region, frames, step, bookmark } = mount();
  fireEvent.keyDown(region, { key: 'ArrowUp' });
  expect(frames.size).toBe(1);
  fireEvent.keyDown(region, { key: 'Meta', metaKey: true });
  fireEvent.keyUp(region, { key: 'Meta' });
  const stopped = bookmark.pose;
  step(performance.now() + 500);
  expect(bookmark.pose).toBe(stopped);
  fireEvent.keyDown(region, { key: 'ArrowUp' });
  step(performance.now() + 600);
  step(performance.now() + 700);
  expect(bookmark.pose).not.toBe(stopped);
});

it('uses arrow keys to choose a road, walks to its gate and preserves the step through refresh', () => {
  const { region, bookmark, step, visit, props, rerender, unmount, frames } = mount();
  const first = bookmark.pose!.path;
  fireEvent.keyDown(region, { key: 'ArrowRight' });
  const other = bookmark.pose!.path;
  expect(first).not.toEqual(other);
  fireEvent.keyDown(region, { key: 'ArrowUp' });
  const start = performance.now();
  const length = streets().find(route => route.path === other)!.length;
  const framesToGate = Math.ceil(length / (.235 * .08)) + 2;
  for (let i = 1; i <= framesToGate; i++) step(start + i * 80);
  fireEvent.keyUp(region, { key: 'ArrowUp' });
  expect(region.dataset.zone).toBe('Gate');
  expect(frames.size).toBe(0);
  fireEvent.keyDown(region, { key: 'Enter' });
  expect(visit).toHaveBeenCalledWith(plots.find((p) => p.key === other));
  const saved = bookmark.pose;
  rerender(
    <>
      <GuidedWalk {...props} plots={[...plots].reverse()} start={() => streets().reverse()} />
      <input />
    </>,
  );
  expect(bookmark.pose).toEqual(saved);
  rerender(<><GuidedWalk {...props} inspectable={false} /><input /></>);
  expect(screen.getByRole('status').textContent).toContain('Inspect files in a thread workspace');
  expect(screen.queryByRole('button', { name: 'Inspect file' })).toBeNull();
  fireEvent.keyDown(region, { key: 'Enter' });
  expect(visit).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(region, { key: 'ArrowDown' });
  expect(frames.size).toBe(1);
  unmount();
  expect(frames.size).toBe(0);
});

it('restores the same gate on a resized street without automatically opening the file', () => {
  const { props, bookmark, region, rerender, visit } = mount();
  fireEvent.click(screen.getByRole('button', { name: 'Go to gate' }));
  const longer = districtPlaces([], { ...census, total: entries.length + surveySize }, surveySize).map(districtRoute);
  expect(longer[0]!.length).toBeGreaterThan(bookmark.pose!.distance);
  rerender(<GuidedWalk {...props} start={() => longer} />);
  expect(region.dataset.zone).toBe('Gate');
  expect(bookmark.pose).toMatchObject({ path: plots[0]!.key, distance: longer[0]!.length });
  expect(visit).not.toHaveBeenCalled();
});

it('stops and returns to the square when a refreshed street loses the chosen address', () => {
  const { props, bookmark, region, frames, rerender } = mount();
  fireEvent.keyDown(region, { key: 'ArrowUp' });
  expect(bookmark.pose!.distance).toBeGreaterThan(0);
  expect(frames.size).toBe(1);
  rerender(<GuidedWalk {...props} plots={plots.slice(1)} start={() => streets().slice(1)} />);
  expect(bookmark.pose).toEqual({ path: plots[1]!.key, distance: 0, facing: 1, side: 0 });
  expect(region.dataset.zone).toBe('Market square');
  expect(frames.size).toBe(0);
});

it('keeps a held arrow moving on a refreshed road without switching to the overview', () => {
  const { region, graphics, bookmark, step, props, rerender } = mount();
  fireEvent.keyDown(region, { key: 'ArrowUp' });
  const start = bookmark.pose!.distance;
  rerender(<><GuidedWalk {...props} plots={[...plots].reverse()} start={() => streets().reverse()} /><input /></>);
  step(performance.now() + 60);
  expect(bookmark.pose!.distance).toBeGreaterThan(start);
  expect(graphics.release).not.toHaveBeenCalled();
  fireEvent.keyUp(region, { key: 'ArrowUp' });
});

it('remembers only an anonymous lane for the journey and leaves the map shortcut local to play', () => {
  const { bookmark, region, props, rerender } = mount();
  const journey = { switched: false, projectChanged: false, remember: vi.fn(), place: vi.fn() };
  rerender(<GuidedWalk {...props} village={{ ...props.village, journey }} />);
  fireEvent.keyDown(region, { key: 'ArrowRight' });
  fireEvent.keyDown(region, { key: 'ArrowUp' });
  fireEvent.keyUp(region, { key: 'ArrowUp' });
  expect(bookmark.pose!.distance).toBeGreaterThan(0);
  const last = journey.remember.mock.lastCall![0];
  expect(last.pose).toEqual({ ...bookmark.pose, path: 'departure' });
  expect(last.lane).toMatchObject({ key: 'departure', x: sites[1]!.x, z: sites[1]!.z });
  expect(last.lane.entry).toBeUndefined();
  fireEvent.keyDown(region, { key: 'm', metaKey: true });
  expect(props.exit).not.toHaveBeenCalled();
  fireEvent.keyDown(region, { key: 'm' });
  expect(props.exit).toHaveBeenCalledOnce();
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
  rerender(<><GuidedWalk {...props} start={() => streets()} /><input /></>);
  pointer('pointermove', 150);
  pointer('lostpointercapture', 150);
  const look = bookmark.look;
  expect(look?.yaw).toBeGreaterThan(0);
  pointer('pointermove', 90);
  rerender(<GuidedWalk {...props} plots={[...plots].reverse()} start={() => streets().reverse()} />);
  expect(bookmark.pose).toEqual(pose);
  expect(bookmark.look).toEqual(look);
  fireEvent.keyDown(screen.getByRole('group', { name: 'Walk Bramblewick' }), { key: 'ArrowLeft' });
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
  const village = { ...props.village, shop: [shop] };
  rerender(<GuidedWalk {...props} village={village} traveller={current} residents={() => [gate]} visitResident={visitResident} />);
  for (const [role, person] of [['traveller', current], ['fox', shop], ['gate', gate]] as const) {
    fireEvent.click(screen.getByRole('button', { name: new RegExp(role + ' · ' + person.actor.threadId) }));
    expect(visitResident).toHaveBeenLastCalledWith(person.actor.id);
  }
  expect(screen.queryByRole('button', { name: /rabbit/ })).toBeNull();
  const leading = { ...gate, active: [{ id: 'task', kind: 'subagent', actorId: gate.actor.id, label: 'Review', status: 'running' }] };
  rerender(<GuidedWalk {...props} residents={() => [leading]} visitResident={visitResident} />);
  expect(screen.getByRole('button', { name: /gate · gate/ }).getAttribute('aria-description')).toBe('Waiting for 1 agent');
  const stalled = { ...gate, actor: { ...gate.actor, status: 'failed' } };
  rerender(<GuidedWalk {...props} residents={() => [stalled]} visitResident={visitResident} />);
  const button = screen.getByRole('button', { name: /gate · gate/ });
  expect(button.textContent).toContain('Failed');
  expect(button.getAttribute('aria-description')).toBe('Failed');
  rerender(<GuidedWalk {...props} residents={() => [{ ...stalled, requests: 2 }]} visitResident={visitResident} />);
  expect(button.textContent).toContain('2 requests');
  expect(button.getAttribute('aria-description')).toBe('Request pending');
  expect(button.title.endsWith(' · gate')).toBe(true);
  fireEvent.click(button);
  expect(visitResident).toHaveBeenLastCalledWith(gate.actor.id);
  rerender(<GuidedWalk {...props} />);
  expect(screen.queryByRole('button', { name: /Visit Scout/ })).toBeNull();
  expect(graphics.cast).toHaveBeenLastCalledWith([], []);
});

it.each(['touch', 'mouse'])('turns the view when a %s drag starts on a name, and opens the agent on a tap', pointerType => {
  const { rerender, props, region, bookmark } = mount();
  const visitResident = vi.fn();
  const lead = {
    actor: { id: 'lead', threadId: 'lead', name: 'Lead', provider: 'test', link: 'root' as const, parentId: null,
      status: null, startedAt: null, endedAt: null },
    active: [], place: 0, requests: 0,
  };
  rerender(<GuidedWalk {...props} traveller={lead} visitResident={visitResident} />);
  const name = screen.getByRole('button', { name: /Visit Lead/ });
  region.setPointerCapture = vi.fn();
  function pointer(type: string, id: number, x: number, target: Element = name, buttons = 1) {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, buttons, detail: type === 'click' ? 1 : 0 });
    Object.defineProperties(event, { pointerType: { value: pointerType }, pointerId: { value: id }, isPrimary: { value: true } });
    fireEvent(target, event);
  }
  pointer('pointerdown', 1, 100);
  pointer('pointermove', 1, 108);
  expect(bookmark.look).toBeUndefined();
  expect(region.setPointerCapture).not.toHaveBeenCalled();
  pointer('pointermove', 1, 170);
  expect(region.setPointerCapture).toHaveBeenCalledWith(1);
  // The name reports its loss once the walk holds the pointer. The drag goes on.
  pointer('lostpointercapture', 1, 170);
  pointer('pointermove', 1, 200, region);
  expect(bookmark.look?.yaw).toBeCloseTo(-.4);
  pointer('pointerup', 1, 200, region, 0);
  pointer('lostpointercapture', 1, 200, region, 0);
  pointer('click', 1, 200);
  expect(visitResident).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(region);
  pointer('pointermove', 1, 20, region, 0);
  expect(bookmark.look?.yaw).toBeCloseTo(-.4);
  // A thumb is never quite still. This is a tap.
  pointer('pointerdown', 2, 100);
  pointer('pointermove', 2, 104);
  pointer('pointerup', 2, 104, name, 0);
  pointer('click', 2, 104);
  expect(visitResident).toHaveBeenCalledExactlyOnceWith('lead');
  expect(bookmark.look?.yaw).toBeCloseTo(-.4);
  // A mouse released outside the walk sends it nothing. Coming back must not turn the view.
  pointer('pointerdown', 3, 100);
  pointer('pointermove', 3, 180, region, 0);
  expect(bookmark.look?.yaw).toBeCloseTo(-.4);
});

it('says where work without a file was last seen, and who matched the file at this door', () => {
  const { rerender, props } = mount();
  const { key, entry } = sites[0]!;
  const post = (target: boolean) => ({
    row: { place: 0, requests: 0, actor: { id: 'scout', threadId: 'scout', name: 'Scout', provider: 'test', link: 'root' as const, parentId: null,
      status: 'running', startedAt: null, endedAt: null },
      active: [{ id: 'call', actorId: 'scout', kind: target ? 'file_change' : 'test', label: 'Work', status: 'running',
        ...(target && { target: { path: entry!.path, checkoutId: 'fixture', at: '2026-12-22T00:00:00Z' } }) }] },
    visit: { key, path: entry!.path, scope: 's', at: 1, reason: target ? 'Editing now' : 'Last edit' },
  });
  const village = { ...props.village, matched: [{ key, path: entry!.path, actors: ['scout'] }] };
  const show = (target: boolean, more = {}) => rerender(<GuidedWalk {...props} village={{ ...village, posts: [post(target)], ...more }} />);
  show(false);
  const label = () => screen.getByRole('button', { name: /Visit Scout/ }).textContent;
  expect(label()).toContain('Running tests');
  expect(label()).toContain('Last edit was here');
  show(true);
  expect(label()).not.toContain('was here');
  expect(screen.queryByText(/^Matched by/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Go to gate' }));
  expect(screen.getByText('Matched by the last search of Scout')).toBeTruthy();
  const proof = (actorId: string, name: string) => ({ actorId, path: entry!.path, digest: 'd', name, line: 1, endLine: 3 });
  show(true, { attending: [proof('scout', 'load'), proof('b', 'save')] });
  expect(screen.getByText('Scout last edited load · L1–3')).toBeTruthy();
  expect(screen.getByText(/last edited save · L1–3/)).toBeTruthy();
  show(true, { attending: ['scout', 'b', 'c', 'd', 'e'].map(id => proof(id, 'load')) });
  expect(screen.getByText('+2 more edited this file')).toBeTruthy();
  expect(screen.queryByText(/^Matched by/)).toBeNull();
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

it('keeps the keyboard hold when a pointer releases after a street refresh', () => {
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
  rerender(<><GuidedWalk {...props} start={() => streets()} /><input /></>);
  act(() => previousFrame!(performance.now() + 50));
  expect(bookmark.pose!.distance).toBe(distance);
  expect(frames.size).toBe(1);
  pointer('pointerup', 1);
  pointer('lostpointercapture', 1);
  expect(document.activeElement).toBe(region);
  expect(frames.size).toBe(1);
  step(performance.now() + 50);
  expect(bookmark.pose).toMatchObject({ path, side: 0 });
  expect(bookmark.pose!.distance).toBeGreaterThan(distance);
  fireEvent.keyUp(region, { key: 'ArrowUp' });
  expect(frames.size).toBe(0);
});

it('goes on with a key held since the last surface once the coast stands', () => {
  const { props, unmount } = mount();
  unmount();
  const walk = (opening: boolean) => <GuidedWalk {...props} opening={opening} carried={['ArrowUp']} />;
  const { rerender } = render(walk(true));
  const region = screen.getByRole('group', { name: 'Walk Bramblewick' });
  const distance = props.bookmark.pose!.distance;
  fireEvent.keyDown(region, { key: 'ArrowUp', repeat: true });
  expect(props.bookmark.pose!.distance).toBe(distance);
  rerender(walk(false));
  fireEvent.keyDown(region, { key: 'ArrowUp', repeat: true });
  expect(props.bookmark.pose!.distance).toBeGreaterThan(distance);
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

it('does not resume a released pointer after refreshing the street or an unrelated release', () => {
  const { region, props, rerender, frames, step } = mount();
  const pointer = holdControl('Walk forward');
  pointer('pointerdown', 7);
  pointer('pointerup', 7);
  rerender(<><GuidedWalk {...props} start={() => streets()} /><input /></>);
  expect(frames.size).toBe(0);
  fireEvent.keyDown(region, { key: 'ArrowDown' });
  const now = performance.now();
  step(now + 50);
  step(now + 100);
  expect(region.dataset.zone).toBe('Market square');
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

it('sleeps offscreen and resumes a guided gate return with the saved pose and lens', () => {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const media = { matches: false };
  let notify!: (entries: { isIntersecting: boolean }[]) => void;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: typeof notify) { notify = callback; }
    observe() {}
    disconnect() {}
  });
  vi.stubGlobal('matchMedia', () => media);
  try {
    const { props, step, frames, bookmark, rerender, graphics } = mount();
    const road = streets()[1]!;
    const pose = { path: road.path, distance: road.length - .004, side: .007, facing: -1 as const };
    const look = { view: 'overlook' as const, yaw: -.18, pitch: .07 };
    const finish = vi.fn();
    const follow = { name: 'Target', course: { to: road.path, arrival: { pose, route: road, look } },
      destination: road.path, path: road.path, phase: 'walking' as const, reason: 'Selected file',
      problem: 'Route unavailable', explicit: false, target: undefined, room: undefined, failure: undefined, cancel: vi.fn(), resume: vi.fn(), finish };
    rerender(<><GuidedWalk {...props} village={{ ...props.village, follow }} /><input /></>);
    step(100);
    step(200);
    const before = bookmark.pose;
    expect(before!.distance).toBeGreaterThan(0);
    fireEvent(window, new Event('blur'));
    expect(frames.size).toBe(0);
    fireEvent(window, new Event('focus'));
    expect(frames.size).toBe(1);
    step(30_000);
    expect(bookmark.pose).toEqual(before);
    const last = graphics.step.mock.lastCall;
    act(() => notify([{ isIntersecting: true }, { isIntersecting: false }]));
    expect(frames.size).toBe(0);
    hidden.mockReturnValue(true);
    fireEvent(document, new Event('visibilitychange'));
    act(() => notify([{ isIntersecting: true }]));
    expect(frames.size).toBe(0);
    expect(graphics.step.mock.lastCall).toBe(last);
    hidden.mockReturnValue(false);
    fireEvent(document, new Event('visibilitychange'));
    expect(frames.size).toBe(1);
    step(40_000);
    expect(bookmark.pose).toEqual(before);
    expect(graphics.step.mock.lastCall).toEqual(last);
    step(40_100);
    expect(bookmark.pose!.distance).toBeGreaterThan(before!.distance);
    expect(bookmark.look).toBeUndefined();
    media.matches = true;
    step(40_200);
    expect(finish).toHaveBeenCalledExactlyOnceWith(true);
    expect(graphics.step).toHaveBeenLastCalledWith(pose, 0, look, false);
    expect(bookmark.pose).toEqual(pose);
    expect(bookmark.look).toEqual(look);
    expect(frames.size).toBe(0);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('announces fast travel only during a long guided trip and lands immediately with reduced motion', () => {
  const media = { matches: false };
  vi.stubGlobal('matchMedia', () => media);
  try {
    const distant = districtPlaces([], { ...census,
      entries: entries.map((entry, i) => ({ ...entry, parcel: i * 12000 })) }).map(districtRoute);
    const { props, step, bookmark, rerender } = mount(() => distant);
    const to = distant[1]!.path;
    const finish = vi.fn();
    const follow = { name: 'Target', course: { to }, destination: to, path: to,
      phase: 'walking' as const, reason: 'Selected file', problem: 'Route unavailable',
      explicit: false, target: undefined, room: undefined, failure: undefined, cancel: vi.fn(), resume: vi.fn(), finish };
    rerender(<><GuidedWalk {...props} village={{ ...props.village, follow }} /><input /></>);
    step(100);
    expect(screen.getByRole('status').textContent).toContain('Fast travel');
    expect(bookmark.pose!.distance).toBe(0);
    for (let t = 200; t <= 3000; t += 100) step(t);
    rerender(<><GuidedWalk {...props} start={() => distant} village={{ ...props.village, follow }} /><input /></>);
    expect(props.graphics.step).toHaveBeenLastCalledWith(bookmark.pose, 0, { pitch: 0, yaw: 0, lift: 2 }, false);
    media.matches = true;
    step(3100);
    expect(finish).toHaveBeenCalledWith(true);
    expect(screen.getByRole('status').textContent).not.toContain('Fast travel');
    expect(bookmark.pose).toMatchObject({ path: to, distance: distant[1]!.length });
  } finally {
    vi.unstubAllGlobals();
  }
});

function touchButton(button: HTMLElement) {
  return function touch(type: string, id: number, x = 3, target = button, primary = true) {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, detail: type === 'click' ? 1 : 0 });
    Object.defineProperties(event, { pointerType: { value: 'touch' }, pointerId: { value: id }, isPrimary: { value: primary } });
    fireEvent(target, event);
  };
}

it.each(['Overlook', 'Harbor'])('accepts one %s tap after a look drag with or without a synthesized click', name => {
  const { region, bookmark } = mount();
  const button = screen.getByRole('button', { name });
  const touch = touchButton(button);
  region.setPointerCapture = vi.fn();
  fireEvent.click(button);
  touch('pointerdown', 1, 4, region);
  touch('pointermove', 1, 74, region);
  touch('lostpointercapture', 1, 74, region);
  expect(bookmark.look?.yaw).toBe(-.28);
  touch('pointerdown', 2);
  touch('pointerup', 2);
  expect(bookmark.look).toBeUndefined();
  touch('pointerdown', 3);
  touch('pointerup', 3);
  touch('click', 2);
  touch('click', 3);
  expect(bookmark.look?.view).toBe(name.toLowerCase());
  touch('pointerdown', 4);
  touch('pointermove', 4, 45);
  touch('pointerup', 4);
  touch('click', 4);
  touch('pointerdown', 5);
  touch('pointercancel', 5);
  touch('pointerup', 5);
  touch('pointerdown', 6);
  touch('pointerdown', 7, 3, region, false);
  touch('pointerup', 6);
  expect(bookmark.look?.view).toBe(name.toLowerCase());
  touch('pointerdown', 8);
  touch('pointerup', 8);
  const compatibility = new MouseEvent('click', { bubbles: true, detail: 1 });
  Object.defineProperty(compatibility, 'sourceCapabilities', { value: { firesTouchEvents: true } });
  fireEvent(button, compatibility);
  expect(bookmark.look).toBeUndefined();
  touch('pointerdown', 9);
  touch('pointerup', 9);
  fireEvent.click(button, { detail: 0 });
  expect(bookmark.look).toBeUndefined();
  fireEvent.click(button, { detail: 1 });
  expect(bookmark.look?.view).toBe(name.toLowerCase());
});

it.each(['pointer', 'compatibility'])('keeps a retargeted %s click on Back to road from selecting Harbor', kind => {
  const { region, props, rerender, bookmark } = mount();
  const explore = () => ({ point: { x: 0, y: 0, z: 0, bearing: 0, tilt: 0 } });
  rerender(<GuidedWalk {...props} graphics={{ ...props.graphics, explore }} />);
  fireEvent.click(screen.getByRole('button', { name: 'Free walk' }));
  const back = touchButton(screen.getByRole('button', { name: 'Back to road' }));
  back('pointerdown', 2, 128);
  back('pointerup', 2, 128);
  const harbor = screen.getByRole('button', { name: 'Harbor' });
  const touch = touchButton(harbor);
  if (kind === 'pointer') touch('click', 2, 128);
  else {
    const click = new MouseEvent('click', { bubbles: true, detail: 1, clientX: 128 });
    Object.defineProperty(click, 'sourceCapabilities', { value: { firesTouchEvents: true } });
    fireEvent(harbor, click);
  }
  expect(bookmark.look).toBeUndefined();
  expect(region.dataset.zone).toBe('Market square');
  expect(document.activeElement).toBe(region);
  // An intentional tap at the very same place still opens Harbor once.
  touch('pointerdown', 3, 128);
  touch('pointerup', 3, 128);
  touch('click', 3, 128);
  expect(bookmark.look?.view).toBe('harbor');
  touch('pointerdown', 4, 128);
  touch('pointerup', 4, 128);
  touch('click', 4, 128);
  expect(bookmark.look).toBeUndefined();
  expect(document.activeElement).toBe(region);
});

it.each([true, false])('returns to square on the first touch after a drag (native click %s)', click => {
  const { region, bookmark, graphics } = mount();
  fireEvent.click(screen.getByRole('button', { name: 'Go to gate' }));
  const back = screen.getByRole('button', { name: 'Return to square' });
  region.setPointerCapture = vi.fn();
  const touch = touchButton(back);
  touch('pointerdown', 1, 3, region);
  touch('pointermove', 1, 73, region);
  touch('lostpointercapture', 1, 73, region);
  expect(bookmark.look?.yaw).toBe(-.28);
  graphics.step.mockClear();
  touch('pointerdown', 2);
  touch('pointerup', 2);
  expect(region.dataset.zone).toBe('Market square');
  if (click) touch('click', 2);
  expect(graphics.step).toHaveBeenCalledTimes(1);
  expect(bookmark.look).toBeUndefined();
  expect(document.activeElement).toBe(region);
});

it('does not reopen the gate when Return to square reflows onto another control', () => {
  const { region } = mount();
  fireEvent.click(screen.getByRole('button', { name: 'Go to gate' }));
  const back = touchButton(screen.getByRole('button', { name: 'Return to square' }));
  back('pointerdown', 2);
  back('pointerup', 2);
  const gate = touchButton(screen.getByRole('button', { name: 'Go to gate' }));
  gate('click', 2);
  expect(region.dataset.zone).toBe('Market square');
  gate('pointerdown', 2);
  gate('pointerup', 2);
  gate('click', 2);
  expect(region.dataset.zone).toBe('Gate');
});

it('clears a lost foothold on exit, recovery or arrival and drops free input while unavailable', () => {
  const { region, bookmark, frames, props, rerender, step } = mount();
  const point = { x: 0, y: 0, z: 0, bearing: 0, tilt: 0 };
  const road = streets()[1]!;
  const door = { path: road.path, side: 0, facing: 1 as const, distance: road.length };
  const explore = vi.fn<() => { point: typeof point; door?: typeof door } | undefined>(() => ({ point }));
  const graphics = { ...props.graphics, explore };
  const panel = (unavailable = false) => <GuidedWalk {...props} graphics={graphics} unavailable={unavailable} />;
  rerender(panel());
  const toggle = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
  const blocked = () => screen.queryByText('Footing unavailable here.');
  const loseGround = () => {
    explore.mockReturnValueOnce(undefined);
    fireEvent.keyDown(region, { key: 'ArrowUp' });
    fireEvent.keyUp(region, { key: 'ArrowUp' });
    expect(blocked()).toBeTruthy();
    expect(frames.size).toBe(0);
  };
  toggle('Free walk');
  expect(region.dataset.zone).toBe('Free walk');
  expect(region.ownerDocument.activeElement).toBe(region);
  loseGround();
  toggle('Back to road');
  expect(blocked()).toBeNull();
  expect(region.dataset.zone).toBe('Market square');
  toggle('Free walk');
  loseGround();
  explore.mockReturnValueOnce({ point: { ...point, x: .3 } });
  fireEvent.keyDown(region, { key: 'ArrowUp' });
  expect(blocked()).toBeNull();
  expect(bookmark.free?.x).toBe(.3);
  fireEvent(window, new Event('blur'));
  step(performance.now() + 200);
  expect(bookmark.free?.x).toBe(.3);
  expect(frames.size).toBe(0);
  fireEvent(window, new Event('focus'));
  loseGround();
  explore.mockReturnValueOnce({ point, door });
  toggle('Walk forward');
  expect(blocked()).toBeNull();
  expect(bookmark.free).toBeUndefined();
  expect(bookmark.pose).toEqual(door);
  expect(region.dataset.zone).toBe('Gate');
  toggle('Free walk');
  fireEvent.keyDown(region, { key: 'ArrowDown' });
  rerender(panel(true));
  expect(bookmark.free).toBeUndefined();
  expect(bookmark.pose).toEqual(door);
  expect(frames.size).toBe(0);
  expect(screen.queryByText('Free walk')).toBeNull();
});

it('keeps a full rotation on the compass and leaves a withdrawn road at the square', () => {
  const { region, props, rerender, bookmark, step } = mount();
  const origin = { x: 3, y: 0, z: 1, bearing: 0, tilt: 0 };
  const graphics = { ...props.graphics,
    explore: (_pose: unknown, from = origin) => ({ point: { ...from, bearing: from.bearing + Math.PI / 4 } }),
    step: () => bookmark.free?.bearing,
  };
  rerender(<GuidedWalk {...props} graphics={graphics} />);
  fireEvent.click(screen.getByRole('button', { name: 'Free walk' }));
  fireEvent.keyDown(region, { key: 'ArrowRight' });
  const now = performance.now();
  for (let i = 1; i <= 24; i++) {
    step(now + i * 100);
    const strip = region.querySelector<HTMLElement>('.td-walk-compass > div')!;
    const shift = parseFloat(strip.style.transform.slice('translateX('.length));
    expect(Math.abs(shift)).toBeLessThanOrEqual(200);
  }
  fireEvent.keyUp(region, { key: 'ArrowRight' });
  expect(bookmark.free!.bearing).toBeGreaterThan(4 * Math.PI);
  rerender(<GuidedWalk {...props} graphics={graphics} start={() => streets().slice(1)} />);
  expect(bookmark.free).toBeUndefined();
  expect(bookmark.pose).toMatchObject({ path: streets()[1]!.path, distance: 0 });
});
