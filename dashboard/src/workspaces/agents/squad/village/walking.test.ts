import { Box3, BoxGeometry, Group, Mesh, MeshBasicMaterial, Sphere, Triangle, Vector3,
  type BufferGeometry, type Object3D } from 'three';
import { OBB } from 'three/examples/jsm/math/OBB.js';
import { describe, expect, it } from 'vitest';
import { isFloorDetail, markFloorDetail, obstacleBox, walkStep, walkSurface,
  type GroundFace, type WalkObstacle, type WalkPose } from './walking.ts';

const pose = (x = 0, z = 0): WalkPose => ({ x, y: 0, z, bearing: 0, tilt: 0 });

// Collect before instancing so a distant building cannot turn a whole batch's
// bounding box into an invisible wall. The world transform includes rotation and scale.
function walkingObstacles(root: Object3D) {
  root.updateWorldMatrix(true, true);
  const boxes: WalkObstacle[] = [];
  const measured = new Set<BufferGeometry>();
  function visit(part: Object3D) {
    if (isFloorDetail(part)) return;
    if (part instanceof Mesh) {
      // Repeated trim and roof pieces share geometry; each placement still gets
      // its own obstacle, and every new collection refreshes changed vertices.
      if (!measured.has(part.geometry)) {
        part.geometry.computeBoundingBox();
        measured.add(part.geometry);
      }
      if (part.geometry.boundingBox) {
        boxes.push(obstacleBox(part.geometry.boundingBox, part.matrixWorld));
      }
    }
    for (const child of part.children) visit(child);
  }
  visit(root);
  return boxes;
}

function rectangularGround(x: number, z: number, width: number, depth: number, y = 0): GroundFace[] {
  const a = new Vector3(x - width / 2, y, z - depth / 2);
  const b = new Vector3(x + width / 2, y, z - depth / 2);
  const c = new Vector3(x + width / 2, y, z + depth / 2);
  const d = new Vector3(x - width / 2, y, z + depth / 2);
  return [[a, b, c], [a, c, d]];
}

// An intentionally unindexed reference uses Three's triangle barycentrics and
// checks every obstacle. It does not share the production bucket selection.
function referenceSurface(faces: readonly GroundFace[], obstacles: readonly WalkObstacle[], unit: number) {
  const projected = faces.map(face => ({ face,
    triangle: face.map(p => new Vector3(p.x, 0, p.z)) as [Vector3, Vector3, Vector3] }));
  const point = new Vector3(), weights = new Vector3(), radius = unit * 0.16;
  function height(x: number, z: number) {
    let top: number | undefined;
    point.set(x, 0, z);
    for (const { face, triangle: [a, b, c] } of projected) {
      if (x < Math.min(a.x, b.x, c.x) || x > Math.max(a.x, b.x, c.x) ||
        z < Math.min(a.z, b.z, c.z) || z > Math.max(a.z, b.z, c.z)) continue;
      if (!Triangle.getBarycoord(point, a, b, c, weights) ||
        Math.min(weights.x, weights.y, weights.z) < -1e-7) continue;
      const y = face[0].y * weights.x + face[1].y * weights.y + face[2].y * weights.z;
      top = top === undefined ? y : Math.max(top, y);
    }
    return top;
  }
  function grounded(x: number, z: number) {
    const y = height(x, z);
    if (y === undefined) return;
    for (let i = 0; i < 8; i++) {
      const angle = i * Math.PI / 4;
      const rim = height(x + Math.cos(angle) * radius, z + Math.sin(angle) * radius);
      if (rim === undefined || Math.abs(rim - y) > unit * 0.3) return;
    }
    const body = new Sphere(new Vector3(), radius);
    for (const { bounds: { min, max }, shape } of obstacles) {
      if (max.y <= y + unit * 0.3 || min.y >= y + unit * 1.3 + radius ||
        x + radius < min.x || x - radius > max.x || z + radius < min.z || z - radius > max.z) continue;
      body.center.set(x, Math.max(min.y, Math.min(max.y, y + unit * 0.72)), z);
      if (shape.intersectsSphere(body)) return;
    }
    return y;
  }
  return { height, grounded };
}

function sameHeight(actual: number | undefined, expected: number | undefined, label: string) {
  if (expected === undefined) expect(actual, label).toBeUndefined();
  else expect(actual, label).toBeCloseTo(expected, 10);
}

function adjacent(value: number, direction: -1 | 1) {
  if (!value) return direction * Number.MIN_VALUE;
  const bits = new DataView(new ArrayBuffer(8));
  bits.setFloat64(0, value);
  bits.setBigUint64(0, bits.getBigUint64(0) + ((value > 0) === (direction > 0) ? 1n : -1n));
  return bits.getFloat64(0);
}

describe('grounded repository traversal', () => {
  it('matches an unindexed survey across overlapping floors, holes and rotated obstacles', () => {
    const ground = [
      ...rectangularGround(-2.2, 0, 4, 8),
      ...rectangularGround(2.2, 0, 4, 8, 0.12),
      ...rectangularGround(-2.2, 1, 2, 2, 0.24),
    ];
    const root = new Group(), geometry = new BoxGeometry(0.26, 2, 2.4), material = new MeshBasicMaterial();
    for (const side of [-1, 1]) {
      const wall = new Mesh(geometry, material);
      wall.position.set(side * 2.1, 1, -1.5);
      wall.rotation.y = side * Math.PI / 4;
      root.add(wall);
    }
    const obstacles = walkingObstacles(root), expected = referenceSurface(ground, obstacles, 1);
    const actual = walkSurface(ground, obstacles, 1);
    for (let x = -5; x <= 5; x += 0.25) for (let z = -4.5; z <= 4.5; z += 0.5) {
      sameHeight(actual.height(x, z), expected.height(x, z), `floor ${x},${z}`);
      sameHeight(actual.grounded(x, z), expected.grounded(x, z), `foot ${x},${z}`);
    }
    expect(actual.height(-2.2, 1)).toBeCloseTo(0.24);
    expect(actual.height(0, 0)).toBeUndefined();
    expect(actual.height(-0.25, 0)).toBe(0);
    expect(actual.grounded(-0.25, 0)).toBeUndefined();
    expect(actual.grounded(-0.5, 0)).toBe(0);
    geometry.dispose(); material.dispose();
  });

  it('retains sphere contact at positive and negative bucket edges including adjacent floats', () => {
    for (const unit of [0.6, 1, 1.6]) for (const sign of [-1, 1]) for (const toward of [-1, 1])
      for (const axis of ['x', 'z'] as const) {
        const edge = sign * unit * 2, radius = unit * 0.16;
        const inner = edge + toward * radius, outer = inner + toward * unit * 0.2;
        const bounds = new Box3(new Vector3(-unit * 0.4, 0, -unit * 0.4),
          new Vector3(unit * 0.4, unit * 2, unit * 0.4));
        bounds.min[axis] = Math.min(inner, outer);
        bounds.max[axis] = Math.max(inner, outer);
        const obstacles = [{ bounds, shape: new OBB().fromBox3(bounds) }];
        const ground = rectangularGround(0, 0, 20 * unit, 20 * unit);
        const expected = referenceSurface(ground, obstacles, unit);
        const actual = walkSurface(ground, obstacles, unit);
        const query = (at: number): readonly [number, number] => axis === 'x' ? [at, 0] : [0, at];
        for (const at of [adjacent(edge, -1), edge, adjacent(edge, 1)]) {
          const [x, z] = query(at);
          sameHeight(actual.grounded(x, z), expected.grounded(x, z), `${axis}=${at}, unit=${unit}, toward=${toward}`);
        }
        expect(actual.grounded(...query(edge - toward * radius * 0.001))).toBe(0);
        expect(actual.grounded(...query(edge + toward * radius * 0.001))).toBeUndefined();
      }
  });

  it('combines local floors with enormous floor and wall fallbacks without filling the intervening cells', () => {
    const ground = [...rectangularGround(0, 0, 1e6, 1e6, 2),
      ...rectangularGround(-2, -2, 2, 2, 2.2)];
    const bounds = new Box3(new Vector3(-4e5, 2, -0.05), new Vector3(4e5, 4, 0.05));
    const obstacles = [{ bounds, shape: new OBB().fromBox3(bounds) }];
    const actual = walkSurface(ground, obstacles, 1), expected = referenceSurface(ground, obstacles, 1);
    for (const [x, z] of [[-2, -2], [2.5e5, 0], [-2.5e5, 1], [5e5 + 1, 0]]) {
      sameHeight(actual.height(x!, z!), expected.height(x!, z!), `wide floor ${x},${z}`);
      sameHeight(actual.grounded(x!, z!), expected.grounded(x!, z!), `wide foot ${x},${z}`);
    }
    expect(actual.grounded(-2, -2)).toBeCloseTo(2.2);
    expect(actual.grounded(2.5e5, 0)).toBeUndefined();
    expect(actual.grounded(-2.5e5, 1)).toBeCloseTo(2, 10);
  });

  it('stays on terrain instead of crossing open water or walking over a cliff', () => {
    const surface = walkSurface([
      ...rectangularGround(0, 0, 4, 4),
      ...rectangularGround(5, 0, 4, 4, 2),
    ], [], 1);
    expect(surface.height(2.5, 0)).toBeUndefined();
    expect(surface.grounded(1.99, 0)).toBeUndefined();
    const at = surface.move(pose(), 6, 0);
    expect(at.x).toBeGreaterThan(1.7);
    expect(at.x).toBeLessThanOrEqual(1.84);
    expect(at.y).toBe(0);
  });

  it('substeps fast input and slides along a wall without tunneling through it', () => {
    const wall = new Mesh(new BoxGeometry(0.1, 3, 8), new MeshBasicMaterial());
    wall.position.set(1, 1.5, 0);
    const surface = walkSurface(rectangularGround(0, 0, 20, 20), walkingObstacles(wall), 1);
    const at = surface.move(pose(), 6, -3);
    expect(at.x).toBeLessThan(0.8);
    expect(at.x).toBeGreaterThan(0.65);
    expect(at.z).toBeCloseTo(-3);
    wall.geometry.dispose();
    wall.material.dispose();
  });

  it('slides along rotated solids and unsupported deck edges without losing low-rate input', () => {
    const wall = new Mesh(new BoxGeometry(0.1, 3, 6), new MeshBasicMaterial());
    wall.position.y = 1.5;
    wall.rotation.y = Math.PI / 4;
    const floor = rectangularGround(0, 0, 20, 20);
    const deck = rectangularGround(-2, 0, 4, 6);
    for (const pt of new Set(deck.flat())) (pt as Vector3).applyAxisAngle(new Vector3(0, 1, 0), Math.PI / 4);
    for (const surface of [walkSurface(floor, walkingObstacles(wall), 1), walkSurface(deck, [], 1)]) {
      const at = surface.move(pose(-0.15, 0.15), 1, 0);
      expect(at.x).toBeGreaterThan(0.3);
      expect(at.z).toBeGreaterThan(0.5);
      expect(surface.grounded(at.x, at.z)).toBe(0);
    }
    const open = walkSurface(floor, [], 1);
    for (const rate of [5, 10, 15, 60]) {
      let at = pose();
      for (let i = 0; i < rate; i++) at = walkStep(at, new Set(['forward']), 1 / rate, open);
      expect(at.z).toBeCloseTo(-2.4);
    }
    wall.geometry.dispose();
    wall.material.dispose();
  });

  it('blocks a swept corner graze even when both endpoints are clear', () => {
    const box = new Mesh(new BoxGeometry(1, 3, 1), new MeshBasicMaterial());
    box.position.y = 1.5;
    const surface = walkSurface(rectangularGround(0, 0, 20, 20), walkingObstacles(box), 1);
    const start = pose(-0.632936075, -0.590509668);
    const shift = 0.06 / Math.SQRT2;
    expect(surface.grounded(start.x, start.z)).toBe(0);
    expect(surface.grounded(start.x + shift, start.z - shift)).toBe(0);
    const end = surface.move(start, shift, -shift);
    for (let i = 0; i <= 20; i++) {
      expect(surface.grounded(start.x + (end.x - start.x) * i / 20, start.z + (end.z - start.z) * i / 20)).toBe(0);
    }
    box.geometry.dispose();
    box.material.dispose();
  });

  it('omits decorative tread from body obstacles while retaining rails and requiring authoritative ground', () => {
    const root = new Group(), tread = new Group(), nested = new Group();
    const material = new MeshBasicMaterial(), geometry = new BoxGeometry(0.2, 0.02, 0.3);
    root.add(tread);
    tread.add(nested);
    for (let i = 0; i < 20; i++) {
      const stone = new Mesh(geometry, material);
      stone.position.set((i % 5 - 2) * 0.2, 0.01, Math.floor(i / 5) * 0.3);
      nested.add(stone);
    }
    markFloorDetail(tread);
    const rail = new Mesh(new BoxGeometry(0.1, 3, 8), material);
    rail.position.set(1, 1.5, 0);
    root.add(rail);

    const obstacles = walkingObstacles(root);
    expect(obstacles).toHaveLength(1);
    const surface = walkSurface(rectangularGround(0, 0, 8, 8), obstacles, 1);
    expect(surface.grounded(0, 0)).toBe(0);
    expect(surface.grounded(1, 0)).toBeUndefined();
    expect(walkSurface([], obstacles, 1).grounded(0, 0)).toBeUndefined();
    geometry.dispose(); rail.geometry.dispose(); material.dispose();
  });

  it('measures shared geometry under each transform and refreshes vertices on the next collection', () => {
    const root = new Group(), geometry = new BoxGeometry(), material = new MeshBasicMaterial();
    const first = new Mesh(geometry, material), second = new Mesh(geometry, material);
    const rotated = new Mesh(geometry, material);
    first.position.set(2, 0.5, 0);
    second.position.set(-2, 0.5, 0);
    second.scale.x = 2;
    rotated.position.set(0, 0.5, -3);
    rotated.rotation.y = Math.PI / 2;
    root.add(first, second, rotated);
    const ground = rectangularGround(0, 0, 16, 16);
    const before = walkingObstacles(root);
    expect(before.slice(0, 2).map(({ bounds }) => [bounds.min.x, bounds.max.x])).toEqual([[1.5, 2.5], [-3, -1]]);
    expect(walkSurface(ground, before, 1).grounded(-2, 0)).toBeUndefined();
    expect(walkSurface(ground, before, 1).grounded(4, 0)).toBe(0);
    expect(walkSurface(ground, before, 1).grounded(0, -5)).toBe(0);

    // Editing the attribute directly deliberately leaves its previous bounds stale.
    const position = geometry.getAttribute('position');
    for (let i = 0; i < position.count; i++) position.setX(i, position.getX(i) + 2);
    position.needsUpdate = true;
    expect(geometry.boundingBox!.max.x).toBe(0.5);
    const after = walkingObstacles(root);
    expect(after.slice(0, 2).map(({ bounds }) => [bounds.min.x, bounds.max.x])).toEqual([[3.5, 4.5], [1, 3]]);
    expect(after[1]!.shape.center.x).toBe(2);
    expect(after[2]!.shape.center.x).toBeCloseTo(0);
    expect(after[2]!.shape.center.z).toBeCloseTo(-5);
    const surface = walkSurface(ground, after, 1);
    expect(surface.grounded(-2, 0)).toBe(0);
    expect(surface.grounded(4, 0)).toBeUndefined();
    expect(surface.grounded(2, 0)).toBeUndefined();
    expect(surface.grounded(0, -3)).toBe(0);
    expect(surface.grounded(0, -5)).toBeUndefined();
    geometry.dispose(); material.dispose();
  });

  it('retains narrow rotated passages through transformed geometry and ignores overhead roofs', () => {
    const root = new Group();
    root.position.set(8, 0, -4);
    root.rotation.y = Math.PI / 4;
    root.scale.setScalar(1.6);
    const geometry = new BoxGeometry(0.12, 1, 10), material = new MeshBasicMaterial();
    for (const side of [-1, 1]) {
      const rail = new Mesh(geometry, material);
      rail.position.set(side * 0.45, 0.5, 0);
      root.add(rail);
    }
    const roof = new Mesh(new BoxGeometry(12, 0.1, 12), material);
    roof.position.y = 3;
    root.add(roof);
    const surface = walkSurface(rectangularGround(8, -4, 30, 30), walkingObstacles(root), 1.6);
    for (const z of [-4, -2, 0, 2, 4]) {
      const center = root.localToWorld(new Vector3(0, 0, z));
      expect(surface.grounded(center.x, center.z)).toBe(0);
    }
    const rail = root.localToWorld(new Vector3(0.45, 0, 0));
    expect(surface.grounded(rail.x, rail.z)).toBeUndefined();
    geometry.dispose(); roof.geometry.dispose(); material.dispose();
  });

  it('refreshes every shared-geometry obstacle when its vertices change between surveys', () => {
    const root = new Group();
    const geometry = new BoxGeometry(0.4, 2, 0.4), material = new MeshBasicMaterial();
    for (const side of [-1, 1]) {
      const post = new Mesh(geometry, material);
      post.position.set(side * 1.5, 1, 0);
      root.add(post);
    }
    const ground = rectangularGround(0, 0, 8, 8);
    const before = walkSurface(ground, walkingObstacles(root), 1);
    for (const side of [-1, 1]) expect(before.grounded(side * 1.95, 0)).toBe(0);
    const vertices = geometry.getAttribute('position');
    for (let i = 0; i < vertices.count; i++) vertices.setX(i, vertices.getX(i) * 3);
    vertices.needsUpdate = true;
    const after = walkSurface(ground, walkingObstacles(root), 1);
    for (const side of [-1, 1]) expect(after.grounded(side * 1.95, 0)).toBeUndefined();
    geometry.dispose(); material.dispose();
  });

  it('blocks a low overhang through eye height while allowing a roof above the head', () => {
    for (const unit of [0.6, 1, 1.6]) {
      const roof = new Mesh(new BoxGeometry(2 * unit, 0.08 * unit, 2 * unit), new MeshBasicMaterial());
      // Eyes are 1.3 units above the ground: this slab intersects the camera.
      roof.position.set(0, 2 + 1.28 * unit, 0);
      const ground = rectangularGround(0, 0, 10 * unit, 10 * unit, 2);
      const low = walkSurface(ground, walkingObstacles(roof), unit);
      expect(low.grounded(0, 0)).toBeUndefined();
      const stopped = low.move({ x: 0, y: 2, z: 3 * unit }, 0, -3 * unit);
      expect(stopped.z).toBeGreaterThan(unit);
      roof.position.y = 2 + 1.8 * unit;
      const high = walkSurface(ground, walkingObstacles(roof), unit);
      expect(high.grounded(0, 0)).toBe(2);
      expect(high.move({ x: 0, y: 2, z: 3 * unit }, 0, -3 * unit).z).toBeCloseTo(0);
      roof.geometry.dispose();
      roof.material.dispose();
    }
  });

  it('keeps diagonal speed bounded and drops elapsed time accumulated while a page was suspended', () => {
    const surface = walkSurface(rectangularGround(0, 0, 30, 30), [], 1);
    const straight = walkStep(pose(), new Set(['forward']), 0.05, surface);
    const diagonal = walkStep(pose(), new Set(['forward', 'right']), 0.05, surface);
    expect(Math.hypot(diagonal.x, diagonal.z)).toBeCloseTo(Math.hypot(straight.x, straight.z));
    expect(walkStep(pose(), new Set(['forward']), 120, surface)).toEqual(straight);
    expect(walkStep(pose(), new Set(), 0.05, surface)).toEqual(pose());
    expect(walkStep(pose(), new Set(['turn-right']), 0.05, surface).bearing).toBeGreaterThan(0);
  });
});

it('protects the head beneath a sloping sign and the body beside transformed walls', () => {
  const ground = rectangularGround(0, 0, 20, 20);
  const material = new MeshBasicMaterial();
  const sign = new Mesh(new BoxGeometry(2, 0.1, 1.4), material);
  sign.position.y = 1.1;
  sign.rotation.z = 0.55;
  const street = walkSurface(ground, walkingObstacles(sign), 1);
  expect(street.move(pose(0.36, 1.4), 0, -1.4).z).toBeGreaterThan(0.7);
  const parent = new Group(), wall = new Mesh(new BoxGeometry(1.5, 2, 0.4), material);
  wall.position.y = 1;
  wall.rotation.y = Math.PI / 4;
  parent.add(wall);
  for (const scale of [2.5, -2.5, -1]) {
    parent.scale.x = scale;
    const surface = walkSurface(ground, walkingObstacles(parent), 1);
    expect(surface.grounded(-0.6 * scale, 0.2)).toBeUndefined();
    expect(surface.grounded(0, 2)).toBe(0);
  }
  sign.geometry.dispose(); wall.geometry.dispose(); material.dispose();
});
