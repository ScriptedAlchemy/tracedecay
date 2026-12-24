import * as T from 'three';
import { afterEach, expect, it } from 'vitest';
import { avenueOffset, bandSpan, laneSpacing, quay } from './avenue.ts';
import { avenueX } from './streetDistance.ts';
import { streetHeight } from './coastalDistrict.ts';
import { coastalStreets } from './coastalStreets.ts';
import { creekHalfWidth, creeksBetween } from './streetCreeks.ts';
import { hillBlock } from './hillBlock.testHelper.ts';
import { dispose, v } from './models.ts';
import { river } from './springRoutes.ts';

const closing: (() => void)[] = [];
afterEach(() => { for (const close of closing.splice(0)) close(); });

const span = 2 * laneSpacing;
function coast(reversed = false) {
  const scene = new T.Scene(), paving = new T.MeshBasicMaterial();
  const streets = coastalStreets(scene, 17, paving);
  const { sites, land } = hillBlock(entries => reversed ? entries.reverse() : entries);
  streets.update(sites, [], land);
  closing.push(() => { streets.release(); dispose(scene); paving.dispose(); });
  const ray = new T.Raycaster(v(), v(0, -1, 0));
  let parts: { mesh: T.Object3D; bounds: T.Box3 }[] = [];
  return {
    visit(z: number) {
      streets.focus(v(avenueX(z), streetHeight(z), z), '');
      scene.updateMatrixWorld(true);
      parts = ['street-hillside', 'street-sea'].flatMap(name => scene.getObjectsByProperty('name', name))
        .map(mesh => ({ mesh, bounds: new T.Box3().setFromObject(mesh).expandByScalar(.01) }));
    },
    top(x: number, z: number) {
      ray.ray.origin.set(x, 48, z);
      return ray.intersectObjects(parts.filter(({ bounds: { min, max } }) =>
        min.x <= x && x <= max.x && min.z <= z && z <= max.z).map(({ mesh }) => mesh), false)[0];
    },
    /** Every vertex of the coast avenue's ground, by the tile it stands in. */
    land: () => new Map((scene.getObjectsByProperty('name', 'street-hillside') as T.Mesh[])
      .filter(mesh => mesh.getWorldPosition(v()).x === 0)
      .map(mesh => [mesh.getWorldPosition(v()).z, Array.from(mesh.geometry.getAttribute('position').array)])),
  };
}

/** Walk from open water to dry land and return where the first beach begins. */
function shoreAt(top: ReturnType<typeof coast>['top'], z: number) {
  let shore: number | undefined;
  for (let x = avenueOffset(z) - 116.003; x < avenueOffset(z) - 84; x += .4) {
    const hit = top(x, z), label = [x.toFixed(2), z].join(', ');
    expect(hit, 'hole in the coast at ' + label).toBeDefined();
    // Ground that shows below sea level is seabed without its water.
    expect(hit!.point.y, 'dry seabed at ' + label).toBeGreaterThan(river.water - 1e-3);
    if (hit!.object.name !== 'street-sea') shore ??= x;
  }
  expect(shore, 'no beach at ' + z).toBeDefined();
  return shore!;
}

it.each([1, 5, 9])('keeps one unbroken beach across the seams around section %i', section => {
  const { visit, top } = coast();
  visit(quay + (section + .5) * span);
  for (const seam of [quay + section * span, quay + (section + 1) * span]) {
    const shores = [-10.003, -5.003, -.6, -.003, .003, .6, 5.003, 10.003].flatMap(dz => {
      const z = seam + dz;
      // A creek has a mouth of its own, tested with its water in streetTerrain.test.ts.
      return creeksBetween(z - creekHalfWidth, z + creekHalfWidth).length ? [] : [{ z, x: shoreAt(top, z) }];
    });
    expect(shores.length).toBeGreaterThan(3);
    for (const [i, { z, x }] of shores.entries()) {
      const last = shores[i - 1];
      // The beach is sampled every .4. On the seam itself both tiles share their vertices.
      if (last && z - last.z < 1) expect(Math.abs(x - last.x), 'step in the beach at ' + z).toBeLessThan(z - last.z < .1 ? .5 : 3);
    }
  }
});

it('raises the same coast after a trip away, after a fresh mount and from a survey in another order', () => {
  const at = quay + (bandSpan / 2 + 1) * span, first = coast();
  first.visit(at);
  const land = first.land();
  expect(land.size).toBeGreaterThan(3);
  first.visit(at + 12 * span);
  for (const start of first.land().keys()) expect(land.has(start)).toBe(false);
  first.visit(at);
  expect(first.land()).toEqual(land);
  const other = coast(true);
  other.visit(at);
  expect(other.land()).toEqual(land);
});
