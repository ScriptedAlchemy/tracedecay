import { CylinderGeometry, Group, Mesh, Raycaster, Vector3 } from 'three';
import { expect, it } from 'vitest';
import { dispose } from './models.ts';
import { springHills } from './springLandscape.ts';
import { districtPlaces, districtRoute, surveySize } from './coastalDistrict.ts';
import { coastalCamera } from './coastalRoutes.ts';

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

it('keeps the rendered hills below the player and the following camera through every ridge', () => {
  const root = new Group();
  springHills(root, 42);
  root.updateMatrixWorld();
  const slopes = root.getObjectsByProperty('name', 'hillside');
  const down = new Raycaster(new Vector3(), new Vector3(0, -1, 0));
  const entries = Array.from({ length: surveySize }, (_, i) =>
    ({ path: 'file' + i, folder: false, extension: '', files: 1, changed: 0 }));
  const projects = entries.map(({ path }) => ({ id: path, label: path, group: 'team' }));
  const addresses = districtPlaces(projects, { entries, checkoutId: 'fixture', largest: [], total: 100 });
  try {
    for (const offset of [surveySize, surveySize * 2, surveySize * 3]) {
      addresses.push(...districtPlaces([], { entries, checkoutId: 'fixture', largest: [], total: 100 }, offset));
    }
    for (const site of addresses.filter((_, i) => i % surveySize === surveySize - 1)) {
      const route = districtRoute(site);
      for (let i = 0; i <= 44; i++) {
        const { at, yaw } = route.position({ path: site.key, side: 0, distance: route.length * i / 44, facing: 1 });
        const camera = coastalCamera(at, yaw, 1.6);
        for (const { x, z } of [at, camera]) {
          down.ray.origin.set(x, 64, z);
          const ground = down.intersectObjects(slopes, false)[0];
          if (ground) expect(ground.point.y, 'ridge at ' + x + ', ' + z).toBeLessThan(at.y);
        }
      }
    }
  } finally {
    dispose(root);
  }
});
