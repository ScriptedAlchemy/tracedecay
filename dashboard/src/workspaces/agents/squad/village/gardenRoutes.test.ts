import * as T from 'three';
import { expect, it, vi } from 'vitest';
import {
  districtPlaces, districtRoute, regionStreet, streetFork, streetStyle, surveySize, type DistrictSite,
} from './coastalDistrict.ts';
import { coastalStreets } from './coastalStreets.ts';
import { hillsideRay } from './hillsideRay.testHelper.ts';
import { geometryBytes } from './loadBuilding.testHelper.ts';
import { dispose, v } from './models.ts';
import { streetKit } from './streetKit.ts';
import { walkCourse } from './threadTravel.ts';
import { advance } from './walkRoad.ts';
import { WALK_EYE_HEIGHT } from './walking.ts';

const project = { id: 'lib', label: 'Library', group: 'Local' };
function file(path: string) {
  return { path, extension: '.ts', folder: false, changed: 1, files: 1 };
}
const root = { checkoutId: 'app', total: 1, entries: [file('index.ts')], largest: [] };
const neighbors = [...root.entries, file('main.ts'), file('src.ts'), file('menu.ts')];
const remote = [file('index.ts'), file('view.ts'), file('helpers.ts'), file('events.ts')];
// Keep the coast short enough to mount whole: two estates and a gate on the lane between them.
const table = { gates: new Map([[project.id, 8 * surveySize]]),
  land: new Map(['app', project.id].map((id, band) => [id, [{ band, bands: 1, width: 1 }]])) };
const sites = [
  ...districtPlaces([project], { ...root, entries: neighbors, total: neighbors.length }, 0, [], table, 'app'),
  ...regionStreet(project, 'library', remote.slice(0, 2), table, surveySize - 2),
  ...regionStreet(project, 'library', remote.slice(2), table, surveySize),
];

it('walks between gates without a shortcut or a jump when the route changes at a garden junction', () => {
  const roads = sites.map(districtRoute);
  for (const [index, road] of roads.entries()) {
    const next = roads[(index + 1) % roads.length]!;
    const distance = streetFork(road.site, next.site);
    const here = { path: road.path, distance: road.length, side: 0, facing: 1 as const };
    const fork = road.position({ ...here, distance }).at;
    expect(fork.distanceTo(next.position({ ...here, path: next.path, distance }).at)).toBeLessThan(.001);
    const trip = walkCourse(here, roads, { to: next.path })!;
    let prior = road.position(here).at;
    let travelled = 0, longest = 0;
    for (let ms = 0; ms <= 11_000; ms += 5) {
      const { pose, done, express, lift } = trip(ms);
      const { at } = (pose.path === road.path ? road : next).position(pose);
      const stride = prior.distanceTo(at);
      travelled += stride;
      // Crossing into another project's band is an express journey; only its
      // lifted middle is compressed. On foot every stride stays short.
      if (!express || lift === 0) longest = Math.max(longest, stride);
      prior = at;
      if (done) break;
    }
    const gate = v(next.site.x, next.site.y, next.site.z);
    expect(prior.distanceTo(gate)).toBeLessThan(.001);
    // Compare actual movement in 3D with the controller's distance budget.
    // Chords across the two sharp turns lose a small fraction of a step.
    expect(longest).toBeLessThan(.25);
    expect(Math.abs(travelled - (road.length + next.length - 2 * distance) * 16)).toBeLessThan(.2);
  }
});

it('supports every gate on a one-file lane and on the same street after streaming another project', async () => {
  const bytes = await geometryBytes('streets'), gate = await geometryBytes('gate');
  vi.stubGlobal('fetch', async (url: URL) => new Response(url.pathname.includes('gate.glb') ? gate : bytes));
  const scene = new T.Scene(), paving = new T.MeshBasicMaterial(), kit = streetKit();
  await kit.load();
  await kit.gate();
  const street = coastalStreets(scene, 117, paving, undefined, kit);
  try {
    expect(kit.current).toBeDefined();
    const first = districtPlaces([], root, 0, [], table, 'app')[0]!;
    const center = v(first.x, first.y, first.z);
    async function render(plots: DistrictSite[]) {
      street.update(plots, []);
      // The map must mount the very same meshes that support the walker.
      // Gates and visiting doors stand in their own bands further up the spine.
      const radius = Math.max(110, ...plots.map(plot => Math.hypot(plot.x - center.x, plot.z - center.z) + 10));
      street.focus(center, first.key, { center, radius });
      await kit.gate();
      scene.updateMatrixWorld(true);
      return plots.map(plot => {
        const parcel = scene.getObjectByName(plot.key)!;
        const bounds = new T.Box3();
        if (plot.project) {
          // A gate's walls are sunk into the ground. Trees may mingle behind neighbouring towers.
          for (const part of parcel.getObjectByName('town-gate')!.children) if (part.name !== 'town-planting') bounds.expandByObject(part);
          expect(bounds.min.y, plot.label).toBeLessThan(plot.y - .1);
          bounds.min.y = plot.y;
        } else {
          bounds.setFromObject(parcel.getObjectByName(streetStyle(plot))!);
          expect(bounds.min.y, plot.label).toBeCloseTo(plot.y, 3);
        }
        return { plot, parcel, bounds };
      });
    }
    // Include vegetation, lamps, walls and instanced kerbs. Looking only for
    // paving misses obstacles growing through the walking surface.
    function geometry() {
      const meshes: { mesh: T.Mesh; bounds: T.Box3 }[] = [];
      scene.traverseVisible(mesh => {
        if (mesh instanceof T.Mesh) meshes.push({ mesh, bounds: new T.Box3().setFromObject(mesh) });
      });
      const hills = meshes.filter(({ mesh }) => mesh.name === 'street-hillside').map(({ mesh }) => mesh);
      return { meshes, castAtZ: hillsideRay(hills) };
    }
    function checkPath(plot: DistrictSite, { meshes, castAtZ }: ReturnType<typeof geometry>, covered: DistrictSite[] = []) {
      const road = districtRoute(plot);
      const ray = new T.Raycaster(v(), v(0, -1, 0), 0, WALK_EYE_HEIGHT + .01);
      // Retrace only the final metre before a previously tested junction.
      // The shared centreline is identical until the walker starts turning.
      const distance = Math.max(6.1 / 16, ...covered.map(other => streetFork(plot, other) - 1 / 16));
      for (const side of [-1, 0, 1]) {
        let pose = advance(road, { path: plot.key, distance, side, facing: 1 }, 0, 0, 0);
        for (;;) {
          const { at } = road.position(pose);
          ray.ray.origin.set(at.x, at.y + WALK_EYE_HEIGHT, at.z);
          const candidates = meshes.filter(({ bounds }) => bounds.max.y >= at.y - .01 &&
            bounds.min.y <= ray.ray.origin.y && bounds.min.x <= at.x && at.x <= bounds.max.x &&
            bounds.min.z <= at.z && at.z <= bounds.max.z);
          const hit = castAtZ(at.z, () => ray.intersectObjects(candidates.map(({ mesh }) => mesh), false)[0]);
          if (!hit || (hit.object as T.Mesh).material !== paving || Math.abs(at.y - hit.point.y) > .002) {
            throw new Error([plot.label, side, at.toArray(), hit?.object.name, hit?.point.toArray()].join(' / '));
          }
          if (pose.distance === road.length) break;
          const next = advance(road, pose, 1, side, .08);
          if (next.distance <= pose.distance) throw new Error('Walker stalled before ' + plot.key);
          pose = next;
        }
      }
    }
    const [solo] = await render([first]);
    checkPath(first, geometry());
    const houses = await render(sites);
    const meshes = geometry();
    expect(houses[0]!.parcel).toBe(solo!.parcel);
    const terrain = scene.children.filter(child => !houses.some(house => house.parcel === child));
    const downward = new T.Raycaster(v(), v(0, -1, 0), 0, .06);
    for (const [index, house] of houses.entries()) {
      // Check the terrace under the centre and all four corners of the
      // exported footprint. A floating porch can still be visible from a gate.
      const { min, max } = house.bounds;
      for (const [u, v] of [[0, 0], [0, 1], [1, 0], [1, 1], [.5, .5]] as const) {
        const x = T.MathUtils.lerp(min.x, max.x, u), z = T.MathUtils.lerp(min.z, max.z, v);
        downward.ray.origin.set(x, min.y + .01, z);
        expect(downward.intersectObjects(terrain)[0], [house.plot.label, x, z].join(' / ')).toBeDefined();
      }
      for (const neighbor of houses.slice(index + 1)) {
        // Compare the ground projections even when the terraces differ in height.
        const a = house.bounds, b = neighbor.bounds;
        expect(a.max.x < b.min.x || b.max.x < a.min.x || a.max.z < b.min.z || b.max.z < a.min.z,
          house.plot.key + ' and ' + neighbor.plot.key).toBe(true);
      }
      checkPath(house.plot, meshes, sites.slice(0, index));
    }
  } finally {
    street.release();
    kit.close();
    dispose(scene);
    paving.dispose();
    vi.unstubAllGlobals();
  }
}, 15_000);
