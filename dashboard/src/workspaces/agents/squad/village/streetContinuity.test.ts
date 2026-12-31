import * as T from 'three';
import { expect, it, vi } from 'vitest';
import { districtPlaces, districtRoute, setback, streetStyle, surveySize } from './coastalDistrict.ts';
import { coastalStreets } from './coastalStreets.ts';
import { pavingRay } from './hillsideRay.testHelper.ts';
import { geometryBytes } from './loadBuilding.testHelper.ts';
import { dispose, v } from './models.ts';
import { avenueDistance } from './streetDistance.ts';
import { streetKit } from './streetKit.ts';
import { advance } from './walkRoad.ts';
import { WALK_EYE_HEIGHT } from './walking.ts';

it('supports both sides of the approach and every turn to a mounted doorway across streamed streets', async () => {
  const bytes = await geometryBytes('streets');
  vi.stubGlobal('fetch', async () => new Response(bytes));
  const scene = new T.Scene(), kit = streetKit(), paving = new T.MeshBasicMaterial();
  await kit.load();
  const street = coastalStreets(scene, 17, paving, undefined, kit);
  const paths = ['src.go', 'lib.test.ts', 'main.ts', 'logo.png', 'styles.css', 'Cargo.toml',
    'docs.md', 'index.tsx', 'build.rs', 'index.d.ts', 'tools.py', 'worker.js'];
  const entries = paths.map(path => ({ path, folder: false, files: 1, extension: '', changed: 0 }));
  try {
    expect(kit.current).toBeDefined();
    for (const page of [0, 5, 1_000_000]) {
      const offset = page * surveySize;
      const sites = districtPlaces([], { checkoutId: 'root', entries, total: offset + entries.length, largest: [] }, offset);
      const first = sites[0]!, last = sites.at(-1)!;
      street.update(sites, []);
      // Keep the destination's buildings in the overview while the walker's
      // surroundings stream in and out along the longer winding approach.
      const map = { center: v((first.x + last.x) / 2, first.y, first.lane), radius: 20 };
      street.focus(map.center, first.key, map);
      scene.updateMatrixWorld(true);
      const buildings = sites.map(site => {
        const house = scene.getObjectByName(site.key)!;
        const facade = house.getObjectByName(streetStyle(site));
        expect(facade, site.label).toBeDefined();
        return { house, facade: facade!, bounds: new T.Box3().setFromObject(house) };
      });
      const pavement: T.Mesh[] = [];
      function refreshPaving() {
        scene.updateMatrixWorld(true);
        pavement.length = 0;
        scene.traverseVisible(part => {
          if (part instanceof T.Mesh && part.material === paving) pavement.push(part);
        });
        return pavingRay(pavement);
      }
      let castAt = refreshPaving();
      const down = new T.Raycaster(v(), v(0, -1, 0), 0, WALK_EYE_HEIGHT + .2);
      function support(at: T.Vector3) {
        down.ray.origin.set(at.x, at.y + WALK_EYE_HEIGHT + .16, at.z);
        const surfaces: T.Object3D[] = pavement.slice();
        for (const { house, bounds } of buildings) {
          if (down.ray.intersectsBox(bounds)) surfaces.push(house);
        }
        const hit = castAt(at.x, at.z, () => down.intersectObjects(surfaces)[0]);
        return hit && hit.object instanceof T.Mesh && pavement.includes(hit.object) &&
          Math.abs(hit.point.y - at.y) < .002 ? hit : undefined;
      }

      for (const [i, site] of sites.entries()) {
        const route = districtRoute(site);
        // The avenue winds uphill. Its travelled length diverges from
        // world Z, especially on a remote streamed page.
        const junction = avenueDistance(site.lane);
        const turn = setback(site);
        const start = page > 5 ? junction - 64 : 6.1;
        const steps: number[] = [];
        if (site === last) {
          for (let d = start; d < junction - 1; d += 1.5) steps.push(d);
          for (let d = junction - 1; d < route.length * 16 - turn - 1; d += .23) steps.push(d);
        }
        for (let d = turn + 1; d > 0; d -= .13) steps.push(route.length * 16 - d);
        steps.push(route.length * 16);
        for (const d of steps) for (const side of [-1, 0, 1]) {
          // Use the production control limits, including the narrower gate.
          const pose = advance(route, { path: site.key, distance: d / 16, side, facing: 1 }, 0, 0, 0);
          const { at } = route.position(pose);
          if (street.focus(at, site.key, map)) castAt = refreshPaving();
          expect(support(at), [page, site.label, side, d].join(' / ')).toBeDefined();
        }
        for (const side of [-1, 0, 1]) {
          // The first step has to meet the apron. A chest-height ray could
          // look through an open porch all the way to the rear wall.
          const pose = advance(route, { path: site.key, distance: route.length, side, facing: 1 }, 0, 0, 0);
          const { at } = route.position(pose);
          const ahead = new T.Raycaster(at.clone().add(v(0, .02, 0)), v(0, 0, site.side));
          const hit = ahead.intersectObject(buildings[i]!.facade)[0];
          expect(hit?.distance, site.label).toBeGreaterThan(.16);
          expect(hit!.distance, site.label).toBeLessThan(1);
          const toe = hit!.point.clone().add(v(0, -.02, -site.side * .02));
          expect(support(toe), site.label).toBeDefined();
        }
      }

      // Simulate a missing street tile. The dirt underneath must not hide a
      // lost route, even when the mathematical road still reaches the door.
      const gate = v(last.x, last.y, last.z);
      const tile = support(gate)!.object as T.Mesh;
      tile.position.y -= .35;
      tile.updateMatrixWorld(true);
      expect(support(gate)).toBeUndefined();
      tile.position.y += .35;
      tile.updateMatrixWorld(true);
      expect(support(gate)).toBeDefined();
    }
  } finally {
    street.release();
    kit.close();
    dispose(scene);
    paving.dispose();
    vi.unstubAllGlobals();
  }
}, 15_000);
