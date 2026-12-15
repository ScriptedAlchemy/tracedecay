import * as T from 'three';
import { expect, it } from 'vitest';
import { districtPlaces, laneBend, setback, surveySize, type DistrictSite } from './coastalDistrict.ts';
import { batch, dispose, v } from './models.ts';
import { streetRoad } from './streetRoad.ts';
import { avenueX } from './streetDistance.ts';
import { laneSpacing } from './avenue.ts';

function plots(page: number) {
  const offset = page * surveySize;
  const entries = Array.from({ length: surveySize }, (_, i) => ({
    path: 'file' + i, extension: '', folder: false, files: 1, changed: 0,
  }));
  return districtPlaces([], { checkoutId: 'test', entries, largest: [], total: offset + surveySize }, offset);
}

function road(doors: readonly DistrictSite[], seed = 17) {
  const { lane } = doors[0]!;
  const parent = new T.Group();
  parent.position.z = lane - laneSpacing / 2;
  const paving = new T.MeshBasicMaterial();
  streetRoad(parent, seed, paving, parent.position.z, lane, Math.min(...doors.map(d => d.x)), avenueX(lane) - .8, doors);
  const surface = parent.getObjectByName('garden-lane') as T.Mesh;
  return { parent, paving, surface };
}

it.each([0, 3, 1_000_000])('keeps the batched paths clear from dropped curb to threshold on page %i', page => {
  const doors = plots(page);
  const { parent, paving } = road(doors);
  try {
    expect(parent.getObjectsByProperty('name', 'front-garden')).toHaveLength(doors.length);
    expect(parent.getObjectsByProperty('name', 'garden-fence')).toHaveLength(2 * doors.length);
    batch(parent);
    parent.updateMatrixWorld(true);
    const ray = new T.Raycaster(v(), v(0, -1, 0));
    function paved(x: number, z: number, y: number) {
      ray.ray.origin.set(x, y + 1, z);
      const hit = ray.intersectObject(parent)[0];
      return hit && (hit.object as T.Mesh).material === paving && Math.abs(hit.point.y - y) < .001;
    }
    const first = doors[0]!;
    for (let x = doors.at(-1)!.x; x < avenueX(first.lane) - .8; x += .12) {
      const z = first.lane + laneBend(x, first.lane);
      for (const offset of [-.51, .51]) expect(paved(x, z + offset, first.y)).toBe(true);
    }
    for (const door of doors) {
      const { x, lane, y, side, z } = door;
      const center = lane + laneBend(x, lane);
      // Cast through the actual fence and flower instances, not only the
      // path triangles. Include the extremes of a sidestep plus body width.
      for (const offset of [-.51, 0, .51]) {
        for (let d = 0; d < setback(door) + .6; d += .09) {
          expect(paved(x + offset, center + side * d, y), door.label + ' ' + offset + ' at ' + d).toBe(true);
        }
      }
      expect(paved(x - side * .84, z, y)).toBe(true);
      expect(paved(x + .93, z - side * .95, y)).toBeFalsy();
    }
    let draws = 0, triangles = 0;
    parent.traverseVisible(part => {
      if (!(part instanceof T.Mesh)) return;
      draws++;
      const count = part.geometry.index?.count ?? part.geometry.getAttribute('position').count;
      triangles += count / 3 * (part instanceof T.InstancedMesh ? part.count : 1);
    });
    expect(draws).toBeLessThan(12);
    expect(triangles).toBeLessThan(75_000);
  } finally {
    dispose(parent);
  }
});

it('has no inverted lips on tight bends and no path or garden at a vacant address', () => {
  for (const page of [0, 2, 7, 11]) {
    const doors = plots(page);
    const occupied = doors.filter(d => d.side < 0);
    const { parent, surface } = road(occupied, page + 11);
    try {
      parent.updateMatrixWorld(true);
      const points = surface.geometry.getAttribute('position');
      const index = surface.geometry.getIndex()!;
      const a = v(), b = v(), c = v();
      let minArea = Infinity;
      for (let i = 0; i < index.count; i += 3) {
        a.fromBufferAttribute(points, index.getX(i));
        b.fromBufferAttribute(points, index.getX(i + 1));
        c.fromBufferAttribute(points, index.getX(i + 2));
        minArea = Math.min(minArea, b.sub(a).cross(c.sub(a)).y);
      }
      expect(minArea).toBeGreaterThan(0);
      expect(parent.getObjectsByProperty('name', 'front-garden')).toHaveLength(occupied.length);
      for (const door of doors) {
        const ray = new T.Raycaster(v(door.x, door.y + 2, door.z), v(0, -1, 0));
        expect(!!ray.intersectObject(surface).length).toBe(door.side < 0);
      }
    } finally {
      dispose(parent);
    }
  }
});

it('reserves the occupied side of each doorstep for a resident’s tools, on either side of the road', () => {
  const doors = plots(1).map(door => ({ ...door, workbench: true }));
  const { parent } = road(doors);
  try {
    parent.updateMatrixWorld(true);
    const gardens = parent.getObjectsByProperty('name', 'front-garden');
    expect(gardens).toHaveLength(doors.length);
    for (const [i, garden] of gardens.entries()) {
      const { side, x, y, z } = doors[i]!;
      const bounds = new T.Box3().setFromObject(garden);
      expect(garden.getObjectsByProperty('name', 'garden-fence')).toHaveLength(1);
      // Keep the opposite border off the aisle and the porch planters.
      expect(side * ((side > 0 ? bounds.min.x : bounds.max.x) - x)).toBeGreaterThan(1);
      expect(side * (z - (side > 0 ? bounds.max.z : bounds.min.z))).toBeGreaterThan(.42);
      expect(bounds.min.y).toBeLessThan(y);
      expect(bounds.max.y - y).toBeLessThan(.85);
    }
  } finally {
    dispose(parent);
  }
});
