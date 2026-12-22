import * as T from 'three';
import { expect, it, onTestFinished, vi } from 'vitest';
import { districtPlan } from '../../../../../scripts/bramblewick-index/districts.mjs';
import { streetWalking } from './streetWalking.ts';
import { districtPlaces, districtRoute, laneBend, laneFloor, laneLift, surveySize, type DistrictSite } from './coastalDistrict.ts';
import { avenueHeight } from './avenue.ts';
import { avenueX } from './streetDistance.ts';
import { coastalStreets } from './coastalStreets.ts';
import { geometryBytes } from './loadBuilding.testHelper.ts';
import { dispose, v, walkableLayer } from './models.ts';
import { besideStreet, channels, runnels, runnelWidth, verge, type Course } from './streetRunnels.ts';
import { streetKit } from './streetKit.ts';
import type { RouteTravel, TravelSummary } from './travel.ts';
import { worldMap } from './worldmap.ts';

async function mount() {
  const bytes = await geometryBytes('streets');
  vi.stubGlobal('fetch', async () => new Response(bytes));
  const kit = streetKit();
  const scene = new T.Scene();
  const street = coastalStreets(scene, 17, new T.MeshBasicMaterial(), undefined, kit);
  onTestFinished(() => {
    street.release();
    kit.close();
    dispose(scene);
    vi.unstubAllGlobals();
  });
  await kit.load();
  return { scene, street };
}

function survey(imports: number[] = [], journeys: readonly RouteTravel[] = []) {
  const entries = ['lib', 'main.ts', 'tests', 'shared.ts'].map(path => ({
    path, files: path.includes('.') ? 1 : 2048, folder: !path.includes('.'), changed: 1, extension: '',
  }));
  const identity = { checkoutId: 'home', head: 'rev' };
  const travel: TravelSummary = {
    scope: 'town', checkoutId: identity.checkoutId, routes: journeys, visits: new Map(), observations: 0,
    actions: { read: 0, search: 0, edit: 0 }, coverage: 'partial', unplaced: 0, ambiguous: 0, unqualified: 0,
    firstObservedAt: null, lastObservedAt: null,
  };
  const { routes } = worldMap(entries, identity, {
    ...identity, state: 'partial', observedAt: 100, generation: 'current',
    nodes: entries.map(entry => ({ id: entry.path, path: entry.path, kind: 'file' })),
    edges: [['main.ts', 'lib'], ['lib', 'main.ts'], ['tests', 'lib'], ['tests', 'shared.ts']]
      .map(([source, target], i) => ({ source: source!, target: target!, id: 'edge-' + i,
        authority: 'name_resolved', kind: imports.includes(i) ? 'imports' : 'calls' })),
    coverage: { filesIndexed: entries.length, filesListed: entries.length, unresolved: 0, truncated: false, limitations: [] },
  }, travel, 'town');
  const places = (offset: number) => districtPlaces([], { ...identity, entries, total: offset + entries.length, largest: [] }, offset)
    .map(site => ({ ...site, linkedPlots: routes.filter(r => r.from === site.label || r.to === site.label).length }));
  return { routes, places };
}

const standing = (scene: T.Scene) => scene.getObjectsByProperty('name', 'code-standpipe');
const keys = (scene: T.Scene) => standing(scene).map(fitting => fitting.userData.site).sort();
const gate = (site: DistrictSite) => v(site.x, site.y, site.z);

it('points the paving at imported code on either bank and withdraws the arrows when only calls remain', async () => {
  const { scene, street } = await mount();
  const sites = survey().places(0);
  const [lib, main, tests] = sites as [DistrictSite, DistrictSite, DistrictSite];
  function pavement(site: DistrictSite, offset: number) {
    const z = site.z - site.side * (1.08 - offset);
    const down = new T.Raycaster(v(site.x + .18, site.y + .2, z), v(0, -1, 0), 0, .2);
    const hit = down.intersectObject(standing(scene)[0]!.parent!)[0];
    if (hit) expect(hit.point.y - site.y).toBeLessThan(.06);
    return hit && (hit.object as T.Mesh).material instanceof T.MeshBasicMaterial;
  }
  function focus(imports: number[]) {
    street.update(sites, survey(imports).routes);
    street.focus(gate(lib), lib.key);
    scene.updateMatrixWorld(true);
  }
  // At the outer end of a chevron the tail sits opposite its tip.
  focus([0]); // main imports lib. The reverse edge is only a call.
  expect(pavement(main, .07)).toBe(true);
  expect(pavement(main, -.07)).toBe(false);
  expect(pavement(lib, -.07)).toBe(true);
  expect(pavement(lib, .07)).toBe(false);
  expect(pavement(tests, .07)).toBeUndefined();
  focus([0, 1]);
  for (const site of [main, lib]) {
    expect(pavement(site, .07)).toBe(true);
    expect(pavement(site, -.07)).toBe(true);
  }
  focus([]);
  expect(pavement(main, .07)).toBeUndefined();
  expect(pavement(lib, -.07)).toBeUndefined();
});

it('binds one standpipe to each mounted endpoint of the focused graph, including a bidirectional pair', async () => {
  const { scene, street } = await mount();
  const { places, routes } = survey();
  const sites = places(4);
  const [first, second, third, fourth] = sites as [DistrictSite, DistrictSite, DistrictSite, DistrictSite];
  expect(routes.map(r => r.edges.length).sort()).toEqual([1, 1, 2]);
  street.update(sites, routes);
  street.focus(gate(first), first.key);
  expect(keys(scene)).toEqual([first.key, second.key, third.key].sort());
  expect(scene.getObjectByName(fourth.key)?.getObjectByName('code-lanterns')).toBeDefined();
  const old = standing(scene)[0]!.parent!;
  street.focus(gate(third), third.key);
  expect(old.parent).toBeNull();
  expect(keys(scene)).toEqual([first.key, third.key, fourth.key].sort());
  street.update(sites, []);
  street.focus(gate(third), '');
  expect(standing(scene)).toHaveLength(0);
  street.update([first], routes);
  street.focus(gate(first), first.key);
  expect(standing(scene)).toHaveLength(0);
});

it('withdraws the upright when its rail streams out and mounts the opposite endpoint on the high terrace', async () => {
  const { scene, street } = await mount();
  const { places, routes } = survey();
  const low = places(0)[0]!, high = places(surveySize * 6)[1]!;
  street.update([low, high], routes);
  street.focus(gate(low), low.key);
  expect(keys(scene)).toEqual([low.key]);
  street.focus(gate(high), low.key);
  expect(scene.getObjectByName(low.key)).toBeUndefined();
  expect(keys(scene)).toEqual([high.key]);
  expect(standing(scene)[0]!.position.y).toBe(high.y);
  street.focus(gate(high), 'hall');
  expect(standing(scene)).toHaveLength(0);
});

it('lays the verified link along the measured avenue and never bridges unloaded remote terrain', async () => {
  const { scene, street } = await mount();
  const { places, routes } = survey();
  const low = places(0)[0]!;
  for (const page of [2, 1_000_000]) {
    const high = places(surveySize * page)[1]!;
    street.update([low, high], routes);
    street.focus(gate(low), low.key);
    scene.updateMatrixWorld(true);
    const pipes = standing(scene)[0]!.parent!;
    const ray = (z: number, side = verge) => new T.Raycaster(v(avenueX(z) + side, avenueHeight(z) + .16, z), v(0, -1, 0), 0, .18);
    for (let z = low.lane + 1; z < low.lane + 39; z++) {
      // The pair refer to each other, so both sides are laid and the walker's own line is bare.
      for (const side of [-verge, verge]) expect(ray(z, side).intersectObject(pipes).length, String(z)).toBeGreaterThan(0);
      expect(ray(z, 0).intersectObject(pipes), String(z)).toHaveLength(0);
    }
    if (page > 2) {
      const mid = (high.lane + low.lane) / 2;
      expect(ray(mid).intersectObject(pipes)).toHaveLength(0);
      expect(new T.Raycaster(v(-4, 5.512, mid), v(1, 0, 0), 0, 8).intersectObject(pipes)).toHaveLength(0);
    }
  }
});

it('joins real lamp rails to inlaid gate runs without obstructing the turn, threshold or sign', async () => {
  const { scene, street } = await mount();
  const { places, routes } = survey();
  const sites = places(6);
  street.update(sites, routes);
  street.focus(gate(sites[0]!), sites[0]!.key);
  scene.updateMatrixWorld(true);
  const pipes = standing(scene)[0]!.parent!;
  const down = v(0, -1, 0);
  for (const site of sites.slice(0, 3)) {
    const house = scene.getObjectByName(site.key)!;
    const rail = house.getObjectByName('code-lanterns')!;
    const side = Math.sign(rail.position.x);
    const linked = routes.filter(route => [route.from, route.to].includes(site.label) &&
      [route.from, route.to].includes(sites[0]!.label)).length;
    const foot = house.localToWorld(v(side * 1.94, 0, 2.14));
    // One pipe climbs to the lamps for each link drawn from the focused door.
    const row = new T.Raycaster(house.localToWorld(v(side * 1.94 - .5, .9, 2.11)), v(1, 0, 0).applyQuaternion(house.quaternion), 0, 1);
    const climbs = new Set(row.intersectObject(pipes).map(({ instanceId }) => instanceId));
    expect(climbs.size).toBe(linked);
    expect(new T.Raycaster(rail.localToWorld(v(side * .2 - (linked - 1) * .0625, .02, .08)), down, 0, .12).intersectObject(pipes).length).toBeGreaterThan(0);
    for (const point of [foot, foot.clone().lerp(gate(site), .5), gate(site)]) {
      const hit = new T.Raycaster(point.clone().add(v(0, .3, 0)), down, 0, .3).intersectObject(pipes);
      expect(hit.length).toBeGreaterThan(0);
    }
    const route = districtRoute(site);
    for (const lateral of [-.02, 0, .02]) {
      for (let i = 0; i <= 60; i++) {
        const { at } = route.position({ path: site.key, distance: route.length - i * .1 / 16, side: lateral, facing: 1 });
        const hit = new T.Raycaster(at.clone().add(v(0, 2.1, 0)), down, 0, 2.04).intersectObject(pipes);
        expect(hit).toHaveLength(0);
      }
    }
    for (const x of [-.86, 0, .86]) {
      const towardSign = house.localToWorld(v(x, 1.88, 3.5));
      expect(new T.Raycaster(towardSign, v(0, 0, site.side), 0, 1.7).intersectObject(pipes)).toHaveLength(0);
    }
  }
});

it('maps the visible graph from the square and inspects a single directed link without replaying activity', async () => {
  const { scene, street } = await mount();
  const { places, routes } = survey([0]);
  const sites = places(0);
  const [lib, main] = sites as [DistrictSite, DistrictSite];
  const overview = { center: gate(lib), radius: 36 };
  street.update(sites, routes);
  street.focus(gate(lib), 'hall', overview);
  expect(keys(scene)).toEqual(sites.map(site => site.key).sort());
  expect(street.trace(0, false)).toBe(false);
  const pair = routes.find(r => r.from === 'lib' && r.to === 'main.ts')!;
  expect(pair.origins).toEqual(['main.ts', 'lib']);
  for (const site of [main, lib]) {
    street.update(sites, [{ ...pair, traceFrom: site.label }]);
    street.focus(gate(lib), lib.key);
    expect(keys(scene)).toEqual([main.key, lib.key].sort());
    expect(street.trace(0, false)).toBe(true);
    const preview = scene.getObjectByName('pipe-inspection')!;
    const beads = preview.children[0] as T.InstancedMesh;
    const matrix = new T.Matrix4();
    const point = () => { beads.getMatrixAt(0, matrix); return v().setFromMatrixPosition(matrix); };
    const start = point();
    // The sweep leaves from the runnel on the right of the door's own path.
    expect(start.distanceTo(gate(site))).toBeCloseTo(verge, 1);
    expect(street.trace(600, false)).toBe(true);
    expect(start.distanceTo(point())).toBeGreaterThan(1);
    expect(street.trace(6600, false)).toBe(false);
    expect(preview.visible).toBe(false);
  }
  street.update(sites, [{ ...pair, traceFrom: main.label }]);
  street.focus(gate(lib), main.key);
  expect(street.trace(0, true)).toBe(false);
  expect(street.trace(50, false)).toBe(false);
  street.update(sites, []);
  street.focus(gate(lib), main.key);
  expect(scene.getObjectByName('pipe-inspection')).toBeUndefined();
  expect(keys(scene)).toEqual([]);
});

it('lets a selected pipe go idle off road and replaces or withdraws it while roaming', async () => {
  const { scene, street } = await mount();
  const { places, routes } = survey([0]);
  const sites = places(0);
  const [lib, main] = sites as [DistrictSite, DistrictSite];
  const at = gate(lib);
  const link = routes.find(r => r.from === 'lib' && r.to === 'main.ts')!;
  street.update(sites, [{ ...link, traceFrom: main.label }]);
  street.focus(at, main.key);
  expect(street.trace(0, false)).toBe(true);
  street.focus(at, '');
  const inspection = () => scene.getObjectByName('pipe-inspection');
  const first = inspection()!;
  expect(first.visible).toBe(true);
  expect(street.trace(100, false)).toBe(true);
  expect(street.focus(at, '')).toBe(false);
  expect(street.trace(6000, false)).toBe(false);
  expect(street.focus(at, '')).toBe(false);
  expect(inspection()).toBe(first);
  expect(first.visible).toBe(false);
  street.update(sites, [{ ...link, traceFrom: lib.label }]);
  expect(street.focus(at, '')).toBe(true);
  expect(inspection()).not.toBe(first);
  expect(street.trace(6100, false)).toBe(true);
  street.update(sites, []);
  expect(street.focus(at, '')).toBe(true);
  expect(inspection()).toBeUndefined();
  expect(street.trace(6200, false)).toBe(false);
});

it('walks a selected cross-lane pipe up and down the actual nested street ramp', async () => {
  const { scene, street } = await mount();
  const paths = ['main.ts', 'src/pkg/index.ts'];
  const plan = districtPlan(paths);
  const entries = paths.map(path => ({
    path, parcel: plan.get(path)!, folder: false, changed: 0, extension: '.ts', files: 1,
  }));
  const identity = { checkoutId: 'nested', head: 'rev' };
  const sites = districtPlaces([], { ...identity, entries, total: 2, largest: [] });
  const [low, high] = sites as [DistrictSite, DistrictSite];
  const { routes } = worldMap(entries, identity, {
    ...identity, state: 'partial', generation: 'current', observedAt: 1,
    nodes: paths.map(path => ({ path, id: path, kind: 'file' })),
    edges: [{ source: low.label, target: high.label, id: 'import', kind: 'imports', authority: 'module_resolved' }],
    coverage: { filesIndexed: 2, filesListed: 2, unresolved: 0, truncated: false, limitations: [] },
  });
  expect(routes).toHaveLength(1);
  const lift = laneLift(high);
  expect(lift).toBeCloseTo(.6);
  const lip = avenueX(high.lane);
  const point = (distance: number) => v(lip - distance, laneFloor(lip - distance, high.lane, lift), high.lane);
  street.update(sites, [{ ...routes[0]!, traceFrom: low.label }]);
  street.focus(point(2), '');
  scene.updateMatrixWorld(true);
  const pipes = scene.getObjectByName('pipe-inspection')!.parent!;
  const walking = streetWalking(scene);
  for (const direction of [1, -1]) {
    const start = direction > 0 ? .24 : 4.8;
    let pose = walking.start(point(start), -direction * Math.PI / 2)!;
    expect(pose, 'ramp approach').toBeDefined();
    for (let i = 1; i <= 19; ++i) {
      const expected = point(start + direction * i * .24);
      pose = walking.step(pose, 1, 0, .1)!;
      expect(pose.x).toBeCloseTo(expected.x, 3);
      expect(pose.y).toBeCloseTo(expected.y, 2);
    }
  }
  // Nearer than this the link is still rounding the corner off the avenue.
  for (const distance of [.6, .8, 1.2, 2.4, 3.5, 4.3]) {
    const start = point(distance);
    start.y += .16;
    // Traced uphill, the link keeps to the walker's right.
    start.z += laneBend(start.x, high.lane) - verge;
    const ray = new T.Raycaster(start, v(0, -1, 0), 0, .18);
    expect(ray.intersectObject(pipes).length, String(distance)).toBeGreaterThan(0);
  }
});

const trips = (from: string, to: string, count: number): RouteTravel =>
  ({ from, to, count, actions: { read: count, search: 0, edit: 0 } });

function drawn(root: T.Object3D | undefined) {
  const meshes: T.InstancedMesh[] = [];
  root?.traverse(part => { if (part instanceof T.InstancedMesh) meshes.push(part); });
  return meshes;
}
const placed = (mesh: T.InstancedMesh) =>
  [mesh.geometry.uuid, mesh.count, ...mesh.matrixWorld.elements, ...mesh.instanceMatrix.array];

// Measure the paved width across the straight gate lead, from the actual mesh.
function paved(scene: T.Scene, site: DistrictSite) {
  const wear = scene.getObjectByName('road-wear');
  let width = 0;
  if (wear) for (let x = -1; x <= 1; x += .02) {
    const from = v(site.x + x, site.y + .2, site.z - site.side * .8);
    if (new T.Raycaster(from, v(0, -1, 0), 0, .3).intersectObject(wear).length) width += .02;
  }
  return width;
}

it.each([false, true])('repaves a verified link by recorded journeys without moving anything (overview: %s)', async map => {
  const { scene, street } = await mount();
  const looks: { grade: string; width: number; colors: string }[] = [];
  let geometry: unknown;
  for (const count of [0, 3, 8, 24]) {
    const { places, routes } = survey([0], [trips('main.ts', 'lib', count), trips('tests', 'lib', count),
      trips('tests', 'shared.ts', count)].filter(trip => trip.count));
    const sites = places(0), lib = sites[0]!;
    street.update(sites, routes);
    street.focus(gate(lib), lib.key, map ? { center: gate(lib), radius: 36 } : undefined);
    scene.updateMatrixWorld(true);
    const wear = scene.getObjectByName('road-wear')!, pipes = wear.parent!;
    const beds = drawn(wear);
    // One batch of earth or stone, and one for the flat kerb.
    expect(beds.length).toBeLessThanOrEqual(2);
    for (const bed of beds) expect(bed.layers.isEnabled(walkableLayer)).toBe(false);
    const ground: unknown[] = [];
    scene.traverse(part => {
      if (part instanceof T.InstancedMesh && part.layers.isEnabled(walkableLayer)) ground.push(placed(part));
    });
    const walking = streetWalking(scene), route = districtRoute(lib);
    const steps: unknown[] = [];
    for (let i = 0; i <= 40; i++) {
      const { at } = route.position({ path: lib.key, distance: route.length - i * .05 / 16, side: 0, facing: 1 });
      steps.push(at.toArray(), walking.start(at, 0));
    }
    let pose = walking.start(v(lib.x, lib.y, lib.z - lib.side * 1.9), lib.side > 0 ? Math.PI : 0)!;
    for (let i = 0; i < 12; i++) steps.push(pose = walking.step(pose, 1, 0, .1)!);
    const now = {
      sites, steps, ground, links: routes.map(({ id, from, to, edges }) => [id, from, to, edges.length]),
      homes: sites.map(site => scene.getObjectByName(site.key)?.matrixWorld.elements.slice()),
      conduits: drawn(pipes).filter(mesh => !beds.includes(mesh)).map(placed),
    };
    expect(ground.length).toBeGreaterThan(0);
    geometry ??= now;
    expect(now, `${count} journeys`).toEqual(geometry);
    looks.push({ grade: routes[0]!.grade, width: paved(scene, lib),
      colors: beds.map(bed => Array.from(bed.instanceColor!.array.slice(0, 30)).join()).join(';') });
  }
  expect(looks.map(look => look.grade)).toEqual(['rural', 'track', 'cobbled', 'avenue']);
  expect(looks[0]!.width).toBe(0);
  for (let i = 1; i < looks.length; i++) expect(looks[i]!.width).toBeGreaterThan(looks[i - 1]!.width + .15);
  expect(new Set(looks.map(look => look.colors)).size).toBe(4);
});

it('never paves a link the graph has not verified', async () => {
  const { scene, street } = await mount();
  // Heavy traffic runs between two addresses with no path of code links.
  const { places, routes } = survey([], [trips('main.ts', 'unlinked.ts', 99)]);
  const sites = places(0), lib = sites[0]!;
  expect(routes.map(route => route.grade)).toEqual(['rural', 'rural', 'rural']);
  street.update(sites, routes);
  street.focus(gate(lib), lib.key);
  expect(drawn(scene.getObjectByName('road-wear'))).toHaveLength(0);
  street.update(sites, []);
  street.focus(gate(lib), lib.key);
  expect(scene.getObjectByName('road-wear')).toBeUndefined();
});

it('shows the busiest link on a shared stretch in either order and keeps a quiet gate quiet', async () => {
  const { scene, street } = await mount();
  const { places, routes } = survey([], [trips('main.ts', 'lib', 24)]);
  const sites = places(0);
  const [lib, main, tests] = sites as [DistrictSite, DistrictSite, DistrictSite];
  const widths = [routes, [...routes].reverse()].map(links => {
    street.update(sites, links);
    street.focus(gate(lib), lib.key);
    scene.updateMatrixWorld(true);
    return [lib, main, tests].map(site => paved(scene, site));
  });
  expect(widths[0]![0]).toBeGreaterThan(1);
  expect(widths[0]![1]).toBeGreaterThan(1);
  expect(widths[0]![2]).toBe(0);
  expect(widths[1]).toEqual(widths[0]);
});

it('keeps a link to the right of its direction, points every mark along it and widens with the links it carries', () => {
  const line = Array.from({ length: 12 }, (_, i) => v(i, 0, 0));
  for (const p of besideStreet(line)) expect(p.z).toBeCloseTo(verge);
  for (const p of besideStreet([...line].reverse())) expect(p.z).toBeCloseTo(-verge);
  // The widest channel still leaves the walker's body clear on the middle line.
  expect(verge - runnelWidth(99) - .1).toBeGreaterThan(.16);
  expect([1, 2, 3, 4, 40].map(runnelWidth)).toEqual([runnelWidth(1), runnelWidth(2), runnelWidth(2), runnelWidth(4), runnelWidth(4)]);
  expect(runnelWidth(1)).toBeLessThan(runnelWidth(2));
  expect(runnelWidth(2)).toBeLessThan(runnelWidth(4));
});

it('rounds a corner without folding back, and follows the crest of a ramp on both sides', () => {
  const corner = [v(0, 0, 4), v(0, 0, 2), v(0, 0, 0), v(1, 0, 0), v(2, 0, 0), v(4, 0, 0)];
  for (const points of [corner, [...corner].reverse()]) {
    const line = besideStreet(points);
    for (let i = 2; i < line.length; i++) {
      const before = line[i - 1]!.clone().sub(line[i - 2]!), after = line[i]!.clone().sub(line[i - 1]!);
      expect(before.normalize().dot(after.normalize())).toBeGreaterThan(.8);
    }
  }
  const ground = (x: number) => Math.max(0, x - 2.5) * .35;
  const bend = Array.from({ length: 9 }, (_, i) => v(i, ground(i), Math.sin(i)));
  for (const points of [bend, [...bend].reverse()]) {
    const line = besideStreet(points, ground);
    for (let i = 1; i < line.length; i++) for (const t of [0, .25, .5, .75, 1]) {
      const p = line[i - 1]!.clone().lerp(line[i]!, t);
      expect(Math.abs(p.y - ground(p.x))).toBeLessThan(.012);
    }
  }
});

// Doors at 5.3 and 8.1 share the street down to the avenue. One link comes in along the avenue and passes both by.
const lane = (door: number) => [v(door, 0, 3), ...[door, 8, 7, 6, 5, 4, 3, 2, 1, 0].filter((x, i, all) => x <= door && x !== all[i - 1])
  .map(x => v(x, 0, .1 * Math.sin(x))), v(0, 0, -1), v(0, 0, -2), v(0, 0, -3)];
const course = (points: T.Vector3[]): Course => ({ points, selected: false });

/** Length of channel that lies along another one in the same direction. */
function stacked(courses: readonly Course[]) {
  const pieces = channels(courses).filter(({ level }) => level === 2).flatMap(({ points }, run) =>
    points.slice(1).map((b, i) => ({ a: points[i]!, b, run })));
  return pieces.reduce((sum, { a, b, run }) => {
    const middle = a.clone().lerp(b, .5), way = b.clone().sub(a).normalize();
    return sum + (pieces.some(other => {
      if (other.run === run) return false;
      const along = other.b.clone().sub(other.a), size = along.length(), from = middle.clone().sub(other.a);
      const t = from.dot(along.normalize());
      return along.dot(way) > .97 && t > 0 && t < size && from.addScaledVector(along, -t).length() < .1;
    }) ? a.distanceTo(b) : 0);
  }, 0);
}

it('lays one channel for links that share a street and turn off at different doors', () => {
  const both = [course(lane(5.3)), course(lane(8.1))];
  for (const courses of [both, both.map(({ points }) => course([...points].reverse()))]) {
    const laid = channels(courses), sign = courses === both ? -1 : 1;
    const shared = (x: number) => laid.filter(({ level }) => level === 2).flatMap(({ points, links }) => links.filter((_, i) => {
      const [a, b] = [points[i]!, points[i + 1]!];
      return Math.abs(b.x - a.x) > .1 && Math.min(a.x, b.x) < x && Math.max(a.x, b.x) >= x && Math.sign(b.x - a.x) === sign;
    }));
    for (const x of [1.5, 2.5, 3.5, 4.4]) expect(shared(x), String(x)).toEqual([2]);
    expect(shared(6.8)).toEqual([1]);
    expect(stacked(courses)).toBe(0);
    // Every corner starts and ends on a channel, and tucks under it.
    const corners = laid.filter(({ level }) => level < 2);
    expect(corners.length).toBeGreaterThanOrEqual(3);
    // None is cut short, or a branch would meet the street square.
    for (const { points } of corners) expect(points[0]!.distanceTo(points.at(-1)!)).toBeGreaterThan(.4);
    for (const corner of corners) for (const end of [corner.points[0]!, corner.points.at(-1)!])
      expect(Math.min(...laid.filter(({ level }) => level === 2).flatMap(({ points }) => points.slice(1).map((b, i) =>
        new T.Line3(points[i]!, b).closestPointToPoint(end, true, v()).distanceTo(end))))).toBeLessThan(.002);
  }
  // Links the other way take the other side and keep their own count.
  expect(stacked([both[0]!, course([...lane(8.1)].reverse())])).toBe(0);
});

it('draws the shared stretch once, at the width of both links', () => {
  const root = new T.Group();
  onTestFinished(() => { dispose(root); });
  runnels(root, [course(lane(5.3)), course(lane(8.1))], []);
  root.updateMatrixWorld(true);
  const glaze = root.getObjectByName('runnel-glaze')!;
  // Bed and tile, and nothing of a second channel above or below them.
  const across = (x: number) => Array.from({ length: 81 }, (_, i) => verge - .2 + i * .005).map(side =>
    new T.Raycaster(v(x, 1, .1 * Math.sin(x) - side), v(0, -1, 0)).intersectObject(glaze).length);
  for (const x of [1.6, 2.6, 3.6]) {
    const hits = across(x);
    expect(Math.max(...hits), String(x)).toBeLessThanOrEqual(2);
    expect(hits.filter(Boolean).length * .005, String(x)).toBeGreaterThan(2 * runnelWidth(2) - .01);
  }
  expect(across(6.6).filter(Boolean).length * .005).toBeLessThan(2 * runnelWidth(1) + .04);
});

it('gives a traced link a dark rim and at least the middle width', () => {
  const across = (selected: boolean, name: string) => {
    const root = new T.Group();
    onTestFinished(() => { dispose(root); });
    runnels(root, [{ points: [v(), v(4, 0, 0)], selected }], []);
    const mesh = root.getObjectByName(name);
    const box = mesh && new T.Box3().setFromObject(mesh);
    return box ? box.max.z - box.min.z : 0;
  };
  const glow = across(true, 'runnel-trace');
  expect(glow).toBeGreaterThanOrEqual(2 * runnelWidth(2) - .001);
  expect(across(true, 'runnel-glaze')).toBeGreaterThan(glow + .06);
  expect(across(false, 'runnel-trace')).toBe(0);
  // The strip is about as light as the paving, so the rim has to carry the contrast.
  const root = new T.Group();
  onTestFinished(() => { dispose(root); });
  runnels(root, [{ points: [v(), v(4, 0, 0)], selected: true }], []);
  const light = (name: string) => {
    const color = (root.getObjectByName(name) as T.Mesh).geometry.getAttribute('color');
    return Array.from({ length: color.count }, (_, i) => .2126 * color.getX(i) + .7152 * color.getY(i) + .0722 * color.getZ(i));
  };
  expect((Math.min(...light('runnel-trace')) + .05) / (Math.max(...light('runnel-glaze')) + .05)).toBeGreaterThan(7);
});
