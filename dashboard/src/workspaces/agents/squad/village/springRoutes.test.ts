import { Group, Raycaster } from 'three';
import { expect, it } from 'vitest';
import { crossing, island } from './atlasTerrain.ts';
import { box, dispose, v } from './models.ts';
import { brush } from './paint.ts';
import { springRoads, springRoute, streetCamera } from './springRoutes.ts';
import { advance, type WalkPose } from './walkRoad.ts';
import { rectangularGround, walkingObstacles, walkSurface } from './walking.ts';

const pose = (path: string, distance = 0, side = 0): WalkPose => ({ path, distance, side, facing: 1 });

it('walks the supplied bent deck to its gate and back without rounding through water', () => {
  const surface = walkSurface([
    ...rectangularGround(-2, 0, 5, 1.5), ...rectangularGround(0, 2, 1.5, 5),
  ], [], 1);
  const route = springRoute('src/target.ts', { points: [v(-4, 0, 0), v(), v(0, 0, 4)], near: 1, far: 7 }, surface)!;
  let current = pose(route.path);
  for (let i = 0; i < 300; i++) {
    current = advance(route, current, 1, 0, 1 / 60);
    const position = route.position(current)!;
    expect(Math.min(Math.abs(position.at.x), Math.abs(position.at.z))).toBeLessThan(1e-8);
    expect(surface.grounded(position.at.x, position.at.z)).toBeCloseTo(position.at.y);
    expect(Number.isFinite(position.yaw)).toBe(true);
  }
  expect(current.distance).toBe(route.length);
  expect(route.position(current)!.at).toEqual(v(0, 0, 4));
  for (let i = 0; i < 300; i++) current = advance(route, current, -1, 0, 1 / 60);
  expect(route.position(current)!.at).toEqual(v(-4, 0, 0));
});

it('selects only admitted direct graph neighbours and reverses their bridge intervals', () => {
  const surface = walkSurface(rectangularGround(0, 0, 30, 30), [], 1);
  const roads = springRoads('origin', [
    { id: 'native:reverse', from: 'docs', to: 'origin', points: [v(8, 0, 0), v()], near: 2, far: 5 },
    { id: 'native:forward', from: 'origin', to: 'src', points: [v(), v(0, 0, 6)], near: 1, far: 4 },
    { id: 'native:elsewhere', from: 'tests', to: 'assets', points: [v(-6, 0, 0), v(-6, 0, 6)], near: 1, far: 4 },
  ], surface);
  expect(roads.map(road => [road.path, road.id])).toEqual([
    ['docs', 'native:reverse'], ['src', 'native:forward'],
  ]);
  expect(roads[0]!.near).toBe(3 / 16);
  expect(roads[0]!.far).toBe(6 / 16);
  expect(roads[0]!.position(pose('docs'))!.at).toEqual(v());
  expect(roads[0]!.position(pose('docs', roads[0]!.length))!.at).toEqual(v(8, 0, 0));
  expect(springRoads(undefined, [], surface)).toEqual([]);
  expect(springRoads('unconnected', [{ id: 'native:edge', from: 'a', to: 'b',
    points: [v(), v(1, 0, 0)], near: 0, far: 1 }], surface)).toEqual([]);
});

it('withholds a path across missing ground instead of manufacturing a floor', () => {
  const surface = walkSurface([
    ...rectangularGround(-2, 0, 2, 2), ...rectangularGround(2, 0, 2, 2),
  ], [], 1);
  expect(springRoute('missing', { points: [v(-2, 0, 0), v(2, 0, 0)], near: 0, far: 4 }, surface)).toBeUndefined();
  expect(springRoute('empty', { points: [], near: 0, far: 0 }, surface)).toBeUndefined();
});

it('uses rendered arched bridge heights, including its pitched plank sections', () => {
  const root = new Group();
  const a = island(v(), 0.4, brush(42)), b = island(v(1.6, 0, 0), 0.8, brush(43));
  const bridge = crossing(root, a, b, undefined, 'cobbled');
  root.updateMatrixWorld(true);
  const surface = walkSurface(bridge.ground, walkingObstacles(root), 1 / 14.4);
  const route = springRoute('tests', { points: [bridge.start, bridge.end], near: 0, far: bridge.span }, surface)!;
  const ray = new Raycaster(v(), v(0, -1, 0));
  for (let section = 0; section < bridge.sections; section++) {
    const distance = route.length * (section + 0.5) / bridge.sections;
    const position = route.position(pose(route.path, distance))!;
    ray.ray.origin.set(position.at.x, 4, position.at.z);
    const hit = ray.intersectObject(root)[0];
    expect(hit).toBeDefined();
    expect(Math.abs(hit!.point.y - position.at.y)).toBeLessThan(0.0002);
  }
  const midpoint = route.position(pose(route.path, route.length / 2))!.at;
  expect(midpoint.y).toBeGreaterThan((bridge.start.y + bridge.end.y) / 2 + 0.01);
  dispose(root);
});

it('stops lateral steps at the actual deck edge', () => {
  const surface = walkSurface(rectangularGround(0, 0, 6, 0.6), [], 1);
  const route = springRoute('narrow', { points: [v(-2, 0, 0), v(2, 0, 0)], near: 0, far: 4 }, surface)!;
  for (const side of [-0.02, 0.02]) {
    const { at } = route.position(pose(route.path, route.length / 2, side))!;
    expect(Math.abs(at.z)).toBeLessThanOrEqual(0.14);
    expect(surface.grounded(at.x, at.z)).toBe(0);
  }
});

it('clips the follow camera before a rotated building rather than through its wall', () => {
  const root = new Group();
  const wall = box(root, '#ddd2bd', 0, 1.5, -1.4, 4, 3, 0.3);
  wall.rotation.y = 0.31;
  const obstacles = walkingObstacles(root);
  const surface = walkSurface(rectangularGround(0, 0, 30, 30), obstacles, 1);
  const camera = streetCamera(v(), Math.PI, 1.78, { yaw: 0, pitch: 0 }, surface, obstacles);
  const at = v(camera.x, camera.y, camera.z);
  expect(camera.z).toBeGreaterThan(-1.3);
  expect(obstacles.some(obstacle => obstacle.shape.containsPoint(at))).toBe(false);
  const start = v(0, 1.04, 0), direction = at.clone().sub(start);
  const ray = new Raycaster(start, direction.clone().normalize(), 0, direction.length());
  expect(ray.intersectObject(root)).toEqual([]);
  dispose(root);
});

it('does not put the follow camera inside a higher neighbouring plateau', () => {
  const surface = walkSurface([
    ...rectangularGround(0, 0, 30, 30), ...rectangularGround(0, 2, 4, 3, 3),
  ], [], 1);
  const camera = streetCamera(v(), 0, 1.78, undefined, surface, []);
  expect(camera.z).toBeLessThan(0.5);
  expect(camera.y).toBeGreaterThan(surface.height(camera.x, camera.z)!);
});

it('does not cross a wall when the camera boom begins inside its clearance margin', () => {
  const root = new Group();
  box(root, '#ddd2bd', 0, 1.5, 0.32, 4, 3, 0.3);
  const obstacles = walkingObstacles(root);
  const surface = walkSurface(rectangularGround(0, 0, 30, 30), obstacles, 1);
  expect(surface.grounded(0, 0)).toBe(0);
  const camera = streetCamera(v(), 0, 1.78, undefined, surface, obstacles);
  expect(camera.z).toBe(0);
  expect(obstacles.some(obstacle => obstacle.shape.containsPoint(v(camera.x, camera.y, camera.z)))).toBe(false);
  dispose(root);
});

it('keeps the camera invariant under translated and scaled repository layouts', () => {
  const base = walkSurface(rectangularGround(0, 0, 50, 50), [], 1);
  const shift = v(210, 5, -307), unit = 0.4;
  const moved = walkSurface(rectangularGround(shift.x, shift.z, 50 * unit, 50 * unit, shift.y), [], unit);
  const look = { yaw: 0.31, pitch: -0.14 };
  const a = streetCamera(v(), 0.73, 0.6, look, base, []);
  const b = streetCamera(shift, 0.73, 0.6, look, moved, []);
  for (const axis of ['x', 'y', 'z'] as const) expect(b[axis]).toBeCloseTo(a[axis] * unit + shift[axis]);
  expect(b.angle).toBe(a.angle);
  expect(b.pitch).toBeCloseTo(a.pitch);
  expect(b.fov).toBe(a.fov);
});
