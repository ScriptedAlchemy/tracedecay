import { Group } from 'three';
import { expect, it } from 'vitest';
import { crossing, island } from './atlasTerrain.ts';
import { dispose, v } from './models.ts';
import { brush } from './paint.ts';
import { advance, restorePose, walkRoad, walkZone, type WalkPose } from './walkRoad.ts';

it('keeps progress on each side of a resized bridge and at the gate, within the new rails', () => {
  const before = { path: 'src', near: 0.4, far: 0.8, length: 1.214 };
  const after = { path: 'src', near: 0.1, far: 0.7, length: 0.914 };
  function restore(distance: number) {
    const pose = { path: 'src', distance, side: 0.02, facing: -1 } as const;
    const next = restorePose(pose, before, after);
    expect(walkZone(after, next.distance)).toBe(walkZone(before, distance));
    expect(next.facing).toBe(-1);
    return next;
  }
  expect(restore(0.2).distance).toBeCloseTo(0.05);
  expect(restore(0.2).side).toBeLessThan(0.02);
  expect(restore(0.4).distance).toBe(after.near);
  expect(restore(0.8).distance).toBe(after.far);
  expect(restore(1).distance).toBeCloseTo(0.8);
  expect(restore(1.205).distance).toBeCloseTo(0.905);
  expect(restore(before.length).distance).toBe(after.length);
  const tiny = { path: 'src', near: 0, far: 0.001, length: 0.002 };
  const gate = restorePose({ path: 'src', distance: 1.205, side: 0, facing: 1 }, before, tiny);
  expect(walkZone(tiny, gate.distance)).toBe('Gate');
});

it('follows each plank incline, keeps inside both rails and stops before the gate', () => {
  for (let i = 0; i < 6; i++) {
    const angle = (i * Math.PI) / 3;
    const root = new Group();
    const hub = island(v(), 1, brush(42));
    const goal = island(v(Math.sin(angle) * 1.14, 0, Math.cos(angle) * 1.14), i / 6, brush(100 + i));
    const bridge = crossing(root, hub, goal);
    const road = walkRoad('test', bridge, 0.922);
    for (let j = 0; j < bridge.sections; j++) {
      const a = j / bridge.sections,
        b = (j + 1) / bridge.sections;
      expect(road.floor(road.near + (a + b) * 0.5 * bridge.span)).toBeCloseTo(
        (bridge.deck(a) + bridge.deck(b)) * 0.5 + 0.0045,
        8,
      );
    }
    let pose: WalkPose = { path: road.path, distance: 0, side: 0, facing: 1 };
    for (let j = 0; j < 100; j++) {
      pose = advance(road, pose, 1, 1, 1);
      if (pose.distance >= road.near && pose.distance <= road.far)
        expect(Math.abs(pose.side)).toBeLessThanOrEqual(0.012);
    }
    expect(pose.distance).toBe(road.length);
    for (let j = 0; j < 100; j++) pose = advance(road, pose, -1, -1, 1);
    expect(pose).toMatchObject({ distance: 0, facing: -1 });
    expect(Math.abs(pose.side)).toBe(0);
    dispose(root);
  }
});
