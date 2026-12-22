import { runPace } from './walkRoad.ts';
import { expect, it } from 'vitest';
import { advance, restorePose, walkZone, type WalkPose } from './walkRoad.ts';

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

it.each([-1, 1])('keeps diagonal steps inside the bridge and stops at both ends (side %s)', side => {
  const road = { path: 'src', near: 0.25, far: 0.75, length: 1 };
  let pose: WalkPose = { path: road.path, distance: 0, side: 0, facing: 1 };
  for (let i = 0; i < 100; i++) {
    pose = advance(road, pose, 1, side, 0.08);
    if (walkZone(road, pose.distance) === 'Bridge')
      expect(Math.abs(pose.side)).toBeLessThanOrEqual(0.012);
  }
  expect(pose.distance).toBe(road.length);
  for (let i = 0; i < 100; i++) pose = advance(road, pose, -1, side, 0.08);
  expect(pose).toMatchObject({ distance: 0, facing: -1 });
  expect(Math.abs(pose.side)).toBe(0);
  expect(walkZone(road, pose.distance)).toBe('Market square');
});

it('runs only on a clear stretch of a held walk and arrives at walking pace', () => {
  expect(runPace(1500, 20)).toBe(1);
  expect(runPace(60_000, 20)).toBe(4);
  expect(runPace(60_000, 0)).toBe(1);
  expect(runPace(60_000, .75)).toBe(2.5);
});
