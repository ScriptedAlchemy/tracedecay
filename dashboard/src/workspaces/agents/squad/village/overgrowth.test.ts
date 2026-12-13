import * as T from 'three';
import { describe, expect, it, vi } from 'vitest';
import { buildHome, type HomeStyle } from './architecture.ts';
import { riverboat } from './crafts.ts';
import { landmark } from './landscape.ts';
import { batch, v } from './models.ts';
import { weather } from './overgrowth.ts';
import * as paint from './paint.ts';
import { distress } from './signals.ts';
import type { Wear } from './wear.ts';

vi.mock('./paint.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof paint>()),
  leaves: vi.fn(() => new T.Texture()),
  shingles: vi.fn(() => new T.Texture()),
}));

const styles: HomeStyle[] = ['glasshouse', 'mill', 'observatory', 'library', 'forge', 'cottage'];
const levels = [1, 2, 3] as const;
type Part = T.Mesh<T.BufferGeometry, T.Material>;

const homeLot = { halfWidth: 2.7, halfDepth: 2.55, height: 5.5 };
const landmarkLimit = { radius: 3.27, height: 4 };
const maxGrowth = { home: 75, landmark: 75, boat: 40 };
const boatSlack = 0.12;
const groundHeight = 0.12;
const touchSlack = 0.1;
// world.ts mounts the failed-CI pennant beside each home door.
const pennant = { x: 1.86, y: 2.67, z: 1.71, scale: 1.19 };

function meshes(root: T.Object3D) {
  const found: Part[] = [];
  root.updateWorldMatrix(true, true);
  root.traverse((part) => {
    if (part instanceof T.Mesh) found.push(part);
  });
  return found;
}

const where = (mesh: Part) => mesh.getWorldPosition(v()).toArray().map((n) => n.toFixed(2)).join(',');
const placement = (mesh: Part) => [mesh.geometry.id, ...mesh.matrixWorld.elements];
const finish = (mesh: Part) => [mesh.material.uuid, mesh.userData.tint];

function weathered(build: () => T.Group, level: Wear, kind: 'boat' | 'home' | 'landmark') {
  const root = build();
  const bare = meshes(root);
  weather(root, level, kind);
  const all = meshes(root);
  return { root, bare, growth: all.filter((m) => !bare.includes(m)), all };
}

function bounds(parts: Part[]) {
  const box = new T.Box3();
  for (const part of parts) box.expandByObject(part, true);
  return box;
}

function attached(part: Part, others: Part[]) {
  const box = new T.Box3().expandByObject(part, true);
  if (box.min.y <= groundHeight) return true;
  const center = box.getCenter(v());
  const half = box.getSize(v()).multiplyScalar(0.5);
  const ray = new T.Raycaster();
  for (const [axis, sign] of [0, 1, 2].flatMap((a) => [
    [a, 1],
    [a, -1],
  ])) {
    const dir = v();
    dir.setComponent(axis!, sign!);
    ray.set(center, dir);
    ray.far = half.getComponent(axis!) + touchSlack;
    if (ray.intersectObjects(others, false).length) return true;
  }
  return false;
}

function profile(parts: Part[], from: T.Vector3, across: T.Vector3, height: number, width: number) {
  const ray = new T.Raycaster();
  const toward = from.clone().negate().setY(0).normalize();
  const cells: number[] = [];
  for (let y = 0.05; y < height; y += 0.2)
    for (let s = -width; s <= width; s += 0.2) {
      ray.set(from.clone().addScaledVector(across, s).setY(y), toward);
      const hit = ray.intersectObjects(parts, false)[0];
      cells.push(hit ? Math.round(hit.distance * 20) : 0);
    }
  return cells;
}
const outline = (cells: number[]) => cells.map((d) => (d ? 1 : 0)).join('');

describe('overgrowth', () => {
  it.each(styles)('ages a %s home in its lot, attached, under the pennant and clear of proof', (style) => {
    const build = () => buildHome(new T.Group(), style, 42, 2, true);
    let earlier: number[][] = [];
    let previous = profile(meshes(build()), v(0, 0, 9), v(1, 0, 0), 5.5, 2.7);
    const bare = outline(previous);
    for (const level of levels) {
      const { root, growth, all } = weathered(build, level, 'home');
      const box = bounds(all);
      expect(box.min.x).toBeGreaterThanOrEqual(-homeLot.halfWidth);
      expect(box.max.x).toBeLessThanOrEqual(homeLot.halfWidth);
      expect(box.min.z).toBeGreaterThanOrEqual(-homeLot.halfDepth);
      expect(box.max.z).toBeLessThanOrEqual(homeLot.halfDepth);
      expect(box.min.y).toBeGreaterThanOrEqual(-0.001);
      expect(box.max.y).toBeLessThanOrEqual(homeLot.height);
      expect(growth.length).toBeLessThanOrEqual(maxGrowth.home);
      for (const part of growth)
        expect(attached(part, all.filter((m) => m !== part)), where(part)).toBe(true);

      const placed = growth.map(placement);
      expect(placed.length).toBeGreaterThan(earlier.length);
      expect(placed.slice(0, earlier.length)).toEqual(earlier);
      earlier = placed;

      const front = profile(all, v(0, 0, 9), v(1, 0, 0), 5.5, 2.7);
      expect(front, `level ${level}`).not.toEqual(previous);
      previous = front;
      if (level === 3) expect(outline(front)).not.toEqual(bare);

      for (const side of [-1, 1]) {
        const flag = new T.Group();
        distress(flag, side * pennant.x, pennant.y, pennant.z, pennant.scale);
        const cloth = bounds(meshes(flag).filter((m) => m.geometry.type === 'BoxGeometry'));
        for (const part of growth)
          expect(new T.Box3().expandByObject(part, true).intersectsBox(cloth), where(part)).toBe(false);
      }

      const light = all.find((m) => m.name === 'proof-light')!;
      const lens = light.getWorldPosition(v());
      const seen = new T.Raycaster(lens.clone().setZ(9), v(0, 0, -1)).intersectObjects(all, false)[0]!;
      expect(seen.object.parent?.name).toBe('proof-lamp');
      expect(light.userData.tint).toBe('#c1fff0');
      root.clear();
    }
  });

  it.each(styles)('weathers a %s landmark on its own ground and below its signals', (style) => {
    let previous: number[] = [];
    for (const level of [0, ...levels] as const) {
      const { all, growth } = weathered(
        () => {
          const marker = new T.Group();
          landmark(marker, style, 7);
          return marker;
        },
        level,
        'landmark',
      );
      for (const part of growth) {
        const box = new T.Box3().expandByObject(part, true);
        for (const corner of [box.min, box.max])
          expect(Math.hypot(corner.x, corner.z), where(part)).toBeLessThanOrEqual(landmarkLimit.radius);
        expect(box.min.y).toBeGreaterThanOrEqual(-0.001);
        expect(box.max.y).toBeLessThan(landmarkLimit.height);
        expect(attached(part, all.filter((m) => m !== part)), where(part)).toBe(true);
      }
      expect(growth.length).toBeLessThanOrEqual(maxGrowth.landmark);
      const front = profile(all, v(0, 0, 9), v(1, 0, 0), 6, 3.4);
      expect(front).not.toEqual(previous);
      previous = front;
    }
  });

  it.each(['open', 'draft', 'repair', 'approved', 'unknown'] as const)(
    'fouls the %s riverboat hull without widening its berth',
    (state) => {
      const pristine = bounds(meshes(riverboat(new T.Group(), state, 42)));
      let previous = profile(meshes(riverboat(new T.Group(), state, 42)), v(9, 0, 0), v(0, 0, 1), 3.6, 1.9);
      let earlier: number[][] = [];
      for (const level of levels) {
        const { all, growth } = weathered(() => riverboat(new T.Group(), state, 42), level, 'boat');
        const box = bounds(all);
        expect(box.min.x).toBeGreaterThanOrEqual(pristine.min.x - boatSlack);
        expect(box.max.x).toBeLessThanOrEqual(pristine.max.x + boatSlack);
        expect(box.min.z).toBeGreaterThanOrEqual(pristine.min.z);
        expect(box.max.z).toBeLessThanOrEqual(pristine.max.z);
        expect(box.max.y).toBeCloseTo(pristine.max.y, 5);
        expect(growth.length).toBeLessThanOrEqual(maxGrowth.boat);
        for (const part of growth) expect(attached(part, all.filter((m) => m !== part))).toBe(true);
        const placed = growth.map(placement);
        expect(placed.slice(0, earlier.length)).toEqual(earlier);
        expect(placed.length).toBeGreaterThan(earlier.length);
        earlier = placed;
        const side = profile(all, v(9, 0, 0), v(0, 0, 1), 3.6, 1.9);
        expect(side, `level ${level}`).not.toEqual(previous);
        previous = side;
      }
    },
  );

  it('adds no draw calls beyond the shared primitives once batched', () => {
    for (const style of styles) {
      const bare = buildHome(new T.Group(), style, 42, 3, false);
      const worn = weathered(() => buildHome(new T.Group(), style, 42, 3, false), 3, 'home').root;
      batch(bare);
      batch(worn);
      expect(worn.children.length - bare.children.length).toBeLessThanOrEqual(2);
    }
    const bare = riverboat(new T.Group(), 'open', 42);
    const worn = weathered(() => riverboat(new T.Group(), 'open', 42), 3, 'boat').root;
    batch(bare);
    batch(worn);
    expect(worn.children.length - bare.children.length).toBeLessThanOrEqual(2);
  });

  it('leaves unworn work bare and a rebuild after recovery identical to a fresh one', () => {
    for (const kind of ['home', 'boat'] as const) {
      const build = () =>
        kind === 'home'
          ? buildHome(new T.Group(), 'cottage', 42, 1, false)
          : riverboat(new T.Group(), 'open', 42);
      const first = meshes(build());
      const untouched = weathered(build, 0, kind);
      expect(untouched.growth).toEqual([]);
      expect(untouched.all.map(finish)).toEqual(first.map(finish));
      const color = (m: Part) => (m.material as T.MeshLambertMaterial).color.getHex();
      const colors = new Map(first.map((m) => [m.material, color(m)]));
      weathered(build, 3, kind);
      const recovered = meshes(build());
      expect(recovered.map(placement)).toEqual(first.map(placement));
      expect(recovered.map(finish)).toEqual(first.map(finish));
      for (const m of recovered) expect(color(m)).toBe(colors.get(m.material));
    }
  });
});
