import { Group, Raycaster } from 'three';
import { expect, it } from 'vitest';
import { dispose, v } from './models.ts';
import { hallStairs, springBridge } from './springRiver.ts';
import { bank, hallLanding, river, springRoute, stairs, streetCamera, terrace } from './springRoutes.ts';
import { advance, type WalkPose } from './walkRoad.ts';

it('walks all six roads to distinct gates and retraces each road to the square', () => {
  const gates = new Set<string>();
  for (let site = 0; site < 6; site++) {
    const road = springRoute('address', site);
    let pose: WalkPose = { path: road.path, distance: 0, side: 0, facing: 1 };
    expect(road.position(pose).at.length()).toBe(0);
    for (let i = 0; i < 500; i++) {
      pose = advance(road, pose, 1, 0, 1 / 60);
      const { at, yaw } = road.position(pose);
      expect(Number.isFinite(yaw)).toBe(true);
      if (at.x > bank(at.z) && at.x < river.right) {
        expect([2, 5]).toContain(site);
        expect(Math.abs(at.z - river.crossing)).toBeLessThan(0.1);
      }
    }
    expect(pose.distance).toBe(road.length);
    const { at } = road.position(pose);
    expect(at.y).toBeCloseTo(site === 0 ? terrace : 0);
    gates.add([at.x, at.z].join(','));
    for (let i = 0; i < 500; i++) pose = advance(road, pose, -1, 1, 1 / 60);
    expect(road.position(pose).at.length()).toBe(0);
  }
  expect(gates.size).toBe(6);
});

it('lands on the modelled deck and stair treads even at the sides of the road', () => {
  const root = new Group();
  springBridge(root, 42);
  hallStairs(root, () => '#d9c2a8');
  root.updateMatrixWorld(true);
  const ray = new Raycaster(v(), v(0, -1, 0));
  for (const site of [0, 2, 5]) {
    const road = springRoute('workshop', site);
    const steps = site === 0;
    const start = steps ? road.length - (hallLanding + stairs.depth * stairs.count) / 16 : road.near;
    const end = steps ? road.length - hallLanding / 16 : road.far;
    const count = steps ? stairs.count : 32;
    for (const side of [-0.012, 0.012]) {
      for (let i = 0; i < count; i++) {
        const distance = start + ((i + 0.5) / count) * (end - start);
        const { at } = road.position({ path: road.path, distance, side, facing: 1 });
        ray.ray.origin.set(at.x, 5, at.z);
        const hit = ray.intersectObject(root)[0];
        expect(hit).toBeDefined();
        expect(Math.abs(hit!.point.y - at.y)).toBeLessThan(0.02);
      }
    }
  }
  dispose(root);
});

it('keeps the follow camera outside the workshop when turning towards the bridge', () => {
  for (const site of [0, 2, 3, 4, 5]) {
    const road = springRoute('hall', site);
    for (let i = 0; i <= 160; i++) {
      const { at, yaw } = road.position({ path: road.path, distance: road.length * i / 160, side: -0.012, facing: 1 });
      for (const turn of [0, 0.63]) {
        const camera = streetCamera(at, yaw, 1.78, { yaw: turn, pitch: 0 });
        const local = v(camera.x + 2.97, 0, camera.z + 1.73).applyAxisAngle(v(0, 1, 0), -0.31);
        expect(Math.abs(local.x) > 2.1 || local.z > 0.38 || local.z < -2.9).toBe(true);
      }
    }
  }
});
