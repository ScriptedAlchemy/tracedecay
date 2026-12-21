import * as T from 'three';
import { expect, it, vi } from 'vitest';
import { folderCharacter } from './buildingCharacter.ts';
import { districtPlaces, streetStyle } from './coastalDistrict.ts';
import { coastalStreets } from './coastalStreets.ts';
import { folderLandmark } from './estateLayout.ts';
import { geometryBytes, loadBuilding } from './loadBuilding.testHelper.ts';
import { batch, dispose, v } from './models.ts';
import { streetKit } from './streetKit.ts';

const folder = (path: string, files: number) => ({ path, folder: true, files, changed: 0, extension: '.ts' });

it('grows every furnished folder style through six distinct silhouettes inside the same lot', { timeout: 30_000 }, async () => {
  const streets = await loadBuilding('streets');
  for (const role of ['source', 'docs', 'config', 'tests', 'generated', 'assets']) {
    let previous = 0;
    for (const files of [1, 5, 25, 100, 400, 4161, 1_000_000]) {
      const entry = folder(role, files);
      const plot = new T.Group();
      folderCharacter(plot, entry);
      batch(plot);
      const crown = new T.Box3().setFromObject(plot);
      if (files > 1) {
        expect(crown.min.y).toBeGreaterThan(2.18);
        expect(Math.max(-crown.min.x, crown.max.x)).toBeLessThan(2.02);
        expect(Math.max(-crown.min.z, crown.max.z)).toBeLessThan(1.86);
        const draws = plot.children.filter(child => child instanceof T.InstancedMesh);
        expect(draws.length).toBeLessThanOrEqual(5);
        expect(draws.reduce((total, mesh) => total + mesh.count, 0)).toBeLessThan(420);
      }
      const shell = streets.getObjectByName(folderLandmark(entry).style)!.clone();
      plot.add(shell);
      const height = new T.Box3().setFromObject(plot).max.y;
      if (files === 1_000_000) expect(height).toBe(previous);
      else expect(height, role + ' ' + files).toBeGreaterThan(previous + .15);
      expect(height).toBeLessThan(8.4);
      previous = height;
      shell.removeFromParent();
      dispose(plot);
    }
  }
  dispose(streets);
});

it('keeps doors and signs accessible on both banks while changing size on the live street and overlook', { timeout: 30_000 }, async () => {
  const bytes = await geometryBytes('streets');
  vi.stubGlobal('fetch', async () => new Response(bytes));
  const kit = streetKit();
  const scene = new T.Scene();
  const entries = [1, 5, 25, 100, 400, 4161].map((files, i) => folder('src/' + i, files));
  const sites = districtPlaces([], { checkoutId: 'test', entries, total: entries.length, largest: [] });
  const overview = new T.Sphere().setFromPoints(sites.map(site => v(site.x, site.y, site.z)));
  try {
    await kit.load();
    const street = coastalStreets(scene, 1, new T.MeshBasicMaterial(), undefined, kit);
    try {
      street.update(sites, []);
      street.focus(overview.center, '', overview);
      scene.updateMatrixWorld(true);
      expect(new Set(sites.map(s => s.side)).size).toBe(2);
      let previous = 0;
      for (const site of sites) {
        const house = street.building(site.key)!;
        const height = new T.Box3().setFromObject(house).max.y - site.y;
        expect(height).toBeGreaterThan(previous + .15);
        previous = height;
        for (const [x, y] of [[0, .55], [-.82, 1.72], [.82, 2.04]] as const) {
          const start = house.localToWorld(v(x, y, 4));
          const hit = new T.Raycaster(start, v(0, 0, site.side)).intersectObject(house)[0]!;
          if (y < 1) expect(hit.object.parent?.name).toBe(streetStyle(site) + '_studies');
          else expect(house.worldToLocal(hit.point).z).toBeCloseTo(1.878, 2);
        }
      }
      const first = sites[0]!;
      const house = street.building(first.key)!;
      const portal = street.civic(first.key)!;
      const address = house.matrixWorld.clone();
      const grown = { ...first, entry: folder(entries[0]!.path, 4161) };
      street.update([grown, ...sites.slice(1)], []);
      const gate = v(first.x, first.y, first.z);
      street.focus(gate, first.key);
      scene.updateMatrixWorld(true);
      expect(street.civic(first.key)).toBe(portal);
      expect(street.building(first.key)).toBe(house);
      expect(house.matrixWorld).toEqual(address);
      expect(new T.Box3().setFromObject(house).max.y - first.y).toBeCloseTo(previous);

      const windows = house.getObjectByName('folder-windows')!;
      const sign = house.getObjectByName('directory-sign-' + first.key)!;
      const rendered = () => {
        let instances = 0;
        house.traverseVisible(part => { if (part instanceof T.InstancedMesh) instances += part.count; });
        return instances;
      };
      const near = rendered();
      const before = new T.Box3().setFromObject(house);
      expect(windows.visible).toBe(true);
      street.focus(gate, first.key, overview, overview.center.clone().add(v(0, 40, 0)));
      expect(windows.visible).toBe(false);
      expect(rendered()).toBeLessThan(near);
      expect(house.getObjectByName(sign.name)).toBe(sign);
      expect(new T.Box3().setFromObject(house)).toEqual(before);
      street.focus(gate, first.key);
      expect(windows.visible).toBe(true);
      expect(rendered()).toBe(near);

      street.update([{ ...grown, entry: { ...grown.entry, changed: 12 } }, ...sites.slice(1)], []);
      street.focus(gate, first.key);
      scene.updateMatrixWorld(true);
      expect(street.civic(first.key)).toBe(portal);
      expect(street.building(first.key)).toBe(house);
      expect(streetStyle(grown)).toBe(streetStyle(first));
      expect(house.matrixWorld).toEqual(address);
      expect(new T.Box3().setFromObject(house).max.y).toBeCloseTo(before.max.y);
    } finally {
      street.release();
    }
  } finally {
    kit.close();
    dispose(scene);
    vi.unstubAllGlobals();
  }
});
