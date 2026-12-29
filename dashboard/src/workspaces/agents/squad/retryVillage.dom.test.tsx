import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SquadView } from './SquadView.tsx';
import { districtRoute, type DistrictSite } from './village/coastalDistrict.ts';
import { addresses, coastalRoute } from './village/coastalRoutes.ts';
import './village/CoastalWalk.tsx';

// Only the GPU parts are replaced; the walk, the village and the survey are real.
vi.mock('./village/world.ts', () => ({ mountWorld: vi.fn(() => ({ update() {}, reset() {}, presence() {}, visit() {}, close() {},
  streets: () => ({ seed: 12, renderer: {}, wake() {}, release() {}, clearSoftwareFrame() {} }), viewpoint: () => ({ x: 0, y: 0, z: 0, width: 10 }) })) }));
vi.mock('./village/coastalScene.ts', () => ({ *raiseCoast() {}, coastalScene: (...args: unknown[]) => ({
  updateDistrict: (sites: DistrictSite[]) => [...addresses.map(coastalRoute), ...sites.map(districtRoute)], depart: () => true,
  room(_v?: unknown, status?: (s: string) => void) { status?.('ready'); }, pickDefinition() {}, position() { (args[5] as () => void)(); return 0; },
  explore() {}, cast() {}, signs() {}, attend() {}, relabel() {}, moor: () => false, close() {} }) }));

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
});
afterEach(() => { vi.unstubAllGlobals(); });

const entry = (path: string, folder = false) => ({ path, folder, files: folder ? 3 : 1, changed: 0, extension: folder ? '.md' : '.ts' });
const page = (entries: ReturnType<typeof entry>[]) => ({ checkoutId: 'project', branch: 'main', head: 'head', baseline: null, shallow: false,
  count: entries.length, total: entries.length, partial: false, observedAt: 1, tips: [], changes: [], entries, largest: [] });
const live = { scope: 'example-project', actors: [], requests: [], operations: [],
  coverage: { actors: 'complete', operations: 'complete', requests: 'complete', stale: false, reasons: [] } };

describe('Retry village', () => {
  for (const how of ['a folder opened under File doors', 'a folder entered on foot']) {
    it('mounts the new walk at the root street after ' + how, async () => {
      const readMap = async ({ directory }: { directory: string }) =>
        page(directory ? [entry('lib/left.ts')] : [entry('lib', true), entry('main.ts')]);
      const { container } = render(<SquadView model={live as never} selectedId={null} onSelect={vi.fn()}
        projectWork={{ startOnFoot: true, readMap } as never} />);
      const walk = async () => {
        const el = await screen.findByRole('group', { name: 'Walk Bramblewick' });
        await waitFor(() => expect(el.getAttribute('aria-disabled')).toBeNull());
        return el;
      };
      const names = (el: HTMLElement) => [...el.querySelectorAll('option')].map(o => o.textContent ?? '').filter(t => /lib|main/.test(t));
      let el = await walk();
      await waitFor(() => expect(names(el)).toContain('main.ts'));
      if (how === 'a folder entered on foot') {
        fireEvent.change(within(el).getByRole('combobox', { name: 'Village footpath' }), { target: { value: JSON.stringify(['path', 'project', 'lib']) } });
        fireEvent.click(within(el).getByRole('button', { name: 'Go to gate' }));
        fireEvent.click(within(el).getByRole('button', { name: 'Enter folder' }));
        await waitFor(() => expect(names(el)).toContain('lib/left.ts'));
      }
      fireEvent(container.querySelector('canvas')!, new Event('webglcontextlost'));
      await screen.findByText(/3D is unavailable/);
      if (how === 'a folder opened under File doors') {
        fireEvent.click(screen.getByRole('button', { name: 'File doors' }));
        fireEvent.click(await screen.findByRole('button', { name: 'Folder · lib' }));
        await screen.findByText('lib/left.ts');
      }
      fireEvent.click(screen.getByRole('button', { name: 'Retry village' }));
      if (!screen.queryByRole('group', { name: 'Walk Bramblewick' })) fireEvent.click(screen.getByRole('button', { name: 'Walk Bramblewick' }));
      el = await walk();
      await waitFor(() => expect(names(el)).toContain('main.ts'));
      expect(within(el).queryByRole('button', { name: 'Retry directory' })).toBeNull();
    });
  }
});
