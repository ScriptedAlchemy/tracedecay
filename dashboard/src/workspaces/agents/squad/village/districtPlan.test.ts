import { expect, it } from 'vitest';
import { districtPlan, parcelLand } from '../../../../../scripts/bramblewick-index/districts.mjs';
import { districtPlaces, districtRoute, regionStreet } from './coastalDistrict.ts';
import { landTable } from './landTable.testHelper.ts';

const row = (parcel: number) => Math.floor(parcelLand(parcel).slot / 12);
const project = { id: 'work', label: 'work', group: 'here' };
const table = landTable(['home', project.id, 'other'], 400);

it('keeps a folder, its children and their visiting copies distinct across arbitrary survey windows', () => {
  const files = ['index', ...Array.from({ length: 200 }, (_, i) => 'a/b/' + i),
    ...Array.from({ length: 60 }, (_, i) => 'c/' + i + '/nested/index')];
  const plan = districtPlan(files);
  expect(districtPlan([...files].reverse())).toEqual(plan);
  const entries = [...plan].map(([path, parcel]) => ({
    path, parcel, folder: !files.includes(path), files: 1, changed: 0, extension: '',
  }));
  expect(new Set(plan.values()).size).toBe(entries.length);
  const present = new Set<string>();
  const census = { checkoutId: 'home', total: entries.length, largest: [] };
  for (const [i, entry] of entries.entries()) {
    const { path, parcel } = entry;
    const owner = path.slice(0, path.lastIndexOf('/'));
    if (path.includes('/')) expect(row(parcel)).toBeGreaterThan(row(plan.get(owner)!));
    const first = districtPlaces([], { ...census, entries: [entry] }, i, [], table)[0]!;
    expect(districtPlaces([], { ...census, entries: [entry] }, 0, [], table)[0]).toEqual(first);
    const abroad = (offset: number) => regionStreet(project, 'work', [entry], table, offset)[0]!;
    expect(abroad(i)).toEqual(abroad(entries.length - i));
    for (const site of [first, abroad(i), regionStreet({ ...project, id: 'other' }, 'other', [entry], table, 0)[0]!]) {
      const position = [site.x, site.y, site.z].join(',');
      expect(present.has(position)).toBe(false);
      present.add(position);
      const route = districtRoute(site);
      const { at } = route.position({ path: site.key, distance: route.length, side: 0, facing: 1 });
      expect(at.toArray()).toEqual([site.x, site.y, site.z]);
    }
  }
});

it('reserves room for a large estate without changing the addresses on selection or graph refresh', () => {
  const paths = Array.from({ length: 4161 }, (_, i) => 'lib/' + i);
  const plan = districtPlan([...paths, 'readme']);
  const lots = [...plan.values()].map(parcel => parcelLand(parcel).slot);
  const estate = parcelLand(plan.get('lib')!).slot;
  expect(Math.floor(estate / 2)).toBe(1);
  expect(lots).not.toContain(estate - 2);
  expect(lots).not.toContain(estate + 2);
  expect(plan.size).toBe(4163);
  expect(parcelLand(districtPlan(['entry']).get('entry')!).slot).toBeLessThan(2);
});
