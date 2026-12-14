import { BoxGeometry, Group, Mesh, MeshBasicMaterial, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { markFloorDetail, rectangularGround, walkingObstacles, walkStep, walkSurface, type WalkPose } from './walking.ts';

const pose = (x = 0, z = 0): WalkPose => ({ x, y: 0, z, bearing: 0, tilt: 0 });

describe('grounded repository traversal', () => {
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
