import * as T from 'three';
import { expect, it, onTestFinished, vi } from 'vitest';
import { districtPlaces, laneSpacing, streetStyle, surveySize } from './coastalDistrict.ts';
import { coastalStreets } from './coastalStreets.ts';
import { geometryBytes } from './loadBuilding.testHelper.ts';
import { dispose, v } from './models.ts';
import { streetKit } from './streetKit.ts';

// Bound the entire mounted parcel, including baked overhangs, signs, flags,
// lamps and the instanced planters. The entries fly the widest change flag. A clear box pair guarantees clear meshes.
function collisions(houses: T.Object3D[]) {
  const bounds = houses.map(house => {
    house.updateWorldMatrix(true, true);
    return new T.Box3().setFromObject(house);
  });
  const pairs: string[][] = [];
  for (const [i, box] of bounds.entries()) {
    for (let j = i + 1; j < bounds.length; j++) {
      if (box.intersectsBox(bounds[j]!)) pairs.push([houses[i]!.name, houses[j]!.name]);
    }
  }
  return pairs;
}

it('keeps furnished neighbors, opposite doors and back-to-back terraces clear and detects a displaced house', async () => {
  const bytes = await geometryBytes('streets');
  vi.stubGlobal('fetch', async () => new Response(bytes));
  const kit = streetKit();
  await kit.load();
  const scene = new T.Scene();
  const street = coastalStreets(scene, 17, new T.MeshBasicMaterial(), undefined, kit);
  onTestFinished(() => {
    street.release();
    kit.close();
    dispose(scene);
    vi.unstubAllGlobals();
  });
  const entries = ['worker.ts', 'lib.rs', 'main.tsx', 'settings.toml', 'README.md', 'main.test.ts']
    .flatMap(name => ['east/' + name, 'west/' + name])
    .map(path => ({ path, extension: '', folder: false, changed: 15, files: 1 }));
  // An agent's home is a cottage, and no file stands in one. Together the doors show all six models.
  const homes = entries.map(({ path }, slot) => ({
    id: 'resident-' + slot, style: 'cottage' as const, label: path, slot,
  }));
  const sites = districtPlaces([], { checkoutId: 'current', entries, total: entries.length, largest: [] }, 0, homes)
    .map(site => ({ ...site, linkedPlots: site.entry ? 4 : 0 }));
  expect(sites).toHaveLength(2 * surveySize);
  expect(new Set(sites.map(streetStyle)).size).toBe(6);
  // Resident homes line the coastal shore, back to back with the first terrace.
  expect(sites[0]!.lane - sites[surveySize]!.lane).toBe(laneSpacing);
  street.update(sites, []);
  // Frame the actual surveyed extent. A fixed foot-level culling radius
  // no longer contains both terraces and would leave far houses unmounted.
  const bounds = new T.Sphere().setFromPoints(sites.map(site => v(site.x, site.y, site.z)));
  street.focus(bounds.center, '', bounds);
  scene.updateMatrixWorld(true);
  const houses = sites.map(site => {
    const house = scene.getObjectByName(site.key)!;
    expect(house.getObjectByName(streetStyle(site) + '_studies')).toBeDefined();
    expect(house.getObjectByName('directory-sign-' + site.key)).toBeDefined();
    if (site.entry) {
      expect(house.getObjectByName('changed-file-flag')).toBeDefined();
      expect(house.getObjectsByProperty('name', 'linked-doorstep')).toHaveLength(4);
    }
    // Probe the outer fronts of both planter boxes after batching and rotation.
    for (const side of [-1, 1]) {
      const origin = house.localToWorld(v(side * 1.78, .1, 2.5));
      const ray = new T.Raycaster(origin, v(0, 0, site.side));
      const hit = ray.intersectObject(house)[0]!;
      expect(hit.object).toBeInstanceOf(T.InstancedMesh);
      expect(hit.distance).toBeCloseTo(.56, 2);
    }
    return house;
  });
  expect(collisions(houses)).toEqual([]);

  // Negative control: move the rendered neighbor while keeping its surveyed
  // coordinates intact. Checking the street plan alone would miss this.
  const first = houses[0]!, neighbor = houses[2]!;
  neighbor.position.copy(first.position);
  expect(collisions(houses)).toEqual([[first.name, neighbor.name]]);
});
