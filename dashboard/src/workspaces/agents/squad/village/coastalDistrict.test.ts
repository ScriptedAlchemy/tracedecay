import { expect, it } from 'vitest';
import { avenue, districtPlaces, districtRoute } from './coastalDistrict.ts';
import type { RepositoryEntry } from '../model.ts';

function entries(start: number, count: number): RepositoryEntry[] {
  return Array.from({ length: count }, (_, i) => ({
    path: 'package-' + (start + i), folder: true, files: 30 + i, changed: 0, extension: '.ts',
  }));
}

const first = { checkoutId: 'checkout', branch: 'main', total: 24, largest: [], entries: entries(0, 12) };
const second = { ...first, entries: entries(12, 12) };
const east = { id: 'east', label: 'repo', group: 'family' };
const west = { ...east, id: 'west' };

it('anchors local and project lanes across visits, branch changes, pagination and duplicate names', () => {
  const featured = { ...second.entries[5]!, ordinal: 17 };
  const locals = districtPlaces([east, west], first).slice(0, 12);
  const all = districtPlaces([east, west], { ...first, largest: [featured] });
  const later = districtPlaces([west, east], second, 12);
  const switched = { ...first, branch: 'feature' };
  expect(districtPlaces([east, west], switched).slice(0, 12)).toEqual(locals);
  expect(all.slice(0, 12)).toEqual(locals);
  expect(all[12]).toMatchObject({ key: later[5]!.key, x: later[5]!.x, z: later[5]!.z });
  expect(all.slice(-2)).toEqual(later.slice(-2));
  expect(new Set(all.map(site => [site.x, site.z].join(','))).size).toBe(all.length);
  expect(new Set(all.map(site => site.label)).size).toBe(all.length);
  expect(districtPlaces([], { ...first, checkoutId: 'elsewhere' })[0]!.key).not.toBe(locals[0]!.key);
});

it('walks from the square to each distinct door and follows the rendered grade', () => {
  const all = districtPlaces([east, west], first);
  for (const site of all) {
    const road = districtRoute(site);
    const pose = { path: site.key, side: 0, distance: 0, facing: 1 as const };
    const start = road.position(pose).at;
    expect(start.length()).toBe(0);
    for (let i = 0; i <= 100; i++) {
      const { at } = road.position({ ...pose, distance: i * road.length / 100 });
      expect(at.y).toBeCloseTo(road.floor(at.x, at.z));
    }
    const end = road.position({ ...pose, distance: road.length }).at;
    expect(end.x).toBeCloseTo(site.x);
    expect(end.z).toBeCloseTo(site.z);
    expect(end.y).toBeCloseTo(site.y);
  }
});

it('winds past the same plots on a shared street before turning into opposite gates', () => {
  const sites = districtPlaces([], first);
  const a = districtRoute(sites[10]!);
  const b = districtRoute(sites[11]!);
  const offsets = [];
  for (let x = -5; x >= -29; x -= .25) {
    const pose = { distance: (a.site.lane + avenue - x) / 16, side: 0, facing: 1 as const };
    const at = a.position({ ...pose, path: a.path }).at;
    expect(b.position({ ...pose, path: b.path }).at).toEqual(at);
    offsets.push(at.z - a.site.lane);
  }
  expect(Math.max(...offsets)).toBeGreaterThan(1);
  expect(Math.min(...offsets)).toBeLessThan(-1);
});
