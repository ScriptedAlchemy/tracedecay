import * as T from 'three';
import { expect, it, onTestFinished, vi } from 'vitest';
import { districtPlan } from '../../../../../scripts/bramblewick-index/districts.mjs';
import type { RepositoryEntry } from '../model.ts';
import { districtPlaces, districtRoute, laneBend, laneLift, squareGround, streetHeight, type DistrictSite } from './coastalDistrict.ts';
import { coastalStreets } from './coastalStreets.ts';
import { geometryBytes } from './loadBuilding.testHelper.ts';
import { dispose, v, walkableLayer } from './models.ts';
import { streetKit } from './streetKit.ts';
import { squareReach } from './streetSquare.ts';
import { streetWalking } from './streetWalking.ts';

const sources = (folder: string, count: number) => Array.from({ length: count }, (_, i) => folder + '/f' + i + '.rs');
const layouts = [
  ['a one-file repository', ['main.go'], 1],
  ['a small package', ['a/b/tool/Cargo.toml', ...sources('a/b/tool', 14)], 2],
  ['a dense package', ['crates/core/Cargo.toml', ...sources('crates/core', 9), ...sources('crates/core/src', 130)], 3],
] as const;

function places(paths: readonly string[]) {
  const entries = [...districtPlan(paths)].map(([path, parcel]): RepositoryEntry => {
    const files = paths.filter(file => file === path || file.startsWith(path + '/')).length;
    return { path, parcel, folder: !paths.includes(path), files, changed: 0, extension: '' };
  });
  return (shown = entries) => districtPlaces([], { checkoutId: 'here', entries: shown, total: entries.length, largest: [] });
}

async function mounted(sites: readonly DistrictSite[], lane: number) {
  const bytes = await geometryBytes('streets');
  vi.stubGlobal('fetch', async () => new Response(bytes));
  const kit = streetKit();
  await kit.load();
  const scene = new T.Scene(), paving = new T.MeshBasicMaterial();
  const street = coastalStreets(scene, 17, paving, undefined, kit);
  onTestFinished(() => {
    street.release();
    kit.close();
    dispose(scene);
    vi.unstubAllGlobals();
  });
  const show = (next: readonly DistrictSite[]) => {
    street.update(next, []);
    const at = v(-12, streetHeight(lane), lane);
    street.focus(at, '', { center: at, radius: 24 });
    scene.updateMatrixWorld(true);
  };
  show(sites);
  return { scene, paving, show };
}

it.each(layouts)('lays the square of %s on the ground beside its lane, clear of every building', async (_, paths, lots) => {
  const all = places(paths)();
  const head = all.filter(site => site.square).reduce((a, b) => a.square!.lots > b.square!.lots || a.lane > b.lane ? a : b);
  const { lane } = head;
  const row = all.filter(site => site.lane === lane);
  expect(head.square!.lots).toBe(lots);
  const { scene, paving } = await mounted(all, lane);
  const ground = squareGround(lane, head.square!);
  const y = streetHeight(lane) + laneLift(head);
  const ray = new T.Raycaster(v(), v(0, -1, 0));
  ray.layers.set(walkableLayer);
  const lot = new T.Box3(v(ground.left, y - 1, lane - 9), v(ground.right, y + 1, lane + 9));
  const floors: T.Object3D[] = [];
  scene.traverse(part => {
    if (part instanceof T.Mesh && part.layers.isEnabled(walkableLayer) && lot.intersectsBox(new T.Box3().setFromObject(part))) floors.push(part);
  });
  const walk = streetWalking(scene);
  // Paving is the first walkable surface from the lane to the far edge, at the level of the doors.
  for (let x = ground.left + .1; x < ground.right - .1; x += .8) {
    const center = lane + laneBend(x, lane), reach = squareReach(ground, x);
    for (let d = 0; d < reach - .1; d += .6) {
      ray.set(v(x, y + 3, center + ground.side * d), v(0, -1, 0));
      const hit = ray.intersectObjects(floors, false)[0]!;
      expect((hit.object as T.Mesh).material).toBe(paving);
      expect(hit.point.y).toBeCloseTo(y, 3);
    }
    // The soil continues under the square and past its outer wall.
    ray.set(v(x, y + 3, center + ground.side * (reach + .15)), v(0, -1, 0));
    expect(ray.intersectObjects(floors, false)[0]!.point.y).toBeCloseTo(y, 1);
  }
  // A walker can step off the lane into the open front.
  const x = ground.left + .9, center = lane + laneBend(x, lane);
  let pose = walk.start(v(x, y, center), ground.side > 0 ? Math.PI : 0)!;
  for (let i = 0; i < 30; i++) pose = walk.step(pose, 1, 0, .05) ?? pose;
  expect(ground.side * (pose.z - center)).toBeGreaterThan(2);
  expect(pose.y).toBeCloseTo(y, 2);

  const square = scene.getObjectsByProperty('name', 'package-square');
  expect(square.length).toBeGreaterThan(0);
  const plot = new T.Box3(v(ground.left, y, Math.min(lane, lane + ground.side * 9)), v(ground.right, y + 5, Math.max(lane, lane + ground.side * 9)));
  for (const site of row) {
    expect(plot.intersectsBox(new T.Box3().setFromObject(scene.getObjectByName(site.key)!)), site.label).toBe(false);
    const road = districtRoute(site);
    const { at } = road.position({ path: site.key, distance: road.length, side: 0, facing: 1 });
    expect(at.distanceTo(v(site.x, site.y, site.z))).toBeLessThan(1e-9);
  }
});

it('lays the same square from any one door of the street', () => {
  const paths = layouts[2][1];
  const page = places(paths);
  const all = page();
  const head = all.find(site => site.square?.lots === 3 && site.label.startsWith('crates/core/'))!;
  const doors = all.filter(site => site.lane === head.lane);
  expect(doors.length).toBeGreaterThan(3);
  for (const site of doors) {
    const [alone] = page([site.entry!]);
    expect(alone).toEqual(site);
    expect(squareGround(alone!.lane, alone!.square!)).toEqual(squareGround(head.lane, head.square!));
  }
});
