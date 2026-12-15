import * as T from 'three';
import { expect, it, vi } from 'vitest';
import { avenue, departingLane, districtPlaces, districtRoute, laneBend, laneSpacing, streetHeight, surveySize } from './coastalDistrict.ts';
import { coastalStreets } from './coastalStreets.ts';
import { dispose, v } from './models.ts';
import { river } from './springRoutes.ts';
import { advance } from './walkRoad.ts';

function distantSite(page: number) {
  const offset = page * surveySize + surveySize - 1;
  const entries = [{ path: 'inland.ts', folder: false, files: 1, extension: '.ts', changed: 0 }];
  return districtPlaces([], { checkoutId: 'local', entries, total: offset + 1, largest: [] }, offset)[0]!;
}

function walk(page: number) {
  const scene = new T.Scene();
  const paving = new T.MeshBasicMaterial();
  const streets = coastalStreets(scene, 17, paving);
  const site = distantSite(page);
  // A departing street keeps its full footprint without loading another facade.
  streets.update([departingLane(site)], []);
  const ray = new T.Raycaster(v(), v(0, -1, 0));
  return {
    scene, site, streets, paving,
    focus(z: number) {
      streets.focus(v(avenue, streetHeight(z), z), '');
      scene.updateMatrixWorld(true);
    },
    down(x: number, z: number, objects = scene.children) {
      ray.ray.origin.set(x, 48, z);
      return ray.intersectObjects(objects)[0];
    },
    close() {
      streets.release();
      dispose(scene);
      paving.dispose();
    },
  };
}

it('supports both sides of the avenue through every streamed join, the crest and the turn to a file', () => {
  const { site, focus, down, paving, close } = walk(12);
  try {
    const route = districtRoute(site);
    const samples = [6.25, 105.99, 106.01];
    for (let d = 8; d < site.lane - 1; d += 2) samples.push(d);
    for (let d = site.lane - 1; d < route.length * 16; d += 0.5) samples.push(d);
    for (const distance of [...samples, route.length * 16]) {
      for (const side of [-0.012, 0.012]) {
        const { at } = route.position({ path: site.key, side, distance: distance / 16, facing: 1 });
        focus(at.z);
        const hit = down(at.x, at.z);
        expect(hit?.point.y, at.toArray().join(', ')).toBeCloseTo(at.y, 4);
        expect((hit?.object as T.Mesh).material).toBe(paving);
      }
    }
  } finally {
    close();
  }
});

it('keeps the whole walk on cobbles and the gaps between all twelve thresholds unpaved', () => {
  const { scene, streets, focus, site, down, paving, close } = walk(1_000_000);
  try {
    const offset = 1_000_000 * surveySize;
    const entries = Array.from({ length: surveySize }, (_, i) => ({
      path: 'file' + i + '.ts', folder: false, files: 1, extension: '.ts', changed: 0,
    }));
    const doors = districtPlaces([], { checkoutId: 'local', entries, total: offset + surveySize, largest: [] }, offset);
    streets.update(doors, []);
    focus(site.lane);
    const cobbles: T.Object3D[] = [];
    scene.traverse(part => {
      if (part instanceof T.Mesh && part.material === paving) cobbles.push(part);
    });
    const paved = (x: number, z: number) => !!down(x, z, cobbles);
    for (const door of doors) {
      const route = districtRoute(door);
      for (const side of [-1, 1]) {
        for (let distance = route.length; distance >= (door.lane - 1) / 16; distance -= .015) {
          const pose = advance(route, { path: door.key, side, distance, facing: 1 }, 0, 0, 0);
          const { at } = route.position(pose);
          expect(down(at.x, at.z, cobbles)?.point.y, door.label + ' ' + at.toArray()).toBeCloseTo(at.y, 4);
        }
      }
      const x = door.x + 2;
      expect(paved(x, door.lane + laneBend(x) + door.side * 2.3)).toBe(false);
      expect((down(door.x, door.z + door.side * .5)?.object as T.Mesh).material).toBe(paving);
      // Leave the gate resident off the edging stones.
      expect((down(door.x - door.side * .84, door.z)?.object as T.Mesh).material).toBe(paving);
    }
    expect(paved(site.x - 2, site.lane + laneBend(site.x))).toBe(false);
  } finally {
    close();
  }
});

it('adds and withdraws a doorstep across the lane without paving a vacant plot or reshuffling the terrain', () => {
  const { streets, focus, site, down, paving, close } = walk(2);
  try {
    const opposite = { ...departingLane(site), key: 'opposite', side: -site.side,
      z: 2 * (site.lane + laneBend(site.x)) - site.z };
    const road = () => down(site.x, site.z)!.object as T.Mesh;
    const across = () => (down(opposite.x, opposite.z)!.object as T.Mesh).material;
    focus(site.lane);
    const original = road().geometry.getAttribute('position').array.slice();
    expect(across()).not.toBe(paving);
    streets.update([departingLane(site), opposite], []);
    focus(site.lane);
    expect(across()).toBe(paving);
    const both = road();
    streets.update([opposite, departingLane(site)], []);
    focus(site.lane);
    expect(road()).toBe(both);
    streets.update([departingLane(site)], []);
    focus(site.lane);
    expect(across()).not.toBe(paving);
    expect(road().geometry.getAttribute('position').array).toEqual(original);
  } finally {
    close();
  }
});

it('keeps the harbor open and streams continuous planted ground even on a sparse millionth page', () => {
  const { scene, site, streets, focus, down, close } = walk(1_000_000);
  try {
    focus(0);
    for (const z of [-6, 0, 6, 12, 19]) {
      expect(down((river.left + river.right) / 2, z)).toBeUndefined();
    }
    const hills = () => scene.getObjectsByProperty('name', 'street-hillside') as T.Mesh[];
    const shore = hills()[0]!;
    const released = vi.fn();
    shore.geometry.addEventListener('dispose', released);
    focus(60);
    expect(hills()).toContain(shore);
    expect(released).not.toHaveBeenCalled();
    focus(site.lane / 2);
    expect(released).toHaveBeenCalledOnce();
    expect(down(avenue, site.lane / 2)?.point.y).toBeCloseTo(streetHeight(site.lane / 2));
    expect(down(avenue, site.lane)).toBeUndefined();
    focus(site.lane);
    const slopes = hills();
    const extent = new T.Box3().setFromObject(scene);
    expect(extent.max.z - extent.min.z).toBeLessThan(260);
    const ridge = [-56, -48, -42, 20, 28, 36].map(x => down(x, site.lane, slopes)!.point.y);
    expect(Math.max(...ridge)).toBeGreaterThan(site.y + 2);
    for (const dz of [-72, -30, -8, 0, 8, 30, 72]) {
      for (const x of [site.x - 8, site.x, -12, avenue, 4, 22]) {
        const soil = down(x, site.lane + dz, slopes);
        expect(soil, [x, dz].join(', ')).toBeDefined();
        if (x >= site.x && x <= avenue) {
          expect(soil!.point.y).toBeLessThan(site.y);
          expect(soil!.point.y).toBeGreaterThan(site.y - 1);
        }
      }
    }
    expect(down(site.x, site.z)?.point.y).toBeCloseTo(site.y);
    const roots: T.Vector3[] = [];
    const orchardRoots: T.Vector3[] = [];
    const turf: T.Object3D[] = [];
    scene.traverse(part => {
      if (!(part instanceof T.InstancedMesh)) return;
      if (part.material.name === 'bramblewick-earth') turf.push(part);
      if (part.material.name !== 'bramblewick-timber') return;
      for (let i = 0; i < part.count; i++) {
        const matrix = new T.Matrix4();
        part.getMatrixAt(i, matrix);
        const radius = new T.Vector3().setFromMatrixScale(matrix).x;
        if (part.parent?.name === 'orchard-terraces') {
          // Orchard beams are centered, while meadow trunks start at their base.
          if (radius > .13) orchardRoots.push(v(0, -.5, 0).applyMatrix4(matrix).applyMatrix4(part.matrixWorld));
          continue;
        }
        if (radius < 0.1) continue;
        roots.push(v().applyMatrix4(matrix).applyMatrix4(part.matrixWorld));
      }
    });
    expect(orchardRoots.length).toBeGreaterThan(0);
    for (const root of orchardRoots) {
      const soil = down(root.x, root.z, turf)!;
      expect(soil.point.y - root.y).toBeCloseTo(.03, 3);
    }
    expect(roots.length).toBeGreaterThan(0);
    for (const root of roots) {
      const soil = down(root.x, root.z, slopes)!;
      expect(soil.point.y - root.y).toBeGreaterThanOrEqual(0);
      expect(soil.point.y - root.y).toBeLessThan(0.15);
    }
    streets.update([], []);
    expect(hills()).toHaveLength(0);
  } finally {
    close();
  }
});

it('replaces a vacant orchard across a section boundary with the newly surveyed street', () => {
  const { scene, streets, site, paving, focus, down, close } = walk(2);
  try {
    // Lane 56 starts a section. The vacant strip at 45 belongs to its neighbor.
    const lane = site.lane - laneSpacing;
    focus(lane);
    const soil = scene.getObjectsByProperty('name', 'street-hillside');
    const beds = () => scene.getObjectsByProperty('name', 'orchard-bed')
      .filter(bed => Math.abs(bed.getWorldPosition(v()).z - lane) < laneSpacing / 2 &&
        bed.getWorldPosition(v()).x < avenue);
    expect(beds().length).toBeGreaterThan(0);
    const first = beds()[0]!;
    streets.update([{ ...departingLane(site), label: 'Renamed' }], []);
    focus(lane);
    expect(beds()[0]).toBe(first);
    const next = { ...site, lane, y: streetHeight(lane), z: site.z - laneSpacing };
    streets.update([departingLane(site), { ...departingLane(next), key: 'neighbor' }], []);
    focus(lane);
    expect(beds()).toHaveLength(0);
    expect((down(site.x, lane)?.object as T.Mesh).material).toBe(paving);
    expect(scene.getObjectsByProperty('name', 'street-hillside')).toContain(soil.at(-1));
  } finally {
    close();
  }
});

it('grows low flower terraces beside the avenue and yields the land to a surveyed street', () => {
  const { scene, streets, site, focus, down, paving, close } = walk(12);
  try {
    const lane = 78;
    focus(lane);
    const gardens = () => scene.getObjectsByProperty('name', 'avenue-garden')
      .filter(garden => garden.getWorldPosition(v()).z === lane);
    expect(gardens()).toHaveLength(1);
    for (const side of [-1, 1]) {
      const flowers = down(avenue + side * 4, lane - 1);
      expect(flowers!.point.y).toBeGreaterThan(streetHeight(lane) - .1);
      expect((down(avenue + side * .55, lane)?.object as T.Mesh).material).toBe(paving);
    }
    const next = { ...site, lane, y: streetHeight(lane), z: site.z + lane - site.lane };
    streets.update([departingLane(site), { ...departingLane(next), key: 'survey' }], []);
    focus(lane);
    expect(gardens()).toHaveLength(0);
    expect((down(site.x, lane)?.object as T.Mesh).material).toBe(paving);
  } finally {
    close();
  }
});

it('streams distant map terrain alongside the retained walk without filling the gap', () => {
  const { scene, site, streets, down, close } = walk(1_000_000);
  try {
    const at = v(avenue, streetHeight(12), 12);
    streets.focus(at, '');
    scene.updateMatrixWorld(true);
    const shore = down(avenue, 12)?.object;
    expect(shore).toBeDefined();
    const overview = { center: v(site.x, site.y, site.lane), radius: 42 };
    streets.focus(at, '', overview);
    scene.updateMatrixWorld(true);
    expect(down(avenue, 12)?.object).toBe(shore);
    expect(down(avenue, site.lane)?.point.y).toBeCloseTo(site.y);
    expect(down(avenue, site.lane / 2)).toBeUndefined();
    expect(streets.focus(at, '', overview)).toBe(false);
    streets.focus(at, '');
    expect(down(avenue, site.lane)).toBeUndefined();
    expect(down(avenue, 12)?.object).toBe(shore);
  } finally {
    close();
  }
});
