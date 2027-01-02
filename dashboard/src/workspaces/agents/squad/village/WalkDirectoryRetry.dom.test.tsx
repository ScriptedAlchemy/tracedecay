import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FileAccessError, type FileGate, type RepositorySurvey, type Squad } from '../model.ts';
import { SquadView } from '../SquadView.tsx';
import { districtRoute, type DistrictSite } from './coastalDistrict.ts';
import { addresses, coastalRoute } from './coastalRoutes.ts';
// Village loads the walk lazily. Loading it here keeps a cold load on a busy machine out of the first wait.
import './CoastalWalk.tsx';

vi.mock('./world.ts', () => ({
  mountWorld: () => ({
    update() {}, reset() {}, presence() {}, visit() {}, close() {},
    streets: () => ({ seed: 12, renderer: {}, wake() {}, release() {}, clearSoftwareFrame() {} }),
    viewpoint: () => ({ x: 0, y: 0, z: 0, width: 10 }),
  }),
}));
vi.mock('./coastalScene.ts', () => ({
  *raiseCoast() {},
  coastalScene: (...args: unknown[]) => ({
    updateDistrict: (sites: DistrictSite[]) => [...addresses.map(coastalRoute), ...sites.map(districtRoute)],
    depart: () => true,
    room(_view?: unknown, status?: (state: string) => void) { status?.('ready'); },
    pickDefinition() {},
    position() { (args[5] as () => void)(); return 0; },
    explore() {}, cast() {}, signs() {}, attend() {}, relabel() {}, moor: () => false, close() {},
  }),
}));

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
});
afterEach(() => { vi.unstubAllGlobals(); });

const model: Squad = {
  scope: 'project', actors: [], requests: [], operations: [],
  coverage: { actors: 'complete', operations: 'complete', requests: 'complete', stale: false, reasons: [] },
};
const page: RepositorySurvey = {
  checkoutId: 'project', branch: 'main', head: 'head', baseline: null, shallow: false, count: 1, total: 1,
  partial: false, observedAt: 1, tips: [], changes: [], largest: [],
  entries: [{ path: 'main.ts', ordinal: 0, folder: false, files: 1, changed: 0, extension: '.ts' }],
};

it.each(['waiting', 'moved', 'denied', 'removed'] as const)('recovers the directory with the original door %s', async state => {
  let failure: Error | undefined;
  let present = true;
  const readMap = async () => {
    if (failure) throw failure;
    return present ? page : { ...page, count: 0, total: 0, entries: [] };
  };
  render(<SquadView model={model} selectedId={null} onSelect={vi.fn()} projectWork={{ startOnFoot: true, readMap }} />);
  const walk = await screen.findByRole('group', { name: 'Walk Bramblewick' });
  await waitFor(() => expect(walk.getAttribute('aria-disabled')).toBeNull());
  const ui = within(walk);
  const door = await ui.findByRole<HTMLOptionElement>('option', { name: 'main.ts' });
  fireEvent.change(ui.getByRole('combobox', { name: 'Choose a road' }), { target: { value: door.value } });
  fireEvent.click(ui.getByRole('button', { name: 'Go to gate' }));
  expect(walk.dataset.road).toBe(door.value);
  expect(walk.dataset.zone).toBe('Gate');

  failure = state === 'denied' ? new FileAccessError('Access withdrawn') : new Error('Temporary survey failure');
  fireEvent(document, new Event('visibilitychange'));
  await ui.findByText('This folder can’t be read right now.');
  expect(ui.queryByRole('option', { name: 'main.ts' })).toBeNull();

  const fallback = walk.dataset.road;
  if (state === 'moved') fireEvent.click(ui.getByRole('button', { name: 'Next road or step right' }));
  const interimRoad = walk.dataset.road;
  if (state === 'moved') expect(interimRoad).not.toBe(fallback);
  failure = undefined;
  present = state !== 'removed';
  fireEvent.click(ui.getByRole('button', { name: 'Try again' }));
  await ui.findByText('Find file');
  expect(walk.dataset.road).toBe(state === 'waiting' ? door.value : interimRoad);
  if (state === 'waiting') expect(walk.dataset.zone).toBe('Gate');
});

it('returns to the saved file when the reopened project starts in overview', async () => {
  let saved: FileGate | undefined;
  const work = { readMap: async () => page, rememberGate: (gate: FileGate) => { saved = gate; } };
  const first = render(<SquadView model={model} selectedId={null} onSelect={vi.fn()}
    projectWork={{ ...work, startOnFoot: true }} />);
  const walk = await screen.findByRole('group', { name: 'Walk Bramblewick' });
  const ui = within(walk);
  const door = await ui.findByRole<HTMLOptionElement>('option', { name: 'main.ts' });
  fireEvent.change(ui.getByRole('combobox', { name: 'Choose a road' }), { target: { value: door.value } });
  fireEvent.click(ui.getByRole('button', { name: 'Go to gate' }));
  await waitFor(() => expect(saved?.path).toBe('main.ts'));
  first.unmount();

  const returnGate = vi.fn(() => saved);
  render(<SquadView model={model} selectedId={null} onSelect={vi.fn()} projectWork={{ ...work, returnGate }} />);
  const start = await screen.findByRole('button', { name: 'Walk Bramblewick' });
  expect(returnGate).not.toHaveBeenCalled();
  fireEvent.click(start);
  const back = await screen.findByRole('group', { name: 'Walk Bramblewick' });
  await waitFor(() => expect(back.dataset.zone).toBe('Gate'));
  expect(back.dataset.road).toBe(door.value);
  expect(returnGate).toHaveBeenCalledWith(page.checkoutId);
});
