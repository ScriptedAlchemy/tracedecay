import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { checkoutReaders } from './bramblewick.tsx';
import { SquadView } from './workspaces/agents/squad/SquadView.tsx';
import { districtRoute, type DistrictSite } from './workspaces/agents/squad/village/coastalDistrict.ts';
import { addresses, coastalRoute } from './workspaces/agents/squad/village/coastalRoutes.ts';
import './workspaces/agents/squad/village/CoastalWalk.tsx';

// Only the GPU parts are replaced; the standalone reader, the survey and the walk are real.
vi.mock('./workspaces/agents/squad/village/world.ts', () => ({ mountWorld: vi.fn(() => ({ update() {}, reset() {}, presence() {}, visit() {}, close() {},
  streets: () => ({ seed: 12, renderer: {}, wake() {}, release() {}, clearSoftwareFrame() {} }), viewpoint: () => ({ x: 0, y: 0, z: 0, width: 10 }) })) }));
vi.mock('./workspaces/agents/squad/village/coastalScene.ts', () => ({ *raiseCoast() {}, coastalScene: (...args: unknown[]) => ({
  updateDistrict: (sites: DistrictSite[]) => [...addresses.map(coastalRoute), ...sites.map(districtRoute)], depart: () => true,
  room(_v?: unknown, status?: (s: string) => void) { status?.('ready'); }, pickDefinition() {}, position() { (args[5] as () => void)(); return 0; },
  explore() {}, cast() {}, signs() {}, attend() {}, relabel() {}, moor: () => false, close() {} }) }));

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
});
afterEach(() => { vi.unstubAllGlobals(); });

const live = { scope: 's', actors: [], requests: [], operations: [],
  coverage: { actors: 'unavailable', operations: 'unavailable', requests: 'unavailable', stale: false, reasons: [] } };
const pause = (ms: number) => act(() => new Promise<void>(resolve => setTimeout(resolve, ms)));

it('shows the second page again after a commit changes the generation its cursor was issued under', async () => {
  let generation = 'one';
  const log: string[] = [];
  const address = { projectId: 'root', checkoutId: 'quiet' };
  const names = Array.from({ length: 15 }, (_, i) => 'file-' + String(i).padStart(2, '0') + '.ts');
  const cursor = (offset: number) => ({ offset, continuation: generation + ':' + offset });
  // The engine pages inside one generation: a page past the first needs the cursor its generation issued.
  const query = async (_method: string, { offset, continuation }: { offset: number; continuation?: string }) => {
    const accepted = !offset || continuation === cursor(offset).continuation;
    log.push(offset + (accepted ? '' : ' stale'));
    if (!accepted) throw new Error('stale');
    const entries = names.slice(offset, offset + 12).map((path, i) => ({ path, folder: false, files: 1, changed: 0, extension: '.ts', ordinal: offset + i }));
    return { ...address, branch: 'main', head: 'head', baseline: null, shallow: false, partial: false, observedAt: 1, tips: [], changes: [], largest: [],
      count: 15, total: 15, entries, generation, previous: null, current: offset ? cursor(offset) : null, next: offset + 12 < 15 ? cursor(offset + 12) : null };
  };
  const { readMap } = checkoutReaders(address, query as never, () => {});
  render(<SquadView model={live as never} selectedId={null} onSelect={vi.fn()} projectWork={{ startOnFoot: true, readMap } as never} />);
  const walk = await screen.findByRole('group', { name: 'Walk Bramblewick' });
  fireEvent.click(await within(walk).findByRole('button', { name: 'Next street' }));
  await waitFor(() => expect(within(walk).queryByRole('option', { name: 'file-13.ts' })).not.toBeNull());
  generation = 'two';
  // Showing the tab again reads the page on show again at once.
  fireEvent(document, new Event('visibilitychange'));
  await pause(500);
  for (let presses = 0; presses < 5; presses++) {
    const retry = within(walk).queryByRole('button', { name: 'Retry directory' });
    if (!retry) break;
    fireEvent.click(retry);
    await pause(500);
  }
  expect(within(walk).queryByRole('option', { name: 'file-13.ts' }), JSON.stringify(log)).not.toBeNull();
  expect(within(walk).queryByRole('button', { name: 'Retry directory' })).toBeNull();
});
