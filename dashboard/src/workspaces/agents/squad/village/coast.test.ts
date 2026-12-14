import { Group, Raycaster } from 'three';
import { expect, it } from 'vitest';
import { doorstepFile, streetResidents } from './coast.ts';
import { addresses, coastalRoute } from './coastalRoutes.ts';
import { currentHomes } from './history.ts';
import { dispose, group, v } from './models.ts';
import type { Resident } from './residents.ts';
import { springPier } from './springPier.ts';
import { hallStairs, springBridge } from './springRiver.ts';
import { bank, river, stairs, terrace } from './springRoutes.ts';
import { advance, type WalkPose } from './walkRoad.ts';

it('walks from the shared square to every doorstep and back without crossing open water', () => {
  for (const key of addresses) {
    const road = coastalRoute(key);
    let pose: WalkPose = { path: key, side: 0, distance: 0, facing: 1 };
    for (const direction of [1, -1]) {
      for (let i = 0; i < 480; i++) {
        const next = advance(road, pose, direction, 0, 1 / 60);
        if (pose === next) break;
        const { at } = road.position(next);
        expect(at.distanceTo(road.position(pose).at)).toBeLessThan(0.2);
        if (at.x > bank(at.z) && at.x < river.right) {
          if (key === 'pier') expect(Math.abs(at.z + 5.7)).toBeLessThan(0.25);
          else expect(Math.abs(at.z - river.crossing)).toBeLessThan(river.width / 2);
        }
        pose = next;
      }
      expect(pose.distance).toBe(direction > 0 ? road.length : 0);
    }
    expect(road.position(pose).at).toEqual(v());
  }
});

it('keeps feet on the actual masonry arch, hall steps and timber wharf', () => {
  const town = new Group();
  hallStairs(town, () => '#eadac4');
  springBridge(town, 17);
  springPier(group(town, bank(-5.7), 0, -5.7), 17);
  town.updateMatrixWorld();
  const ray = new Raycaster();
  for (const key of ['hall', 'pier', 'observatory'] as const) {
    const road = coastalRoute(key);
    const surfaces = new Set<number>();
    for (let i = 0; i <= 250; i++) {
      const distance = road.length * i / 250;
      const { at } = road.position({ path: key, side: 0, distance, facing: 1 });
      if (key === 'hall' ? -at.z < stairs.first : key === 'pier' ? at.x <= bank(-5.7) :
        distance < road.near || distance > road.far) continue;
      ray.set(at.clone().add(v(0, 0.2, 0)), v(0, -1, 0));
      const hit = ray.intersectObject(town)[0];
      expect(hit, key + ' ' + i).toBeDefined();
      expect(Math.abs(hit!.point.y - at.y), key + ' ' + i).toBeLessThan(0.035);
      surfaces.add(at.y);
    }
    if (key === 'hall') expect(Math.max(...surfaces)).toBeCloseTo(terrace);
    expect(surfaces.size).toBeGreaterThan(3);
  }
  dispose(town);
});

function resident(id: string, path: string, branch = 'main'): Resident {
  return { place: 0, requests: 0, active: [], actor: {
    id, threadId: id, name: id, parentId: null, link: 'root', provider: 'test',
    status: 'idle', startedAt: null, endedAt: null, checkout: { id: 'checkout', name: 'Test', branch },
    files: [{ id, path, kind: 'file_change', checkoutId: 'checkout', at: '2026-01-01T00:00:01Z', status: 'completed' }],
  } };
}

it('follows a moved file at the door and drops removed or out-of-scope evidence', () => {
  const a = resident('one', 'src/old.ts');
  const b = resident('two', 'tests/view.test.ts');
  const other = resident('three', 'src/view.ts', 'sibling');
  const moved = (to: string | null) => ({ ...a, home: currentHomes([a.actor], {
    checkoutId: 'checkout', branch: 'main', changes: [{ from: 'src/old.ts', to }],
  }).get('one') });
  expect(doorstepFile(moved('src/new.ts'))).toBe('src/new.ts');
  expect(doorstepFile(moved(null))).toBeUndefined();
  const street = streetResidents([a, b, other], 'one');
  expect(street.doors.get('observatory')).toEqual([b]);
  expect(street.neighbors).toEqual([b]);
  expect(streetResidents([b, other], 'one').doors.size).toBe(0);
});
