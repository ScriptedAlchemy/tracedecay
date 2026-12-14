import * as T from 'three';
import { expect, it } from 'vitest';
import { crossing, island, shoreline, terrain } from './atlasTerrain.ts';
import { batch, dispose, v } from './models.ts';
import { brush } from './paint.ts';
import { region } from './region.ts';
import { walkingObstacles, walkSurface } from './walking.ts';
import { paintedSurface } from './surfaces.ts';

function span(distance: number, from: number, to: number) {
  const random = brush(42);
  const a = island(v(), from, random);
  const b = island(v(distance * 0.6, 0, -distance * 0.8), to, random);
  const root = new T.Group();
  crossing(root, a, b);
  batch(root);
  root.updateMatrixWorld();
  const start = a.landings[0]!, end = b.landings[0]!;
  const axis = end.clone().sub(start).setY(0);
  const length = axis.length();
  axis.normalize();
  const side = v(-axis.z, 0, axis.x);
  const at = (s: number, offset: number) => start.clone().lerp(end, s / length).addScaledVector(side, offset);
  return { root, at, length, side };
}

it.each([[0.92, 1, 1], [1, 0, 1], [1, 1, 0], [4, 0.5, 1]] as const)(
  'leaves the walking lane and sightline clear across %s plot spacings (%s to %s)',
  (distance, from, to) => {
    const { root, at, length } = span(distance, from, to);
    const boards = 4 * Math.min(9, Math.max(2, Math.ceil(length / 0.15)));
    for (let i = 0; i < boards; i++) {
      for (const offset of [-0.024, 0, 0.024]) {
        const p = at((i + 0.5) * length / boards, offset);
        const ray = new T.Raycaster(p.clone().add(v(0, 0.12, 0)), v(0, -1, 0));
        const height = ray.intersectObject(root)[0]!.point.y - p.y;
        expect(height).toBeGreaterThan(0.009);
        expect(height).toBeLessThan(0.022);
      }
    }
    dispose(root);
  },
);

it('supports both banks and leaves daylight between braced piers', () => {
  const { root, at, length, side } = span(1.18, 0.65, 0.65);
  const run = length / Math.ceil(length / 0.15);
  const across = (s: number, level: number, reach = 0.2) =>
    new T.Raycaster(at(s, -0.1).setY(level), side, 0, reach).intersectObject(root)[0];
  for (const s of [0.04, length - 0.04]) {
    expect(across(s, 0.008, 0.05)).toBeDefined();
    expect(across(s, 0.06, 0.05)).toBeDefined();
  }
  expect(across(run + 0.026, 0.08)).toBeDefined();
  expect(across(run * 1.5, 0.03)).toBeUndefined();
  dispose(root);
});

it.each(['rural', 'track'] as const)('keeps the full admitted %s meadow tread level before its shoulders taper', grade => {
  const random = brush(42), root = new T.Group();
  const a = island(v(), 0.35, random), b = island(v(1.1, 0, -0.45), 0.9, random);
  const bridge = crossing(root, a, b, '#788a57', grade);
  const surface = walkSurface(bridge.ground, [], 1);
  const axis = bridge.end.clone().sub(bridge.start).setY(0).normalize();
  const side = v(-axis.z, 0, axis.x);
  const face = bridge.ground[0]!;
  const half = Math.hypot(face[1].x - face[2].x, face[1].y - face[2].y, face[1].z - face[2].z) / 2;
  batch(root);
  root.updateMatrixWorld();
  for (const along of [0.05, 0.2, 0.4, 0.6, 0.8, 0.95]) {
    for (const across of [-0.99, -0.95, -0.5, 0, 0.5, 0.95, 0.99]) {
      const p = bridge.start.clone().lerp(bridge.end, along).addScaledVector(side, half * across);
      const expected = surface.height(p.x, p.z);
      expect(expected).toBeDefined();
      const ray = new T.Raycaster(p.clone().setY(1), v(0, -1, 0));
      expect(ray.intersectObject(root)[0]!.point.y).toBeCloseTo(expected!, 5);
    }
  }
  dispose(root);
});

it('breaks the beach with a low ledge and leaves the tidal shelf exposed', () => {
  const site = island(v(), 0.8, brush(42));
  const land = region(42);
  const root = new T.Group();
  root.add(terrain([site], land));
  shoreline(root, site, brush(42), land);
  batch(root);
  root.updateMatrixWorld();
  const shore = site.outline[9]!.clone().lerp(site.outline[10]!, 0.5);
  const height = (radius: number) => {
    const origin = shore.clone().multiplyScalar(radius).setY(1);
    return new T.Raycaster(origin, v(0, -1, 0)).intersectObject(root)[0]!.point.y;
  };
  expect(height(1.09)).toBeGreaterThan(0.025);
  expect(height(1.09)).toBeLessThan(site.height);
  expect(height(1.21)).toBeLessThan(0.006);
  dispose(root);
});

it.each(['rural', 'track'] as const)('fits %s meadow shoulders to the rendered scallops and welds sloped section ends', grade => {
  const root = new T.Group(), random = brush(42);
  const a = island(v(), 0.35, random, 0.07), b = island(v(1.1, 0, -0.45), 0.9, random, 0.11);
  const bridge = crossing(root, a, b, '#788a57', grade);
  const surface = walkSurface(bridge.ground, [], 1);
  const turfs: T.Mesh[] = [], skirts: T.Mesh[] = [], earth: T.Mesh[] = [];
  root.traverse(part => {
    if (!(part instanceof T.Mesh)) return;
    if (part.name === 'meadow-bank-turf') turfs.push(part);
    if (part.name === 'meadow-bank-skirt') skirts.push(part);
    if (part.parent?.name === 'rural-path' || part.parent?.name === 'worn-track') {
      if (part.material === paintedSurface('earth')) earth.push(part);
    }
  });
  expect(turfs).toHaveLength(bridge.sections);
  expect(new Set(turfs.map(turf => turf.geometry)).size).toBe(1);
  expect(new Set(skirts.map(skirt => skirt.geometry)).size).toBe(1);
  expect(earth.length).toBeGreaterThan(0);
  expect(earth.every(part => part.geometry.hasAttribute('uv') && part.geometry.hasAttribute('color'))).toBe(true);
  expect(walkingObstacles(root)).toEqual([]);
  root.updateMatrixWorld(true);
  const width = grade === 'rural' ? 0.079 : 0.09;
  const ray = new T.Raycaster(v(), v(0, -1, 0));
  for (const [index, turf] of turfs.entries()) {
    const position = turf.geometry.getAttribute('position');
    const rows = 7, last = position.count - rows;
    expect(turf.scale.z / 2).toBeLessThanOrEqual(grade === 'rural' ? 0.06 : 0.065);
    for (const edge of [0, rows - 1]) {
      if (index) {
        const previous = turfs[index - 1]!;
        const end = v().fromBufferAttribute(previous.geometry.getAttribute('position'), last + edge)
          .applyMatrix4(previous.matrixWorld);
        const start = v().fromBufferAttribute(position, edge).applyMatrix4(turf.matrixWorld);
        expect(start.distanceTo(end)).toBeLessThan(1e-7);
      }
      const side = edge ? 1 : -1, inner = side * (width / 2 + 0.003) / turf.scale.z;
      for (let i = rows; i < position.count; i += rows) {
        const before = v().fromBufferAttribute(position, i - rows + edge);
        const after = v().fromBufferAttribute(position, i + edge);
        const rim = before.clone().lerp(after, 0.5);
        const at = rim.clone().setZ((inner + rim.z) / 2).applyMatrix4(turf.matrixWorld);
        const expected = surface.height(at.x, at.z);
        expect(expected).toBeDefined();
        ray.ray.origin.copy(at).setY(1);
        // The floor is the turf, independent of non-blocking grass above it.
        expect(ray.intersectObjects(turfs, false)[0]!.point.y).toBeCloseTo(expected!, 6);
        const outside = rim.clone().add(v(0, 0, side * 0.0001)).applyMatrix4(turf.matrixWorld);
        expect(surface.height(outside.x, outside.z)).toBeUndefined();
      }
    }
  }
  const profiles = new Set([...turfs, ...skirts].map(mesh => mesh.geometry));
  expect(profiles.size).toBe(2);
  batch(root);
  const bankDraws = root.children.filter((part): part is T.InstancedMesh =>
    part instanceof T.InstancedMesh && profiles.has(part.geometry));
  expect(bankDraws).toHaveLength(2);
  expect(bankDraws.every(draw => draw.count === bridge.sections)).toBe(true);
  dispose(root);
});
