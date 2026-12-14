import * as T from 'three';
import { expect, it, vi } from 'vitest';
import { buildHome, type HomeStyle } from './architecture.ts';
import { batch, v } from './models.ts';

vi.mock('./paint.ts', async (original) => ({
  ...(await original<typeof import('./paint.ts')>()),
  leaves: () => new T.Texture(),
  shingles: () => new T.Texture(),
}));

const styles: HomeStyle[] = ['glasshouse', 'mill', 'observatory', 'library', 'forge', 'cottage'];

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
