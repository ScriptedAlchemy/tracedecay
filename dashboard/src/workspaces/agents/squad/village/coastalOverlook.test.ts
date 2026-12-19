import * as T from 'three';
import { afterEach, expect, it, vi } from 'vitest';
import { districtPlaces, districtRoute, streetStyle } from './coastalDistrict.ts';
import { laneSpacing } from './avenue.ts';
import { avenueDistance } from './streetDistance.ts';
import { coastalRoute } from './coastalRoutes.ts';
import { frameRoute } from './coastalScene.ts';
import { coastalStreets } from './coastalStreets.ts';
import { geometryBytes } from './loadBuilding.testHelper.ts';
import { batch, dispose } from './models.ts';
import { leafSpray } from './craftedProps.ts';
import { staticDetails } from './staticDetails.ts';
import { streetKit } from './streetKit.ts';

afterEach(() => vi.unstubAllGlobals());

const entries = ['worker.ts', 'crates', 'docs', 'project.toml', 'tests', 'app.tsx']
  .flatMap(path => [path, 'pkg/' + path])
  .map(path => ({ path, folder: !path.includes('.'), files: 1, extension: '', changed: 0 }));
const sites = districtPlaces([], { checkoutId: 'local', total: 120, entries, largest: [] }, 108);
const overlook = { view: 'overlook', yaw: 0, pitch: 0 } as const;

it('keeps the walker in sight from the avenue to both sides of a distant street in Overlook', async () => {
  const bytes = await geometryBytes('streets');
  vi.stubGlobal('fetch', async () => new Response(bytes));
  const scene = new T.Scene();
  const kit = streetKit();
  expect(await kit.load()).toBeDefined();
  const streets = coastalStreets(scene, 17, new T.MeshBasicMaterial(), undefined, kit);
  try {
    streets.update(sites, []);
    const camera = new T.PerspectiveCamera(50, 1, .055, 145);
    const ray = new T.Raycaster();
    for (const site of sites) {
      const road = districtRoute(site);
      // Check the occupied bank as its trees cross the camera on the bend.
      const approach = site === sites[0]
        ? [road.length / 2, ...Array.from({ length: laneSpacing + 1 }, (_, i) => avenueDistance(site.lane - i / 2) / 16)]
        : [];
      for (const distance of [...approach, road.length - .15, road.length - .05, road.length]) {
        const pose = { path: road.path, distance, side: 0, facing: 1 } as const;
        const { at } = road.position(pose);
        streets.focus(at, site.key);
        scene.updateMatrixWorld(true);
        if (distance === road.length) {
          const home = scene.getObjectByName(site.key)!;
          expect(home.getObjectByName(streetStyle(site))).toBeDefined();
          expect(home.getObjectByName('directory-sign-' + site.key)).toBeDefined();
        }
        for (const [aspect, yaw, pitch] of [[1.6, 0, 0], [.4, -.63, .25], [.4, .63, .25]] as const) {
          camera.aspect = aspect;
          frameRoute(camera, road, pose, { ...overlook, yaw, pitch });
          camera.updateMatrixWorld();
          const eye = at.clone().add(new T.Vector3(0, 1.04, 0));
          const point = eye.clone().project(camera);
          const label = [site.label, distance, yaw].join(' ');
          expect(Math.abs(point.z), label).toBeLessThan(1);
          expect(Math.max(Math.abs(point.x), Math.abs(point.y)), label).toBeLessThan(.8);
          expect(camera.position.y - at.y, label).toBeGreaterThan(6);
          ray.ray.origin.copy(camera.position);
          ray.far = ray.ray.direction.subVectors(eye, camera.position).length();
          ray.ray.direction.normalize();
          const hit = ray.intersectObject(scene)[0];
          expect(hit?.distance, [label, hit?.object.parent?.name, hit?.point.toArray()].join(' ')).toBeUndefined();
        }
      }
    }
  } finally {
    streets.release();
    kit.close();
    dispose(scene);
  }
});

it('retains the waterfront overlook at the square and the Harbor view even at a distant gate', () => {
  const road = districtRoute(sites[0]!);
  const coast = coastalRoute('hall');
  const camera = new T.PerspectiveCamera(50, 1.6, .055, 145);
  const pose = { distance: 0, side: 0, facing: 1 } as const;
  for (const view of ['overlook', 'harbor'] as const) {
    const look = { view, yaw: .25, pitch: -.1 };
    frameRoute(camera, coast, { ...pose, path: coast.path }, look);
    const waterfront = camera.clone();
    const distance = view === 'harbor' ? road.length : 0;
    frameRoute(camera, road, { ...pose, path: road.path, distance }, look);
    expect(camera.position).toEqual(waterfront.position);
    expect(camera.quaternion.toArray()).toEqual(waterfront.quaternion.toArray());
    expect(camera.fov).toBe(waterfront.fov);
  }
});

it('simplifies distant foliage and restores the whole batch when one spray comes close', () => {
  const bank = new T.Group();
  for (let i = 0; i < 12; i++) leafSpray(bank, '#608c42', 0, 0, -i, 1, 1);
  batch(bank);
  const leaves = bank.children.find(part => part instanceof T.InstancedMesh)!;
  const original = leaves.geometry;
  const update = staticDetails(bank);
  const camera = new T.PerspectiveCamera(50, 1, .01, 120);
  function visit(z: number) {
    camera.position.z = z;
    camera.updateMatrixWorld();
    const view = new T.Frustum().setFromProjectionMatrix(
      new T.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    update(view, camera, 400);
    expect(leaves.count).toBe(12);
    return leaves.geometry;
  }
  const distant = visit(60);
  expect(distant.index!.count).toBeLessThan(original.index!.count);
  expect(visit(14)).toBe(original);
  expect(visit(60)).toBe(distant);
  dispose(bank);
});

it('recovers offscreen and distant details with their original tint on a return walk', () => {
  const bank = new T.Group();
  bank.position.set(25, 0, -10);
  const flowers = new T.InstancedMesh(new T.BoxGeometry(), new T.MeshBasicMaterial(), 24);
  bank.add(flowers);
  for (let i = 0; i < 24; i++) {
    const size = i === 1 ? .01 : .5;
    flowers.setMatrixAt(i, new T.Matrix4().makeScale(size, size, size).setPosition(i * 3, 0, 0));
    flowers.setColorAt(i, new T.Color(i / 24, 0, 0));
  }
  const update = staticDetails(bank);
  const camera = new T.PerspectiveCamera(30, 1, .01, 80);
  function visit(i: number, distance: number) {
    camera.position.set(25 + i * 3, 0, -10 + distance);
    camera.updateMatrixWorld();
    const view = new T.Frustum().setFromProjectionMatrix(
      new T.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    update(view, camera, 400);
  }
  visit(1, 8);
  expect(flowers.count).toBe(0);
  for (const i of [19, 1, 0, 19]) {
    visit(i, 2);
    expect(flowers.count).toBe(1);
    const color = new T.Color(), matrix = new T.Matrix4();
    flowers.getColorAt(0, color);
    flowers.getMatrixAt(0, matrix);
    expect(color.r).toBeCloseTo(i / 24);
    expect(matrix.elements[12]).toBe(i * 3);
  }
  dispose(bank);
});

it('raises the street lens for fast travel while keeping the actual road centred at every aspect', () => {
  const entry = { ...entries[0]!, parcel: 120000 };
  const route = districtRoute(districtPlaces([], { checkoutId: 'local', total: 1, entries: [entry], largest: [] })[0]!);
  const pose = { path: route.path, facing: 1 as const, side: 0, distance: route.length * .5 };
  for (const aspect of [.55, 1.5, 3]) {
    const camera = new T.PerspectiveCamera(60, aspect, .05, 145);
    frameRoute(camera, route, pose);
    const street = camera.position.clone();
    const { at } = frameRoute(camera, route, pose, { yaw: 0, pitch: 0, lift: 2 });
    camera.updateMatrixWorld();
    expect(camera.position.y - at.y).toBeCloseTo(34);
    const projected = at.clone().project(camera);
    expect(Math.abs(projected.x)).toBeLessThan(.02);
    expect(Math.abs(projected.y)).toBeLessThan(.02);
    expect(Math.abs(projected.z)).toBeLessThan(1);
    frameRoute(camera, route, pose, { yaw: 0, pitch: 0, lift: 0 });
    expect(camera.position).toEqual(street);
  }
});
