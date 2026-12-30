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
  coverage: { actors: 'unavailable', operations: 'unavailable', requests: 'unavailable', stale: false, reasons: [] } } as const;
const pause = (ms: number) => act(() => new Promise<void>(resolve => setTimeout(resolve, ms)));

it('asks for unused functions only while Code warnings is on and marks the owning gate', async () => {
  const address = { projectId: 'root', checkoutId: 'quiet' };
  const path = 'draft.ts';
  const routes = { ...address, head: null, paths: [path] };
  const query = vi.fn().mockImplementation(async (method: string, input: { reviewUnused?: boolean }) => {
    if (method === 'directory') return {
      ...address, head: null, branch: 'main', baseline: null, shallow: false, partial: false, observedAt: 1,
      tips: [], changes: [], largest: [], count: 1, total: 1, generation: 'directory', previous: null, current: null, next: null,
      entries: [{ path, folder: false, files: 1, changed: 0, extension: '.ts' }],
    };
    return {
      ...address, head: null, generation: 'graph', observedAt: 2, state: 'partial', nodes: [], edges: [],
      coverage: { filesIndexed: 1, filesListed: 1, truncated: false, unresolved: 0, limitations: [] },
      ...(input.reviewUnused && { unused: { limited: false, candidates: [{ id: 'fn', path, name: 'draft', startLine: 2 }] } }),
    };
  });
  const { readMap, readGraph } = checkoutReaders(address, query, vi.fn());
  render(<SquadView model={live} selectedId={null} onSelect={vi.fn()} projectWork={{ startOnFoot: true, readMap, readGraph }} />);
  const ui = within(await screen.findByRole('group', { name: 'Walk Bramblewick' }));
  const toggle = await ui.findByRole('button', { name: 'Code warnings' });
  const requests = () => query.mock.calls.filter(([method]) => method === 'routes').map(([, request]) => request);
  await waitFor(() => expect(requests()).toEqual([routes]));
  fireEvent.click(toggle);
  await ui.findByRole('option', { name: '⚠ draft.ts · 1 unused candidate' });
  expect(requests()).toEqual([routes, { ...routes, reviewUnused: true }]);
  fireEvent.click(ui.getByRole('button', { name: 'Find warning' }));
  fireEvent.click(ui.getByText('⚠ 1 unused candidate', { selector: 'summary' }));
  expect(ui.getByText('draft · draft.ts:2')).toBeTruthy();
  fireEvent.click(ui.getByRole('button', { name: 'Return to square' }));
  fireEvent.click(ui.getByRole('button', { name: 'Code warnings' }));
  await ui.findByRole('option', { name: path });
  expect(ui.queryByRole('button', { name: 'Find warning' })).toBeNull();
  expect(requests().at(-1)).toEqual(routes);
});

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
  render(<SquadView model={live} selectedId={null} onSelect={vi.fn()} projectWork={{ startOnFoot: true, readMap }} />);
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
