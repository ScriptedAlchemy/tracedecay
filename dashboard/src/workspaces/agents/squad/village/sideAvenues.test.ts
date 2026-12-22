import * as T from 'three';
import { afterEach, expect, it } from 'vitest';
import type { RepositoryEntry } from '../model.ts';
import { avenueColumn, avenuePitch, laneSpacing } from './avenue.ts';
import { districtPlaces, districtRoute, laneBend, surveySize, streetFork, streetHeight, type DistrictSite } from './coastalDistrict.ts';
import { coastalStreets } from './coastalStreets.ts';
import { creekWater, creeksBetween } from './streetCreeks.ts';
import { avenueX } from './streetDistance.ts';
import { streetWalking } from './streetWalking.ts';
import { dispose, v, walkableLayer } from './models.ts';
import { bandLanes, crossLane, landShape, placeAt, terracePlace, type RegionTable } from './worldPlan.ts';

const table: RegionTable = { gates: new Map([['app', 0]]), land: new Map([['app', [{ band: 1, bands: 2, width: 3 }]]]) };
const cells = 6;
// One hill lies over the second and third avenue of the first band, another over the last of the second.
const hills = [[1, 3, 12], [5, 6, 7]] as const;
/** One street in every cell of a two by three block, with homes along each cross street. */
function block() {
  const entries = Array.from({ length: cells }, (_, cell) => [0, 4, 7].flatMap(row => [0, 1, 11].map((door): RepositoryEntry => ({
    path: `cell-${cell}-${row}-${door}.ts`, extension: '.ts', files: 1, changed: 0, folder: false,
    parcel: (cell * bandLanes + row) * surveySize + door,
  })))).flat();
  const homes = Array.from({ length: cells * 11 }, (_, slot) =>
    ({ id: 'home-' + slot, label: 'Home ' + slot, style: 'cottage' as const, slot }));
  return districtPlaces([], { checkoutId: 'tree', entries, total: entries.length, largest: [], hills }, 0, homes, table, 'app');
}

const closing: (() => void)[] = [];
afterEach(() => { for (const close of closing.splice(0)) close(); });
function mounted(sites: readonly DistrictSite[]) {
  const scene = new T.Scene(), paving = new T.MeshBasicMaterial();
  const streets = coastalStreets(scene, 17, paving);
  streets.update(sites, [], landShape(table, new Map([['app', hills]])));
  closing.push(() => { streets.release(); dispose(scene); paving.dispose(); });
  const ray = new T.Raycaster(v(), v(0, -1, 0));
  // Skip meshes that cannot be under the ray. The scene only changes on focus.
  let parts: { mesh: T.Mesh; bounds: T.Box3 }[] = [];
  return {
    scene, streets, paving,
    focus(at: T.Vector3) {
      const changed = streets.focus(at, '');
      if (!changed) return false;
      scene.updateMatrixWorld(true);
      parts = [];
      scene.traverseVisible(mesh => { if (mesh instanceof T.Mesh) parts.push({ mesh, bounds: new T.Box3().setFromObject(mesh) }); });
      return true;
    },
    down(x: number, z: number, layer = 0) {
      ray.layers.set(layer);
      ray.ray.origin.set(x, 48, z);
      return ray.intersectObjects(parts.filter(({ bounds: { min, max } }) =>
        min.x <= x && x <= max.x && min.z <= z && z <= max.z).map(({ mesh }) => mesh), false)[0];
    },
  };
}

it('stands every door of a block on its own avenue, clear of the cross streets', () => {
  const sites = block();
  expect(new Set(sites.map(site => avenueColumn(site.x, site.lane)))).toEqual(new Set([0, 1, 2]));
  for (const [i, site] of sites.entries()) {
    const at = placeAt(site.x, site.lane);
    if (site.entry) expect(at).toEqual(terracePlace(table.land.get('app')!, Math.floor(site.entry.parcel! / surveySize)));
    for (const other of sites.slice(i + 1))
      expect(Math.hypot(site.x - other.x, site.z - other.z), site.label + ' and ' + other.label).toBeGreaterThan(5);
    const road = districtRoute(site);
    const end = road.position({ path: site.key, distance: road.length, side: 0, facing: 1 }).at;
    expect(end.distanceTo(v(site.x, site.y, site.z))).toBeLessThan(1e-9);
    if (!i) continue;
    // Two roads agree up to the point where they part, and nowhere past it.
    const before = districtRoute(sites[i - 1]!), fork = streetFork(sites[i - 1]!, site);
    const point = (route: typeof road, distance: number) => route.position({ path: route.path, distance, side: 0, facing: 1 }).at;
    expect(point(road, fork).distanceTo(point(before, fork)), site.label).toBeLessThan(1e-6);
    if (fork + .06 < Math.min(road.length, before.length))
      expect(point(road, fork + .06).distanceTo(point(before, fork + .06)), site.label).toBeGreaterThan(.05);
  }
});

const doors = [
  ...[1, 2, 4, 5].map(cell => ({ door: `a file on cell ${cell}`, find: (site: DistrictSite) => !!site.entry?.path.includes(`cell-${cell}-${cell % 2 ? 4 : 7}-11`) })),
  ...[12, 21, 33, 43].map(slot => ({ door: `home ${slot}`, find: (site: DistrictSite) => site.home?.slot === slot })),
];
it.each(doors)('paves every step from the coast avenue to $door', ({ find }) => {
  const sites = block();
  const { focus, down, paving } = mounted(sites);
  const site = sites.find(find)!, road = districtRoute(site);
  let last: T.Vector3 | undefined, side = .012;
  for (let distance = streetFork(site, sites[0]!) - .2; distance < road.length + .02; distance += .04) {
    // Alternate between the two edges of the path, which hold the narrowest footing.
    side = -side;
    const { at } = road.position({ path: site.key, distance: Math.min(distance, road.length), side, facing: 1 });
    if (last) expect(at.distanceTo(last), site.label).toBeLessThan(1.4);
    last = at;
    focus(at);
    const hit = down(at.x, at.z);
    const label = [site.label, side, ...at.toArray().map(n => n.toFixed(2)), hit?.object.name, hit?.point.y.toFixed(3)].join(' ');
    expect((hit?.object as T.Mesh | undefined)?.material === paving, label).toBe(true);
    expect(Math.abs(hit!.point.y - at.y), label).toBeLessThan(.02);
  }
});

it('stands a hill under its own avenues, level with every cross street and creek', () => {
  const sites = block(), door = (cell: number, row: number) => sites.find(site => site.entry?.path === `cell-${cell}-${row}-0.ts`)!;
  const level = streetHeight(door(0, 0).lane);
  // The coast avenue stays in the valley. The crest is four lanes up, so the fifth is a little lower.
  expect([0, 4, 7].map(row => door(0, row).y - streetHeight(door(0, row).lane))).toEqual([0, 0, 0]);
  for (const cell of [1, 2]) expect(door(cell, 4).y - level).toBeCloseTo(9.6, 6);
  expect(door(5, 4).y - level).toBeCloseTo(5.6, 6);
  for (const site of sites) if (site.home) expect(site.y).toBe(streetHeight(site.lane));
  // The steepest road climbs one in five, down to the creek as well.
  for (let lane = door(1, 0).lane - laneSpacing; lane < door(1, 7).lane + laneSpacing; lane += .25)
    expect(Math.abs(streetHeight(lane + .25, 12) - streetHeight(lane, 12)) / .25, String(lane)).toBeLessThan(.2);
  for (const zc of creeksBetween(door(0, 0).lane, door(3, 7).lane + laneSpacing)) for (let dz = -3; dz <= 3; dz += .25)
    expect(streetHeight(zc + dz, 12)).toBe(streetHeight(zc + dz));
});

it('keeps the hillside under a cross street where a hill begins beyond it', () => {
  const sites = block();
  const { focus, scene } = mounted(sites);
  const lane = crossLane(sites.find(site => site.entry?.path === 'cell-1-0-0.ts')!.lane);
  const ray = new T.Raycaster(v(), v(0, -1, 0));
  for (const column of [0, 1]) for (let dz = -7; dz <= -3; dz++) for (let x = 6; x <= 26; x += 2) {
    const at = v(avenueX(lane + dz) + column * avenuePitch + x, 0, lane + dz);
    focus(at);
    ray.ray.origin.set(at.x, 48, at.z);
    const ground = ray.intersectObjects(scene.getObjectsByProperty('name', 'street-hillside'), false)[0];
    if (ground) expect(ground.point.y, [column, dz, x].join(' ')).toBeLessThan(streetHeight(lane) - .02);
  }
});

it('joins the lanes of a hill with grass banks instead of walls', () => {
  const sites = block();
  const lower = sites.find(site => site.entry?.path === 'cell-1-0-0.ts')!.lane;
  // Rows 0, 4 and 7 have streets. Give rows 1 to 3 one each, so every seam on the climb lies between two of them.
  const between = [1, 2, 3].flatMap(row => [0, 11].map((door): RepositoryEntry => ({ path: `extra-${row}-${door}.ts`, extension: '.ts', files: 1,
    changed: 0, folder: false, parcel: (bandLanes + row) * surveySize + door })));
  const more = districtPlaces([], { checkoutId: 'tree', entries: between, total: 6, largest: [], hills }, 0, [], table, 'app');
  const { focus, down } = mounted([...sites, ...more]);
  for (const x of [-9.3, -21.1, -33]) {
    let last: number | undefined;
    for (let z = lower + 7.6; z < lower + 3 * laneSpacing + 12; z += .2) {
      const px = avenueX(lower) + avenuePitch + x;
      focus(v(px, 8, z));
      const lane = lower + Math.round((z - lower) / laneSpacing) * laneSpacing, dz = z - lane;
      if (Math.abs(dz) < 7.6) { last = undefined; continue; }
      const y = down(px, z, walkableLayer)!.point.y;
      // One in one is steep grass. A wall would jump by more than a metre.
      if (last !== undefined) expect(Math.abs(y - last), `${x} ${z}`).toBeLessThan(.2);
      last = y;
    }
  }
});

it('keeps every strip of a cross street’s terrace in order, however far its avenues swing', () => {
  const sites = block(), { scene, focus } = mounted(sites);
  for (const site of sites.filter(site => site.home && avenueColumn(site.x, site.lane) === 2)) {
    focus(v(avenueX(site.lane) + avenuePitch, 5, site.lane));
    for (const base of scene.getObjectsByProperty('type', 'Mesh') as T.Mesh[]) {
      const { geometry } = base;
      if (!(geometry instanceof T.BoxGeometry) || !base.layers.isEnabled(walkableLayer)) continue;
      const points = geometry.getAttribute('position'), normals = new T.Vector3(), face = new T.Triangle();
      const index = geometry.index!, top = geometry.parameters.height / 2;
      for (let i = 0; i < index.count; i += 3) {
        const corners = [0, 1, 2].map(j => v().fromBufferAttribute(points, index.getX(i + j)));
        // Banks slope, so take the whole upper half and leave out the walls.
        if (corners.some(corner => corner.y < top - 2)) continue;
        const { y } = face.set(corners[0]!, corners[1]!, corners[2]!).getNormal(normals);
        // A strip that folds back over the one beside it would face down.
        if (Math.abs(y) > .3) expect(y).toBeGreaterThan(0);
      }
    }
  }
});

it.each([[0, 1], [4, 1], [7, -1]])('slopes from row %i down to the open ground of an empty lane on side %i', (row, side) => {
  const sites = block();
  const { focus, down } = mounted(sites);
  const { lane } = sites.find(site => site.entry?.path === `cell-1-${row}-0.ts`)!;
  let last: number | undefined;
  for (let away = 7; away <= 11; away += .1) {
    const z = lane + side * away, x = avenueX(z) + avenuePitch - 3;
    focus(v(x, 5, z));
    const { y } = down(x, z)!.point;
    if (last !== undefined) expect(Math.abs(y - last), away.toFixed(1)).toBeLessThan(.3);
    last = y;
  }
});

it('leaves no hole in the ground between avenues and carries each creek past them all', () => {
  const sites = block();
  const { scene, focus, down } = mounted(sites);
  const first = sites.find(site => site.entry)!.lane;
  for (const z of [first, first + 4 * laneSpacing, first + 8 * laneSpacing]) {
    for (const column of [0, 1, 2]) {
      focus(v(avenueX(z) + column * avenuePitch - 20, 5, z));
      const seams = [16.5, 17.16, 17.8, 30];
      for (const seam of column < 2 ? seams : seams.slice(0, 1)) for (let dz = -19; dz <= 19; dz += 1.9) {
        // Keep off the shared edges of the mesh, which an exact ray can slip between.
        const x = avenueX(z + dz) + column * avenuePitch + seam + .003;
        const label = [column, seam, z + dz].join(' '), hit = down(x, z + dz);
        expect(hit, label).toBeDefined();
        expect(hit!.point.y, label).toBeGreaterThan(creekWater(z) - 3);
      }
    }
  }
  const creek = creeksBetween(first, first + 9 * laneSpacing)[0]!;
  for (const column of [0, 1, 2]) {
    focus(v(avenueX(creek) + column * avenuePitch, 5, creek));
    const water: T.Object3D[] = [];
    scene.traverse(node => { if (node.name === 'creek-water') water.push(node); });
    expect(water.length).toBeGreaterThan(0);
    const ray = new T.Raycaster(v(), v(0, -1, 0));
    for (const dx of column < 2 ? [-6, 4, 12, 16, 18, 24] : [-6, 4, 12]) {
      ray.ray.origin.set(avenueX(creek) + column * avenuePitch + dx, 48, creek);
      expect(ray.intersectObjects(water)[0]?.point.y, [column, dx].join(' ')).toBeCloseTo(creekWater(creek), 3);
    }
    // The bridge deck is dry and walkable.
    expect(down(avenueX(creek) + column * avenuePitch, creek, walkableLayer)?.point.y).toBeGreaterThan(creekWater(creek) + 1);
  }
});

it('lets a free walker cross from one avenue to the next and back on foot', () => {
  const sites = block();
  const { scene, focus } = mounted(sites);
  const lane = crossLane(sites.find(site => site.entry)!.lane);
  const foot = streetWalking(scene);
  for (const [from, direction] of [[0, 1], [1, 1], [2, -1], [1, -1]] as const) {
    const x = avenueX(lane) + from * avenuePitch;
    focus(v(x, 5, lane));
    foot.invalidate();
    let pose = foot.start(v(x, streetHeight(lane), lane), 0)!;
    expect(pose, 'start ' + from).toBeDefined();
    const target = x + direction * avenuePitch;
    let steps = 0;
    for (; steps < 1500 && Math.abs(pose.x - target) > .6; steps++) {
      // Steer along the paved centre line, the way a player follows the street.
      const ahead = pose.x + direction * 1.2;
      const centre = lane + (Math.abs(ahead - target) < 2.4 || Math.abs(ahead - x) < 2.4 ? 0
        : laneBend(ahead, lane));
      pose = { ...pose, bearing: Math.atan2(ahead - pose.x, pose.z - centre) };
      const next = foot.step(pose, 1, 0, .08);
      expect(next, [from, direction, pose.x, pose.z].join(' ')).toBeDefined();
      pose = next!;
      if (focus(v(pose.x, pose.y, pose.z))) foot.invalidate();
    }
    expect(Math.abs(pose.x - target), [from, direction, pose.x, pose.z].join(' ')).toBeLessThanOrEqual(.6);
  }
});
