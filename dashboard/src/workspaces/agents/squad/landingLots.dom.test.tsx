import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SquadView } from './SquadView.tsx';
import type { Actor, BranchTip, RepositorySurvey, Squad } from './model.ts';
import { districtRoute, type DistrictSite } from './village/coastalDistrict.ts';
import { addresses, coastalRoute } from './village/coastalRoutes.ts';
import './village/CoastalWalk.tsx';

const mounted = vi.hoisted(() => ({ sites: [] as readonly DistrictSite[] }));
// Only the GPU parts are replaced; the walk, the homes and the landings are real.
vi.mock('./village/world.ts', () => ({ mountWorld: vi.fn(() => ({ update() {}, reset() {}, presence() {}, visit() {}, close() {},
  streets: () => ({ seed: 12, renderer: {}, wake() {}, release() {}, clearSoftwareFrame() {} }), viewpoint: () => ({ x: 0, y: 0, z: 0, width: 10 }) })) }));
vi.mock('./village/coastalScene.ts', () => ({ *raiseCoast() {}, coastalScene: (...args: unknown[]) => ({
  updateDistrict(sites: DistrictSite[]) {
    mounted.sites = sites;
    return [...addresses.map(coastalRoute), ...sites.map(districtRoute)];
  },
  depart: () => true, room(_v?: unknown, status?: (s: string) => void) { status?.('ready'); }, pickDefinition() {},
  position() { (args[5] as () => void)(); return 0; }, explore() {}, cast() {}, signs() {}, attend() {}, relabel() {}, moor: () => false, close() {} }) }));

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
});
afterEach(() => { vi.unstubAllGlobals(); });

const checkout = { id: 'project', name: 'main', branch: 'main' };
const thread = (id: string): Actor => ({ id, name: id, threadId: id + '-thread', provider: 'codex', parentId: null, link: 'root',
  status: 'running', startedAt: null, endedAt: null, checkout,
  files: [{ id: 'edit-' + id, path: 'src/a.ts', status: 'completed', kind: 'file_change', checkoutId: checkout.id, at: '2026-12-28T00:00:00Z' }] });
const tip = (name: string, checkoutId: string, current = false): BranchTip =>
  ({ name, checkoutId, worktree: name, current, primary: current, prunable: false, at: null, ahead: null, behind: null });
const survey: RepositorySurvey = { checkoutId: 'project', branch: 'main', head: 'head', baseline: null, shallow: false, count: 1, total: 1,
  partial: false, observedAt: 1, largest: [], changes: [], tips: [tip('main', 'project', true), tip('fix', 'fix'), tip('docs', 'docs')],
  entries: [{ path: 'main.ts', folder: false, files: 1, changed: 0, extension: '.ts' }] };
const model = (...actors: Actor[]): Squad => ({ scope: 'example-project', actors, requests: [], operations: [],
  coverage: { actors: 'complete', operations: 'complete', requests: 'complete', stale: false, reasons: [] } });

it('keeps every worktree gate on its lot when a second thread of the same house style starts', async () => {
  const readMap = vi.fn(async () => survey);
  const work = { startOnFoot: true, readMap } as never;
  const gates = () => mounted.sites.filter(site => site.landing || site.home)
    .map(site => ({ name: site.landing?.label ?? 'HOME ' + site.home!.label, lot: (site.landing ?? site.home)!.slot, x: site.x, z: site.z }));
  const { rerender } = render(<SquadView model={model(thread('ada'))} selectedId={null} onSelect={vi.fn()} projectWork={work} />);
  await screen.findByRole('group', { name: 'Walk Bramblewick' });
  await waitFor(() => expect(gates().filter(gate => !gate.name.startsWith('HOME')).length).toBe(3));
  const before = gates();
  rerender(<SquadView model={model(thread('ada'), thread('bea'))} selectedId={null} onSelect={vi.fn()} projectWork={work} />);
  await waitFor(() => expect(gates().some(gate => gate.name.startsWith('HOME'))).toBe(true));
  const after = gates();
  for (const gate of before) expect(after, gate.name).toContainEqual(gate);
  expect(new Set(after.map(gate => gate.lot)).size).toBe(after.length);
});
