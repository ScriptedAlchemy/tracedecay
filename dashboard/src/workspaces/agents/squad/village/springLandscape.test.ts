import { CylinderGeometry, Group, Mesh, Raycaster, Vector3 } from 'three';
import { expect, it } from 'vitest';
import { dispose } from './models.ts';
import { springHills } from './springLandscape.ts';

it('roots woodland trunks on the visible triangles of the northwest ridge', () => {
  const scene = new Group();
  springHills(scene, 42);
  scene.updateMatrixWorld();
  const slopes = scene.getObjectsByProperty('name', 'hillside');
  const down = new Raycaster(new Vector3(), new Vector3(0, -1, 0));
  let checked = 0;
  try {
    scene.traverse(tree => {
      if (!(tree instanceof Mesh) || !(tree.geometry instanceof CylinderGeometry) ||
        tree.geometry.parameters.radialSegments !== 6) return;
      const { x, y, z } = tree.position;
      if (x > -20 || z > -20) return;
      down.ray.origin.set(x, 64, z);
      const ground = down.intersectObjects(slopes, false)[0];
      expect(ground, 'missing hillside').toBeDefined();
      expect(y - tree.scale.y / 2, 'trunk at ' + x + ', ' + z).toBeLessThanOrEqual(ground!.point.y);
      checked++;
    });
    expect(checked).toBeGreaterThan(20);
  } finally {
    dispose(scene);
  }
});
