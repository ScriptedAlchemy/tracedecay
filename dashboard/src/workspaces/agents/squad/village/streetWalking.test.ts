import * as T from 'three';
import { expect, it } from 'vitest';
import { districtPlaces, laneSpacing, streetHeight } from './coastalDistrict.ts';
import { coastalStreets } from './coastalStreets.ts';
import { dispose, v } from './models.ts';
import { promenade, springBridge } from './springRiver.ts';
import { river } from './springRoutes.ts';
import { creeksBetween, creekWater } from './streetCreeks.ts';
import { avenueX } from './streetDistance.ts';
import { streetWalking } from './streetWalking.ts';

it('walks across the mounted creek deck and dry banks and rejects the submerged bed after a tile reload', () => {
  const scene = new T.Scene();
  const paving = new T.MeshBasicMaterial();
  const streets = coastalStreets(scene, 17, paving);
  const walking = streetWalking(scene);
  try {
    const sites = districtPlaces([{ id: 'neighbour', label: 'Neighbour', group: 'Team' }]);
    const { lane } = sites[0]!;
    const z = creeksBetween(lane - laneSpacing, lane)[0]!;
    streets.update(sites, []);
    const focus = (at: number) => {
      if (streets.focus(v(avenueX(at), streetHeight(at), at), '')) walking.invalidate();
    };
    for (const direction of [1, -1]) {
      focus(z);
      const start = z - direction * 4;
      let pose = walking.start(v(avenueX(start), streetHeight(start), start), direction > 0 ? Math.PI : 0)!;
      expect(pose).toBeDefined();
      for (let step = 0; step < 40; step++) {
        const target = pose.z + direction * .24;
        const bearing = Math.atan2(avenueX(target) - pose.x, pose.z - target);
        pose = walking.step({ ...pose, bearing }, 1, 0, .1)!;
        expect(pose.y).toBeCloseTo(streetHeight(pose.z), 3);
      }
      expect((pose.z - z) * direction).toBeGreaterThan(4);
      expect(walking.start(v(avenueX(z) - 6, creekWater(z) - .35, z), 0)).toBeUndefined();
      focus(0);
      expect(walking.start(v(avenueX(z), streetHeight(z), z), 0)).toBeUndefined();
    }
  } finally {
    streets.release();
    dispose(scene);
    paving.dispose();
  }
});

it('supports an off-road turn on the promenade and stops at each transformed instance', () => {
  const scene = new T.Scene();
  const paving = new T.MeshBasicMaterial();
  const town = new T.Group();
  scene.add(town);
  promenade(town, 13, paving);
  springBridge(town, 13);
  const walls = new T.InstancedMesh(new T.BoxGeometry(.12, 2, 3), paving, 2);
  walls.position.set(-1, 1, 1);
  walls.setMatrixAt(0, new T.Matrix4().makeTranslation(-2, 0, 0));
  walls.setMatrixAt(1, new T.Matrix4().makeTranslation(2, 0, 0));
  town.add(walls);
  const walking = streetWalking(scene);
  try {
    for (const direction of [1, -1]) {
      let pose = walking.start(v(-1, 0, 1), direction * Math.PI / 2)!;
      expect(pose).toBeDefined();
      for (let step = 0; step < 20; step++) pose = walking.step(pose, 1, 0, .1)!;
      expect((pose.x + 1) * direction).toBeGreaterThan(1.5);
      expect((pose.x + 1) * direction).toBeLessThan(1.9);
    }
    expect(walking.start(v(0, 0, 0), 0)).toBeDefined();
    expect(walking.start(v(6, river.water, 0), 0)).toBeUndefined();
  } finally {
    dispose(scene);
    paving.dispose();
  }
});
