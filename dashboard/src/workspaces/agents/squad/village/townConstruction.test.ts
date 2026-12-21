import * as T from 'three';
import { expect, it } from 'vitest';
import { landmark } from './landscape.ts';
import { dispose, v } from './models.ts';

it('gives the distant library the same recessed arched doorway as the other landmark families', () => {
  const library = new T.Group();
  landmark(library, 'library', 42);
  library.updateWorldMatrix(true, true);
  const ray = new T.Raycaster(v(0.43, 0.5, 3), v(0, 0, -1));
  const frame = ray.intersectObject(library)[0]!.point.z;
  ray.ray.origin.x = 0.1;
  expect(frame - ray.intersectObject(library)[0]!.point.z).toBeGreaterThan(0.04);
  dispose(library);
});
