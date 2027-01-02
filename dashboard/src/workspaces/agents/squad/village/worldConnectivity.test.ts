import { expect, it } from 'vitest';
import { districtSurvey } from '../../../../../scripts/bramblewick-index/districts.ts';
import type { RepositoryEntry } from '../model.ts';
import { districtRoute, regionStreet, siteColumn, streetFork, type DistrictSite } from './coastalDistrict.ts';
import { landCoast } from './landClaims.ts';
import { brush } from './paint.ts';
import { sharedRegions } from './worldPlan.ts';

type Survey = ReturnType<typeof districtSurvey>;
const place = ({ x, y, z, lane, side }: DistrictSite) => [x, y, z, lane, side].join();

function repository(random: () => number, name: string) {
  const paths = [name + '.md'];
  for (let i = Math.floor(random() * 7); i >= 0; i--) {
    let folder = 'p' + i;
    paths.push(folder + '/package.json');
    for (let depth = Math.floor(random() * 4); depth >= 0; depth--) {
      for (let f = Math.floor(random() ** 3 * 260); f >= 0; f--) paths.push(`${folder}/f${f}.ts`);
      folder += '/d' + depth;
    }
  }
  return paths;
}

function doors(id: string, survey: Survey, table: ReturnType<typeof sharedRegions>) {
  const entries = [...survey.parcels].map(([path, parcel]): RepositoryEntry =>
    ({ path, parcel, folder: false, files: 1, changed: 0, extension: '.ts' }));
  return regionStreet({ id, label: id, group: 'host' }, id + '-tree', entries, table, 0);
}

it.each(Array.from({ length: 40 }, (_, seed) => seed + 1))('routes between the doors of three seeded projects without a jump or an overlap (seed %i)', seed => {
  const random = brush(seed), ids = ['a', 'b', 'c'];
  const coast = landCoast();
  const paths = new Map(ids.map(id => [id, repository(random, id)]));
  const surveys = new Map(ids.map(id => [id, districtSurvey(paths.get(id)!)]));
  for (const [i, id] of ids.entries()) coast.adopt(id, coast.propose(id, paths.get(id)!.length, i + 1));
  const claims = () => ids.map(id => [id, coast.get(id)!] as const);
  const settle = () => {
    for (const id of ids) {
      const last = Math.max(...[...surveys.get(id)!.parcels.values()].map(parcel => Math.floor(parcel % 2 ** 40 / 12))) + 1;
      while (sharedRegions(claims()).land.get(id)!.reduce((rows, run) => rows + run.bands * run.width * 8, 0) < last) {
        const more = coast.propose(id, paths.get(id)!.length, 9, true);
        expect(more).not.toBe(coast.get(id));
        coast.adopt(id, more);
      }
    }
  };
  settle();
  const world = (order = claims()) => ids.flatMap(id => doors(id, surveys.get(id)!, sharedRegions(order)));
  const sites = world();
  expect(sites).toHaveLength(ids.reduce((sum, id) => sum + surveys.get(id)!.parcels.size, 0));
  // A second device hears the same claims in another order.
  expect(world([...claims()].reverse()).map(place)).toEqual(sites.map(place));

  // No two doorsteps are nearer than neighbouring gardens. Compare within a grid of that size.
  const cells = new Map<string, DistrictSite[]>();
  for (const site of sites) {
    const cx = Math.floor(site.x / 5), cz = Math.floor(site.z / 5);
    for (const dx of [-1, 0, 1]) for (const dz of [-1, 0, 1])
      for (const other of cells.get(`${cx + dx},${cz + dz}`) ?? [])
        if (Math.hypot(site.x - other.x, site.z - other.z) < 4.9) throw new Error(`${site.label} overlaps ${other.label}`);
    const key = `${cx},${cz}`;
    cells.set(key, [...cells.get(key) ?? [], site]);
  }

  // Walk between random doors: back to the fork, then on. No step may jump.
  const point = (site: DistrictSite, distance: number) =>
    districtRoute(site).position({ path: site.key, distance, side: 0, facing: 1 }).at;
  const columns = new Set<number>();
  for (let i = 0; i < 25; i++) {
    const from = sites[Math.floor(random() * sites.length)]!, to = sites[Math.floor(random() * sites.length)]!;
    const fork = streetFork(from, to), trip = `${from.label} → ${to.label}`;
    columns.add(siteColumn(to));
    expect(point(from, fork).distanceTo(point(to, fork)), trip).toBeLessThan(1e-6);
    const route = districtRoute(to);
    expect(point(to, route.length).distanceTo({ x: to.x, y: to.y, z: to.z } as never), trip).toBeLessThan(1e-9);
    let last = point(to, fork);
    for (let d = fork; d < route.length + .05; d += .05) {
      const at = point(to, Math.min(d, route.length));
      if (at.distanceTo(last) > .85) throw new Error(`${trip} jumps at ${d}`);
      last = at;
    }
  }
  if (sites.length > 1500) expect(columns.size).toBeGreaterThan(1);

  // One project grows past its land. Every door already standing keeps its place.
  const before = new Map(sites.map(site => [site.key, place(site)]));
  paths.set('b', [...paths.get('b')!, ...Array.from({ length: 900 }, (_, i) => 'grown/g' + i + '.ts')]);
  surveys.set('b', districtSurvey(paths.get('b')!, { previous: surveys.get('b')! }));
  coast.adopt('b', coast.propose('b', paths.get('b')!.length, 10));
  settle();
  const after = new Map(world().map(site => [site.key, place(site)]));
  for (const [key, at] of before) if (after.get(key) !== at) throw new Error('a door moved: ' + key);
  expect(new Set(after.values()).size).toBe(after.size);
});
