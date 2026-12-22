import { describe, expect, it } from 'vitest';
import { districtPlan, parcelLand } from '../../../../../scripts/bramblewick-index/districts.mjs';
import type { RepositoryEntry, TravelPlace } from '../model.ts';
import { districtPlaces, districtRoute, gateAddress, placeTable, regionStreet, standsOn, surveySize, type DistrictSite } from './coastalDistrict.ts';
import { landTable } from './landTable.testHelper.ts';
import { censusRows } from './landClaims.ts';
import { bandLanes, bandSpan, claimLand, estateOf, gateLot, laneIndex, laneOwner, placeAt, regionTable, terracePlace,
  type RegionTable } from './worldPlan.ts';

const placeOf = (site: Pick<DistrictSite, 'x' | 'lane'>) => placeAt(site.x, site.lane);
const isShore = (z: number) => laneIndex(z) % bandSpan === 0;
const place = (id: string): TravelPlace => ({ id, label: id, group: 'Team' });

/** A whole census, entered page by page the way a walker reads it. */
function census(paths: readonly string[]) {
  const plan = districtPlan(paths) as Map<string, number>;
  const folders = new Set(paths.flatMap(path => path.split('/').slice(0, -1)
    .map((_, i, parts) => parts.slice(0, i + 1).join('/'))));
  return [...plan].map(([path, parcel]): RepositoryEntry => ({
    path, parcel, folder: folders.has(path), files: 1, changed: 0, extension: folders.has(path) ? '' : '.ts',
  }));
}
const pages = <T,>(rows: readonly T[], size: number) =>
  Array.from({ length: Math.ceil(rows.length / size) }, (_, i) => rows.slice(i * size, (i + 1) * size));

const position = (site: DistrictSite) => [site.key, site.x, site.y, site.z, site.lane, site.side].join('|');
const positions = (sites: readonly DistrictSite[]) => new Map(sites.map(site => [site.key, position(site)]));

const library = census([
  'README.md', 'package.json',
  ...Array.from({ length: 30 }, (_, i) => 'src/components/c' + i + '.tsx'),
  ...Array.from({ length: 14 }, (_, i) => 'src/lib/l' + i + '.ts'),
  ...Array.from({ length: 9 }, (_, i) => 'test/t' + i + '.test.ts'),
]);
const service = census([
  'Cargo.toml', ...Array.from({ length: 40 }, (_, i) => 'crates/core/src/m' + i + '.rs'),
  ...Array.from({ length: 5 }, (_, i) => 'docs/d' + i + '.md'),
]);
const single = census(['main.go']);
// Two worktrees of one repository nest inside each other on disk and share every relative path.
const worktree = census(['src/index.ts', 'src/a/b/c/deep.ts', 'docs/guide.md']);

const projects = ['home', 'library', 'service', 'single', 'tree-main', 'tree-nested'].map(place);
const ids = projects.map(project => project.id);
const surveyed = () => landTable(ids, 48);

function region(project: TravelPlace, checkoutId: string, entries: readonly RepositoryEntry[],
  table = surveyed(), size = surveySize) {
  let occupied = 0;
  return pages(entries, size).flatMap(page => {
    const sites = regionStreet(project, checkoutId, page, table, occupied);
    occupied += sites.length;
    return sites;
  });
}
const lots = (sites: readonly DistrictSite[]) => sites.map(position).sort();
const unbroken = (table: RegionTable, id: string) => expect(table.land.get(id), id).toHaveLength(1);

describe('world plan', () => {
  it('gives unrelated layouts, a single-file repository and nested worktrees their own unbroken land', () => {
    const table = surveyed();
    const sites = [
      ...districtPlaces(projects, { checkoutId: 'home-tree', entries: library, total: library.length, largest: [] }, 0, [], table, 'home'),
      ...region(projects[1]!, 'library-tree', library, table),
      ...region(projects[2]!, 'service-tree', service, table),
      ...region(projects[3]!, 'single-tree', single, table),
      ...region(projects[4]!, 'main', worktree, table),
      ...region(projects[5]!, 'main/.worktrees/nested', worktree, table),
    ];
    expect(new Set(sites.map(site => site.key)).size).toBe(sites.length);
    expect(new Set(sites.map(site => [site.x, site.z].join())).size).toBe(sites.length);
    for (const id of ids) unbroken(table, id);
    for (const site of sites) {
      const owner = site.region?.project.id ?? (site.entry ? 'home' : undefined);
      if (!owner) continue;
      expect(isShore(site.lane), site.label).toBe(false);
      const row = Math.floor(parcelLand((site.region?.entry ?? site.entry)!.parcel!).slot / surveySize);
      expect(laneOwner(table.land, placeOf(site)), site.label).toEqual({ id: owner, row });
      expect(standsOn(table, owner, site)).toBe(true);
      expect(ids.filter(id => standsOn(table, id, site))).toEqual([owner]);
    }
    // Between the first and last lane of an estate, no other project owns any lane.
    for (const id of ids) {
      const { band, bands, width } = table.land.get(id)![0]!;
      for (let index = band * bandSpan; index < (band + bands) * bandSpan; index++) {
        for (let column = 0; column < width; column++) expect(laneOwner(table.land, { index, column })?.id).toBe(id);
        expect(laneOwner(table.land, { index, column: width })).toBeUndefined();
      }
    }
    // Every gate stands together by the town, before any estate begins.
    const gates = sites.filter(site => site.project);
    expect(gates).toHaveLength(projects.length);
    for (const gate of gates) {
      expect(gate.lane).toBe(gateLot(table, gate.project!.id)!.lane);
      expect(laneIndex(gate.lane)).toBeLessThan(bandSpan);
      expect(ids.filter(id => standsOn(table, id, gate))).toEqual([gate.project!.id]);
    }
    // Matching relative paths in nested worktrees never share a door or a lane.
    const main = sites.filter(site => site.region?.project.id === 'tree-main');
    const nested = sites.filter(site => site.region?.project.id === 'tree-nested');
    expect(main.map(site => site.region!.entry.path)).toEqual(nested.map(site => site.region!.entry.path));
    expect(main.some(a => nested.some(b => a.lane === b.lane && placeOf(a).column === placeOf(b).column))).toBe(false);
    // Each door is reachable from the square along the surveyed walk.
    for (const site of sites) {
      const road = districtRoute(site);
      const { at } = road.position({ path: site.key, distance: road.length, side: 0, facing: 1 });
      expect(at.distanceTo({ x: site.x, y: site.y, z: site.z } as never)).toBeLessThan(1e-9);
    }
  });

  it('gives a door one key and one place whichever project is active', () => {
    const table = surveyed();
    const checkout = (id: string) => ({ checkoutId: id + '-tree', entries: library, total: library.length, largest: [] });
    for (const project of projects) {
      const active = districtPlaces(projects, checkout(project.id), 0, [], table, project.id);
      const visited = [...districtPlaces(projects, undefined, 0, [], table, 'service'),
        ...region(project, project.id + '-tree', library, table)];
      expect(lots(active), project.id).toEqual(lots(visited));
      expect(lots(regionStreet(project, project.id + '-tree', library, table, 0, true)))
        .toEqual(lots(region(project, project.id + '-tree', library, table)));
    }
    // An unlisted checkout borrows coast beyond every claim.
    expect(laneOwner(table.land, terracePlace(estateOf(table, 'unlisted'), 0)!)).toBeUndefined();
  });

  it('keeps gates and estates when the registry is reordered, grows, shrinks or readmits a project', () => {
    const table = surveyed();
    expect(placeTable([...projects].reverse(), table)).toBe(table);
    expect([...regionTable([...ids].reverse()).gates].sort()).toEqual([...regionTable(ids).gates].sort());
    const visit = (at: RegionTable) => lots([...districtPlaces(projects.slice(1), undefined, 0, [], at),
      ...region(projects[1]!, 'library-tree', library, at), ...region(projects[2]!, 'service-tree', service, at)]);
    const crowd = Array.from({ length: 40 }, (_, i) => 'crowd-' + i);
    let grown = regionTable([...ids, ...crowd], table);
    for (const id of crowd) grown = claimLand(grown, id, 100);
    expect(visit(grown)).toEqual(visit(table));
    const returned = regionTable(ids, regionTable(ids.slice(1), grown));
    expect(visit(returned)).toEqual(visit(table));
  });

  it('continues an outgrown project in one annex without moving a door', () => {
    const table = surveyed();
    const before = lots(region(projects[1]!, 'library-tree', library, table));
    const grown = claimLand(table, 'library', 49);
    expect(lots(region(projects[1]!, 'library-tree', library, grown))).toEqual(before);
    expect(grown.land.get('library')).toHaveLength(2);
    for (const id of ids.filter(id => id !== 'library')) expect(grown.land.get(id)).toBe(table.land.get(id));
    expect(terracePlace(table.land.get('library')!, 48)).toBeUndefined();
    const annex = terracePlace(grown.land.get('library')!, 48)!;
    expect(laneOwner(table.land, annex)).toBeUndefined();
    expect(laneOwner(grown.land, annex)).toEqual({ id: 'library', row: 48 });
    expect(claimLand(grown, 'library', 50)).toBe(grown);
  });

  it('sizes a claim from the census with room to spare, so real layouts need no annex', () => {
    for (const entries of [library, service, single, worktree]) {
      const files = entries.filter(entry => !entry.folder).length;
      const last = Math.max(...entries.map(({ parcel }) => Math.floor(parcelLand(parcel!).slot / surveySize)));
      expect(censusRows(files)).toBeGreaterThanOrEqual(last + 1);
      unbroken(claimLand(regionTable(['a']), 'a', censusRows(files)), 'a');
    }
  });

  it('keeps every visited door when a neighbour streams out and back, or pages arrive in sixes or twelves', () => {
    const table = surveyed();
    const twelves = region(projects[1]!, 'library-tree', library, table, 12);
    const sixes = region(projects[1]!, 'library-tree', library, table, 6);
    expect(positions(sixes)).toEqual(positions(twelves));
    const firstPage = region(projects[1]!, 'library-tree', library.slice(0, 6), table, 6);
    for (const site of firstPage) expect(position(site)).toBe(positions(twelves).get(site.key));
    const neighbour = region(projects[2]!, 'service-tree', service, table);
    const again = region(projects[2]!, 'service-tree', [...service].reverse(), table);
    expect(positions(again)).toEqual(positions(neighbour));
    expect(positions(region(projects[1]!, 'library-tree', library, table))).toEqual(positions(twelves));
  });

  it('keeps the checkout and other regions in place when residents arrive or leave', () => {
    const table = surveyed();
    const census = { checkoutId: 'home-tree', entries: library, total: library.length, largest: [] };
    const homes = (count: number) => Array.from({ length: count }, (_, slot) =>
      ({ id: 'home-' + slot, label: 'Home ' + slot, style: 'cottage' as const, slot }));
    const quiet = districtPlaces(projects.slice(1), census, 0, [], table, 'home');
    const busy = districtPlaces(projects.slice(1), census, 0, homes(40), table, 'home');
    const kept = positions(busy);
    for (const site of quiet) expect(kept.get(site.key)).toBe(position(site));
    // Homes line the shores of their own project's estate.
    const residents = busy.filter(site => site.home);
    expect(residents).toHaveLength(40);
    for (const site of residents) {
      expect(isShore(site.lane)).toBe(true);
      expect(laneOwner(table.land, placeOf(site))).toEqual({ id: 'home' });
    }
    expect(new Set(busy.map(site => [site.x, site.z].join())).size).toBe(busy.length);
  });

  it('keeps a hundred and fifty gates distinct, in town first and then on the shore of each project', () => {
    const many = Array.from({ length: 150 }, (_, i) => 'project-' + i);
    const first = claimLand(regionTable(many.slice(0, 100)), 'project-0', bandLanes);
    // The town holds 108 gates. A later project gets one once its land is claimed.
    const crowded = regionTable(many, first);
    expect(many.filter(id => !gateLot(crowded, id))).toHaveLength(42);
    const table = many.reduce((at, id) => claimLand(at, id, bandLanes), crowded);
    const lotsOf = (at: RegionTable, among: readonly string[]) => among.map(id => JSON.stringify(gateLot(at, id)));
    expect(new Set(lotsOf(table, many)).size).toBe(many.length);
    expect(lotsOf(table, many.slice(0, 100))).toEqual(lotsOf(first, many.slice(0, 100)));
    expect(table.land.get('project-0')).toEqual(first.land.get('project-0'));
    for (const [i, id] of many.entries()) {
      const { lane, column } = gateLot(table, id)!;
      expect(laneOwner(table.land, { index: laneIndex(lane), column })?.id).toBe(table.gates.get(id)! < 108 ? undefined : many[i]);
    }
    const sites = districtPlaces(many.map(place), undefined, 0, [], table);
    expect(sites.map(site => site.key)).toContain(gateAddress('project-149'));
    expect(new Set(sites.map(site => [site.x, site.z].join())).size).toBe(many.length);
  });
});
