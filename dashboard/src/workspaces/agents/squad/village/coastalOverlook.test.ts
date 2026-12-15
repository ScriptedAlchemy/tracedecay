import * as T from 'three';
import { afterEach, expect, it, vi } from 'vitest';
import { districtPlaces, districtRoute, streetStyle } from './coastalDistrict.ts';
import { coastalRoute } from './coastalRoutes.ts';
import { frameRoute } from './coastalScene.ts';
import { coastalStreets } from './coastalStreets.ts';
import { geometryBytes } from './loadBuilding.testHelper.ts';
import { dispose } from './models.ts';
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
      const approach = site === sites[0] ? [road.length / 2, site.lane / 16] : [];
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
          expect(ray.intersectObject(scene)[0]?.distance, label).toBeUndefined();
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
