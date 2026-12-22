import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SquadView } from './SquadView.tsx';
import type { MapQuery, RepositoryEntry, RepositorySurvey, Squad } from './model.ts';
import type { CivicView } from './village/civicInterior.ts';
import { districtRoute, type DistrictSite } from './village/coastalDistrict.ts';
import { addresses, coastalRoute } from './village/coastalRoutes.ts';
import './village/CoastalWalk.tsx';

vi.mock('./village/world.ts', () => ({
  mountWorld: () => ({
    update() {}, reset() {}, presence() {}, visit() {}, close() {},
    streets: () => ({ seed: 12, renderer: {}, wake() {}, release() {} }),
    viewpoint: () => ({ x: 0, y: 0, z: 0, width: 10 }),
  }),
}));
const house = vi.hoisted(() => ({ show: vi.fn(), pick: vi.fn<() => string | undefined>(), position: vi.fn() }));
vi.mock('./village/coastalScene.ts', () => ({
  *raiseCoast() {},
  coastalScene: () => ({
    updateDistrict: (sites: DistrictSite[]) => [...addresses.map(coastalRoute), ...sites.map(districtRoute)],
    room(view?: unknown, status?: (state: string) => void) {
      house.show(view);
      status?.('ready');
    },
    pickDefinition: () => undefined, pickCivic: house.pick,
    position: house.position, cast() {}, signs() {}, attend() {}, moor() {}, close() {},
  }),
}));

const frames = new Map<number, FrameRequestCallback>();
let frameId = 0;
beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
    frames.set(++frameId, callback);
    return frameId;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => { frames.delete(id); });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  frames.clear();
  house.position.mockClear();
  house.show.mockClear();
  house.pick.mockReset();
});

const live: Squad = {
  scope: 'civic-project', actors: [], requests: [], operations: [],
  coverage: { actors: 'complete', operations: 'complete', requests: 'complete', stale: false, reasons: [] },
};
const entry = (path: string, folder = false): RepositoryEntry =>
  ({ path, folder, files: folder ? 12 : 1, changed: folder ? 2 : 0, extension: folder ? '' : '.ts' });
function survey(entries: readonly RepositoryEntry[], head = 'head-1'): RepositorySurvey {
  return { checkoutId: 'project', branch: 'main', head, baseline: null, shallow: false, count: entries.length,
    total: entries.length, partial: false, observedAt: 1, tips: [], changes: [], entries, largest: [] };
}

async function openWalk() {
  fireEvent.click(await screen.findByRole('button', { name: 'Walk Bramblewick' }));
  await act(() => vi.dynamicImportSettled());
  const walk = await screen.findByRole('group', { name: 'Walk Bramblewick' });
  await waitFor(() => expect(house.position).toHaveBeenCalled());
  return walk;
}
function choose(walk: HTMLElement, name: string) {
  const picker = within(walk).getByRole('combobox', { name: 'Village footpath' });
  const option = within(picker).getByRole('option', { name }) as HTMLOptionElement;
  fireEvent.change(picker, { target: { value: option.value } });
}
function holdToGate(walk: HTMLElement) {
  walk.focus();
  const now = window.performance.now();
  act(() => {
    fireEvent.keyDown(walk, { key: 'ArrowUp' });
    for (let step = 1; step < 3000 && frames.size; step++) {
      const pending = [...frames.values()];
      frames.clear();
      pending.forEach(callback => callback(now + 80 * step));
    }
  });
  expect(walk.dataset.zone).toBe('Gate');
}
function walkToGate(walk: HTMLElement) {
  holdToGate(walk);
  fireEvent.keyUp(walk, { key: 'ArrowUp' });
}
const civicViews = () => house.show.mock.calls.map(([view]) => view as CivicView | undefined)
  .filter((view): view is CivicView => !!view && 'civic' in view);

it('enters a civic building by Enter at its gate, shows only what is known and returns to the street', async () => {
  render(<SquadView model={live} selectedId={null} onSelect={vi.fn()} projectWork={{ readMap: async () => survey([]) }} />);
  const walk = await openWalk();
  choose(walk, 'Library · West lane');
  walkToGate(walk);
  const door = within(walk).getByRole('button', { name: 'Enter building' });
  expect(door.dataset.buildingDoor).toBe('true');
  fireEvent.keyDown(walk, { key: 'Enter' });
  const panel = within(walk).getByRole('region', { name: 'Civic building' });
  expect(panel.dataset.interior).toBe('civic');
  expect(panel.dataset.model).toBe('ready');
  expect(within(panel).getByText('No resident thread works here right now.')).toBeTruthy();
  expect(civicViews().at(-1)).toMatchObject({ civic: { key: 'library', theme: 'library' }, rooms: [] });
  // Movement keys stay inside the building panel.
  fireEvent.keyDown(panel, { key: 'ArrowDown' });
  fireEvent.keyUp(panel, { key: 'ArrowDown' });
  expect(frames.size).toBe(0);
  expect(walk.dataset.zone).toBe('Gate');
  fireEvent.keyDown(panel, { key: 'Escape' });
  expect(within(walk).queryByRole('region', { name: 'Civic building' })).toBeNull();
  expect(house.show).toHaveBeenLastCalledWith(undefined);
  expect(document.activeElement).toBe(walk);
});

it('keeps the waterfall outdoors', async () => {
  render(<SquadView model={live} selectedId={null} onSelect={vi.fn()} projectWork={{ readMap: async () => survey([]) }} />);
  const walk = await openWalk();
  choose(walk, 'Waterfall · East quay');
  walkToGate(walk);
  expect(within(walk).queryByRole('button', { name: /Enter building|Look inside/ })).toBeNull();
});

it.each(['immediately', 'before Space', 'while inside'])('keeps keyboard focus at the project gate when the local map arrives %s', async timing => {
  const user = userEvent.setup();
  const visit = vi.fn();
  const readRegion = vi.fn(async () => survey([entry('charts', true)]));
  let deliver!: (map: RepositorySurvey) => void;
  const map = new Promise<RepositorySurvey>(resolve => { deliver = resolve; });
  const readMap = vi.fn(() => map);
  if (timing === 'immediately') deliver(survey([]));
  const places = [{ id: 'harbor', label: 'Harbor', group: 'Team' }];
  render(<SquadView model={live} selectedId={null} onSelect={vi.fn()}
    projectWork={{ readMap, readPlaces: async () => ({ state: 'unavailable' }) }}
    projectTravel={{ title: 'Orchard', currentId: 'orchard', places, picker: null, readRegion, visit }} />);
  const walk = await openWalk();
  if (timing === 'immediately') await within(walk).findByText('No surveyed doors here.');
  else await waitFor(() => expect(readMap).toHaveBeenCalled());
  const ui = within(walk);
  choose(walk, 'Project · Harbor');
  walkToGate(walk);
  const road = walk.dataset.road;

  await user.tab();
  expect(document.activeElement).toBe(ui.getByRole('button', { name: 'Symbols' }));
  await user.keyboard('{Enter}');
  expect(document.activeElement).toBe(ui.getByRole('region', { name: 'Symbol directory' }));
  await user.keyboard('{Escape}');
  expect(document.activeElement).toBe(walk);

  await user.tab();
  await user.tab();
  expect(document.activeElement).toBe(ui.getByRole('button', { name: 'Look inside' }));
  if (timing === 'before Space') await act(async () => { deliver(survey([])); });
  await user.keyboard(' ');
  if (timing === 'while inside') {
    expect(document.activeElement).toBe(ui.getByRole('region', { name: 'Project gatehouse' }));
    await act(async () => { deliver(survey([])); });
  }
  expect(document.activeElement).toBe(ui.getByRole('region', { name: 'Project gatehouse' }));
  await user.keyboard('{Escape}');
  expect(document.activeElement).toBe(walk);
  expect(walk.dataset.zone).toBe('Gate');
  expect(walk.dataset.road).toBe(road);
  expect(walk.dataset.follow).toBeUndefined();
  expect(visit).not.toHaveBeenCalled();
});

async function holdAtHarborGate(readRegion: (id: string) => Promise<RepositorySurvey>) {
  render(<SquadView model={live} selectedId={null} onSelect={vi.fn()}
    projectWork={{ readMap: async () => survey([]), readPlaces: async () => ({ state: 'unavailable' }) }}
    projectTravel={{ title: 'Orchard', currentId: 'orchard', places: [{ id: 'harbor', label: 'Harbor', group: 'Team' }],
      picker: null, readRegion, visit: vi.fn() }} />);
  const walk = await openWalk();
  // The local map must not arrive halfway through the held stop.
  await within(walk).findByText('No surveyed doors here.');
  choose(walk, 'Project · Harbor');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  holdToGate(walk);
  return walk;
}

it('stays at the project gate when its gatehouse opens before a held crossing has read the street', async () => {
  let admit!: (page: RepositorySurvey) => void;
  const readRegion = vi.fn(() => new Promise<RepositorySurvey>(resolve => { admit = resolve; }));
  const walk = await holdAtHarborGate(readRegion);
  await act(() => vi.advanceTimersByTimeAsync(650));
  fireEvent.keyUp(walk, { key: 'ArrowUp' });
  // Approaching the gate may already be reading the street. The crossing asks for it again.
  expect(readRegion).toHaveBeenCalled();
  const road = walk.dataset.road;
  fireEvent.click(within(walk).getByRole('button', { name: 'Look inside' }));
  await act(async () => { admit(survey([entry('charts', true)])); });
  expect(within(walk).getByRole('region', { name: 'Project gatehouse' })).toBeTruthy();
  expect(walk.dataset.follow).toBeUndefined();
  expect(walk.dataset.zone).toBe('Gate');
  expect(walk.dataset.road).toBe(road);
  expect(frames.size).toBe(0);
});

it('does not walk through a project gate when a slow draw outlasts the stop and forward is then released', async () => {
  const readRegion = vi.fn(async () => survey([entry('charts', true)]));
  const walk = await holdAtHarborGate(readRegion);
  // However long the page stalls, the overdue timer fires once.
  await act(async () => { vi.advanceTimersToNextTimer(); });
  expect(walk.dataset.follow).toBeUndefined();
  fireEvent.keyUp(walk, { key: 'ArrowUp' });
  await act(() => vi.advanceTimersByTimeAsync(650));
  expect(walk.dataset.zone).toBe('Gate');
  expect(walk.dataset.follow).toBeUndefined();
});

it('walks through a project gate once forward stays held for the rest of the stop after a slow draw', async () => {
  const readRegion = vi.fn(async () => survey([entry('charts', true)]));
  const walk = await holdAtHarborGate(readRegion);
  await act(async () => { vi.advanceTimersToNextTimer(); });
  await act(() => vi.advanceTimersByTimeAsync(550));
  expect(walk.dataset.follow).toBeUndefined();
  await act(() => vi.advanceTimersByTimeAsync(50));
  expect(walk.dataset.follow).toBe('walking');
});

it('keeps Enter folder on the folder gate and offers a separate look inside its archive', async () => {
  const readMap = vi.fn(async ({ directory }: MapQuery) => survey(directory === 'docs'
    ? [entry('docs/guide.ts')] : [entry('docs', true), entry('main.ts')]));
  render(<SquadView model={live} selectedId={null} onSelect={vi.fn()} projectWork={{ readMap }} />);
  const walk = await openWalk();
  await within(walk).findByRole('option', { name: 'docs' });
  choose(walk, 'docs');
  walkToGate(walk);
  const look = within(walk).getByRole('button', { name: 'Look inside' });
  expect(look.dataset.buildingDoor).toBeUndefined();
  fireEvent.click(look);
  const panel = within(walk).getByRole('region', { name: 'Folder archive' });
  expect(within(panel).getByRole('button', { name: /^docs12 files · 2 changed$/ })).toBeTruthy();
  expect(civicViews().at(-1)).toMatchObject({ civic: { theme: 'archive', title: 'docs' } });
  // Selecting the ledger in the building shows its record.
  house.pick.mockReturnValue('ledger:docs');
  fireEvent.click(walk.querySelector('.td-file-front')!);
  expect(within(panel).getByRole('button', { name: 'Back' })).toBeTruthy();
  fireEvent.click(within(panel).getByRole('button', { name: 'Back' }));
  fireEvent.click(within(panel).getByRole('button', { name: 'Enter folder' }));
  await within(walk).findByRole('option', { name: 'docs/guide.ts' });
  expect(readMap.mock.calls.map(([query]) => query.directory)).toEqual(['', 'docs']);
  expect(within(walk).queryByRole('region', { name: 'Folder archive' })).toBeNull();
});

it('closes an open archive when the checkout revision changes under it', async () => {
  let head = 'head-1';
  const readMap = vi.fn(async () => survey([entry('docs', true)], head));
  const readGraph = vi.fn(async () => { throw new Error('offline'); });
  render(<SquadView model={live} selectedId={null} onSelect={vi.fn()} projectWork={{ readMap, readGraph }} />);
  const walk = await openWalk();
  await within(walk).findByRole('option', { name: 'docs' });
  choose(walk, 'docs');
  walkToGate(walk);
  const retry = await within(walk).findByRole('button', { name: 'Retry connections' });
  fireEvent.click(within(walk).getByRole('button', { name: 'Look inside' }));
  expect(within(walk).getByRole('region', { name: 'Folder archive' })).toBeTruthy();
  head = 'head-2';
  fireEvent.click(retry);
  await act(() => vi.waitFor(() => expect(readMap).toHaveBeenCalledTimes(2)));
  await act(async () => {});
  expect(within(walk).queryByRole('region', { name: 'Folder archive' })).toBeNull();
  expect(within(walk).getByRole('button', { name: 'Look inside' })).toBeTruthy();
});
