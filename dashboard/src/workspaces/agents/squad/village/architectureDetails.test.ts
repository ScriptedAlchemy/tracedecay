import * as T from 'three';
import { expect, it, vi } from 'vitest';
import { buildHome, type HomeStyle } from './architecture.ts';
import { batch, dispose, v } from './models.ts';
import { springGlasshouse, springObservatory } from './springLandmarks.ts';
import { springHall } from './springHall.ts';
import { surface } from './surfaces.ts';

vi.mock('./paint.ts', async (original) => ({
  ...(await original<typeof import('./paint.ts')>()),
  leaves: () => new T.Texture(),
  shingles: () => new T.Texture(),
  paper: () => ({
    c: {
      beginPath() {}, moveTo() {}, lineTo() {}, closePath() {}, fill() {}, stroke() {},
      fillRect() {}, fillText() {}, measureText: (label: string) => ({ width: label.length * 20 }),
    },
    finish: () => new T.Texture(),
  }),
}));

const styles: HomeStyle[] = ['glasshouse', 'mill', 'observatory', 'library', 'forge', 'cottage'];

it('finishes the glasshouse porch in timber while retaining its transparent glass', () => {
  const parent = new T.Group();
  springGlasshouse(parent);
  const porch = parent.getObjectByName('porch')!;
  const timbers: T.Mesh[] = [], panes: T.Mesh[] = [];
  porch.traverse(part => {
    if (!(part instanceof T.Mesh)) return;
    if (['#5b3424', '#8a5a34'].includes(part.userData.tint)) timbers.push(part);
    if (part.material instanceof T.MeshPhysicalMaterial) panes.push(part);
  });
  expect(timbers.length).toBeGreaterThan(3);
  for (const part of timbers) expect(part.material).toBe(surface('timber'));
  expect(panes.length).toBeGreaterThan(0);
  for (const part of panes) expect((part.material as T.MeshPhysicalMaterial).transparent).toBe(true);
  dispose(parent);
});

it('keeps the guild hall’s varied front masonry on the stone surface', () => {
  const parent = new T.Group();
  springHall(parent, 'src', 42);
  const courses = parent.getObjectsByProperty('name', 'front-masonry');
  expect(courses).toHaveLength(2);
  const tints = new Set<string>();
  for (const course of courses) course.traverse(part => {
    if (!(part instanceof T.Mesh)) return;
    expect(part.material).toBe(surface('stone'));
    tints.add(part.userData.tint);
  });
  expect(tints.size).toBeGreaterThan(3);
  dispose(parent);
});

it.each([
  ['mill', 0, 0.4, 1.9, 1.175],
  ['library', 0, 0.6, 2, 1.075],
  ['forge', -0.56, 1.45, 1.6, 1.155],
] as const)('opens the %s facade behind the recessed door while keeping solid flanks',
  (style, doorX, wallX, wallY, facadeZ) => {
    const home = buildHome(new T.Group(), style, 42, 0, false);
    home.updateMatrixWorld(true);
    const facades = home.getObjectsByProperty('name', 'pierced-wall');
    const ray = new T.Raycaster(v(doorX, 0.9, 3), v(0, 0, -1));
    expect(facades.length).toBeGreaterThan(0);
    expect(ray.intersectObjects(facades)).toEqual([]);
    ray.ray.origin.y = 1.4;
    expect(ray.intersectObjects(facades)).toEqual([]);
    ray.ray.origin.set(wallX, wallY, 3);
    expect(ray.intersectObjects(facades)[0]!.point.z).toBeCloseTo(facadeZ);
  });

it('leaves an actual telescope aperture in the observatory dome', () => {
  const parent = new T.Group();
  springObservatory(parent);
  parent.updateMatrixWorld(true);
  const dome = parent.getObjectByName('observatory-dome')!;
  const ray = new T.Raycaster(v(0, 4.1, 4), v(0, 0, -1));
  expect(dome).toBeDefined();
  expect(ray.intersectObject(dome)).toEqual([]);
  ray.ray.origin.x = 0.6;
  expect(ray.intersectObject(dome)[0]!.point.z).toBeGreaterThan(0.7);
});

it.each(styles)('keeps the %s door recessed and its full approach clear after upgrades', (style) => {
  const x = style === 'forge' ? -0.56 : 0;
  const halfWidth = style === 'cottage' ? 0.37 : 0.52;
  for (const stage of [0, 1, 2, 3] as const) {
    const home = buildHome(new T.Group(), style, 42, stage, false);
    batch(home);
    home.updateMatrixWorld();
    const ray = new T.Raycaster(v(), v(0, 0, -1));
    function front(offset: number, y: number) {
      ray.ray.origin.set(x + offset, y, 4);
      return ray.intersectObject(home)[0]!.point.z;
    }
    const panel = front(0, 0.55);
    expect(front(halfWidth, 0.55)).toBeGreaterThan(panel + 0.06);
    const threshold = front(0, 0.18);
    expect(threshold).toBeGreaterThan(panel + 0.18);
    for (const offset of [-0.21, 0, 0.21]) {
      for (const y of [0.39, 0.72, 1.09, 1.35]) expect(front(offset, y)).toBeLessThan(threshold);
    }
  }
});

it.each(styles)('shows illuminated windows around the sides and back of the %s', (style) => {
  const home = buildHome(new T.Group(), style, 42, 0, false);
  home.updateMatrixWorld();
  for (const direction of [v(1), v(-1), v(0, 0, -1)]) {
    const ray = new T.Raycaster(v(), direction.clone().negate());
    const across = v(-direction.z, 0, direction.x);
    const seesGlass = [0.93, 1.17, 1.43].some((y) => {
      for (let i = -15; i <= 15; i++) {
        ray.ray.origin.copy(direction).multiplyScalar(4).addScaledVector(across, i * 0.1).setY(y);
        const hit = ray.intersectObject(home)[0];
        if (hit?.object instanceof T.Mesh && hit.object.material instanceof T.MeshBasicMaterial) return true;
      }
      return false;
    });
    expect(seesGlass, direction.toArray().join(',')).toBe(true);
  }
});
