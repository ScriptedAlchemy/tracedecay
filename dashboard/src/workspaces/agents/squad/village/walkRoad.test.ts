import { Group } from 'three';
import { expect, it } from 'vitest';
import { crossing, island } from './atlasTerrain.ts';
import { dispose, v } from './models.ts';
import { brush } from './paint.ts';
import { advance, walkRoad, type WalkPose } from './walkRoad.ts';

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
