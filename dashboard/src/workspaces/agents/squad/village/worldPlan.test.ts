import { describe, expect, it } from 'vitest';
import { districtPlan } from '../../../../../scripts/bramblewick-index/districts.mjs';
import type { RepositoryEntry, TravelPlace } from '../model.ts';
import { districtPlaces, districtRoute, placeTable, regionStreet, surveySize, type DistrictSite } from './coastalDistrict.ts';
import { laneSpacing, firstLane } from './avenue.ts';
import { bandLanes, bandSpan, homeSlot, regionTable, shoreLane, terraceLane, type RegionTable } from './worldPlan.ts';

const laneIndex = (z: number) => Math.round((z - firstLane) / laneSpacing);
const isShore = (z: number) => laneIndex(z) >= 0 && laneIndex(z) % bandSpan === 0;
/** Which band, and therefore which region slot, owns a lane. */
function bandOf(table: RegionTable, z: number) {
  const band = Math.floor(laneIndex(z) / bandSpan);
  return { band, slot: band % table.capacity, chunk: Math.floor(band / table.capacity) };
}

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

function region(project: TravelPlace, checkoutId: string, entries: readonly RepositoryEntry[],
  table = placeTable(projects, 'home'), size = surveySize) {
  let occupied = 0;
  return pages(entries, size).flatMap(page => {
    const sites = regionStreet(project, checkoutId, page, table, occupied);
    occupied += sites.length;
    return sites;
  });
}

const projects = ['home', 'library', 'service', 'single', 'tree-main', 'tree-nested'].map(place);

describe('world plan', () => {
  it('gives unrelated layouts, a single-file repository and nested worktrees their own land', () => {
    const table = placeTable(projects, 'home');
    const sites = [
      ...districtPlaces(projects, { checkoutId: 'home-tree', entries: library, total: library.length, largest: [] }, 0, [], table),
      ...region(projects[1]!, 'library-tree', library, table),
      ...region(projects[2]!, 'service-tree', service, table),
      ...region(projects[3]!, 'single-tree', single, table),
      ...region(projects[4]!, 'main', worktree, table),
      ...region(projects[5]!, 'main/.worktrees/nested', worktree, table),
    ];
    expect(new Set(sites.map(site => site.key)).size).toBe(sites.length);
    expect(new Set(sites.map(site => [site.x, site.z].join())).size).toBe(sites.length);
    // Each region's doors sit in bands that belong to that region's slot.
    for (const site of sites) {
      const owner = site.region?.project.id ?? (site.entry ? 'home' : undefined);
      if (!owner) continue;
      expect(isShore(site.lane), site.label).toBe(false);
      expect(bandOf(table, site.lane).slot, site.label).toBe(table.slots.get(owner));
    }
    // Every gate stands on the shore of its own region's first band.
    for (const gate of sites.filter(site => site.project)) {
      expect(gate.lane).toBe(shoreLane(table, table.slots.get(gate.project!.id)!));
    }
    const lone = sites.filter(site => site.region?.project.id === 'single');
    expect(lone).toHaveLength(1);
    expect(lone[0]!.lane).toBe(terraceLane(table, table.slots.get('single')!, 0));
    // Matching relative paths in nested worktrees never share a door or a lane.
    const main = sites.filter(site => site.region?.project.id === 'tree-main');
    const nested = sites.filter(site => site.region?.project.id === 'tree-nested');
    expect(main.map(site => site.region!.entry.path)).toEqual(nested.map(site => site.region!.entry.path));
    expect(main.some(a => nested.some(b => a.lane === b.lane))).toBe(false);
    // Each door is reachable from the square along the surveyed walk.
    for (const site of sites) {
      const road = districtRoute(site);
      const { at } = road.position({ path: site.key, distance: road.length, side: 0, facing: 1 });
      expect(at.distanceTo({ x: site.x, y: site.y, z: site.z } as never)).toBeLessThan(1e-9);
    }
  });

  it('keeps door, terrace and gate coordinates when the registry is reordered or the active project changes', () => {
    const forward = placeTable(projects, 'home');
    const backward = placeTable([...projects].reverse(), 'home');
    expect([...backward.slots].sort()).toEqual([...forward.slots].sort());
    const visit = (table: ReturnType<typeof placeTable>) => positions([
      ...districtPlaces(projects.slice(1), undefined, 0, [], table), ...region(projects[1]!, 'library-tree', library, table),
      ...region(projects[2]!, 'service-tree', service, table)]);
    expect(visit(backward)).toEqual(visit(forward));
    // Making another project active moves only the two projects that swap
    // with the coastal band. Each keeps its reserved band while away.
    const away = placeTable(projects, 'library');
    for (const id of ['service', 'single', 'tree-main', 'tree-nested']) expect(away.slots.get(id)).toBe(forward.slots.get(id));
    expect(away.slots.get('library')).toBe(homeSlot);
    expect(regionTable(projects.map(p => p.id)).slots.get('home')).not.toBe(homeSlot);
    expect(new Set(away.slots.values()).size).toBe(projects.length);
  });

  it('keeps every visited door when a neighbour streams out and back, or pages arrive in sixes or twelves', () => {
    const table = placeTable(projects, 'home');
    const twelves = region(projects[1]!, 'library-tree', library, table, 12);
    const sixes = region(projects[1]!, 'library-tree', library, table, 6);
    expect(positions(sixes)).toEqual(positions(twelves));
    // A partial read covers the same doors as the complete one.
    const firstPage = region(projects[1]!, 'library-tree', library.slice(0, 6), table, 6);
    for (const site of firstPage) expect(position(site)).toBe(positions(twelves).get(site.key));
    // Streaming a neighbouring region out and back is a fresh read of the same census.
    const neighbour = region(projects[2]!, 'service-tree', service, table);
    const again = region(projects[2]!, 'service-tree', [...service].reverse(), table);
    expect(positions(again)).toEqual(positions(neighbour));
    expect(positions(region(projects[1]!, 'library-tree', library, table))).toEqual(positions(twelves));
  });

  it('keeps the checkout and other regions in place when residents arrive or leave', () => {
    const table = placeTable(projects, 'home');
    const census = { checkoutId: 'home-tree', entries: library, total: library.length, largest: [] };
    const homes = (count: number) => Array.from({ length: count }, (_, slot) =>
      ({ id: 'home-' + slot, label: 'Home ' + slot, style: 'cottage' as const, slot }));
    const quiet = districtPlaces(projects.slice(1), census, 0, [], table);
    const busy = districtPlaces(projects.slice(1), census, 0, homes(40), table);
    const kept = positions(busy);
    for (const site of quiet) expect(kept.get(site.key)).toBe(position(site));
    // Homes line the coastal band's shores and never enter another region.
    for (const site of busy.filter(site => site.home)) {
      expect(isShore(site.lane)).toBe(true);
      expect(bandOf(table, site.lane).slot).toBe(homeSlot);
    }
    expect(new Set(busy.map(site => [site.x, site.z].join())).size).toBe(busy.length);
  });

  it('moves another region only on a band collision or a new capacity tier', () => {
    const ids = Array.from({ length: 40 }, (_, i) => 'project-' + i);
    const base = regionTable(ids.slice(0, 20));
    const grown = regionTable(ids.slice(0, 25));
    expect(grown.capacity).toBe(base.capacity);
    const moved = ids.slice(0, 20).filter(id => grown.slots.get(id) !== base.slots.get(id));
    // Linear probing displaces only a chain that starts at a newcomer's band.
    const shifted = new Set([...ids.slice(20, 25), ...moved]);
    for (const id of moved) {
      const before = base.slots.get(id)!;
      expect([...shifted].some(other => grown.slots.get(other) === before)).toBe(true);
    }
    expect(moved.length).toBeLessThan(5);
    const removed = regionTable(ids.slice(0, 20).filter(id => id !== 'project-3'));
    expect(ids.slice(0, 20).filter(id => id !== 'project-3' && removed.slots.get(id) !== base.slots.get(id)).length)
      .toBeLessThan(3);
  });

  it('interleaves a large region band by band and keeps every terrace above its shore', () => {
    const table = placeTable(projects, 'home');
    const slot = table.slots.get('library')!;
    const lanes = Array.from({ length: 3 * bandLanes }, (_, row) => terraceLane(table, slot, row));
    expect(new Set(lanes).size).toBe(lanes.length);
    for (const [row, lane] of lanes.entries()) {
      const index = laneIndex(lane);
      expect(index % bandSpan).toBe(1 + row % bandLanes);
      expect(bandOf(table, lane)).toEqual({ band: Math.floor(row / bandLanes) * table.capacity + slot,
        slot, chunk: Math.floor(row / bandLanes) });
    }
  });
});
