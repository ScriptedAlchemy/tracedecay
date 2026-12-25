import * as T from 'three';
import { expect, it, vi } from 'vitest';
import { firstLane, quay } from './avenue.ts';
import { avenueDistance, avenueX } from './streetDistance.ts';
import { landTable } from './landTable.testHelper.ts';
import { departingLane, districtPlaces, districtRoute, regionStreet, laneBend, laneSpacing, setback, streetHeight, surveySize, terraceBend } from './coastalDistrict.ts';
import { coastalStreets } from './coastalStreets.ts';
import { dispose, v, walkableLayer } from './models.ts';
import { river } from './springRoutes.ts';
import { advance } from './walkRoad.ts';
import { bandLanes, bandSpan, laneIndex, laneKey, laneZ } from './worldPlan.ts';
import { creekHalfWidth, creeksBetween, creekWater } from './streetCreeks.ts';

function distantSite(page: number) {
  const offset = page * surveySize + surveySize - 1;
  const entries = [{ path: 'inland.ts', folder: false, files: 1, extension: '.ts', changed: 0 }];
  return districtPlaces([], { checkoutId: 'local', entries, total: offset + 1, largest: [] }, offset)[0]!;
}

function neighbor(site: ReturnType<typeof distantSite>, lane: number) {
  const x = site.x + avenueX(lane) - avenueX(site.lane);
  const next = { ...site, x, lane, y: streetHeight(lane) };
  next.z = lane + laneBend(x, lane) + next.side * setback(next);
  return next;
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
      if (streets.focus(v(avenueX(z), streetHeight(z), z), '')) scene.updateMatrixWorld(true);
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

it.each([1, 3])('curves before the first parcels (count %i) and joins their lane without gaps or double paving', count => {
  const { streets, scene, paving, focus, down, close } = walk(0);
  const entries = Array.from({ length: count }, (_, i) => ({
    path: 'parcel' + i + '.ts', folder: false, files: 1, extension: '.ts', changed: 0,
  }));
  try {
    const sites = districtPlaces([], { checkoutId: 'local', entries, total: count, largest: [] });
    streets.update(sites, []);
    // The coastal shore lane belongs to resident homes; the checkout's
    // first terrace is the next lane uphill.
    const first = sites[0]!.lane;
    expect(first).toBe(firstLane + laneSpacing);
    focus(first);
    const route = districtRoute(sites[0]!);
    const avenue: T.Mesh[] = [], lane: T.Mesh[] = [], grass: T.Mesh[] = [];
    scene.traverse(node => {
      if (!(node instanceof T.Mesh)) return;
      if (node.material === paving) (node.geometry instanceof T.PlaneGeometry ? avenue : lane).push(node);
      if (node.geometry instanceof T.BoxGeometry && node.geometry.parameters.depth === laneSpacing) grass.push(node);
    });
    const at = (z: number) => route.position({
      path: route.path, distance: avenueDistance(z) / 16, side: 0, facing: 1,
    }).at;
    expect(Math.abs(at(first).x - at(quay).x)).toBeGreaterThan(1);
    for (let z = first - laneSpacing / 2 + .5; z <= first; z += .5) {
      const walker = at(z);
      expect(walker.z).toBeCloseTo(z, 5);
      const lip = walker.x - .8;
      expect(down(lip + .005, z, avenue)?.point.y).toBeCloseTo(walker.y, 4);
      expect(down(lip - .005, z, avenue)).toBeUndefined();
      // Level beside the gardens, then a bank down to the open ground of the empty lane below.
      const turf = down(lip - .005, z, grass)!.point.y;
      if (first - z <= 7.5) expect(turf).toBeCloseTo(sites[0]!.y - .02, 4);
      else {
        expect(turf).toBeLessThan(sites[0]!.y - .02);
        expect(turf).toBeGreaterThan(streetHeight(first - laneSpacing) - .03);
      }
      expect(down(lip + .005, z, grass)).toBeUndefined();
    }
    const lip = at(first).x - .8;
    for (const z of [first - .8, first, first + .8]) {
      expect(down(lip - .005, z, lane)?.point.y).toBeCloseTo(sites[0]!.y, 4);
      expect(down(lip + .005, z, lane)).toBeUndefined();
      expect(down(lip + .005, z, avenue)?.point.y).toBeCloseTo(sites[0]!.y, 4);
      expect(down(lip - .005, z, avenue)).toBeUndefined();
    }
  } finally {
    close();
  }
});

it.each([-0.012, 0.012])('supports the avenue at offset %f through every streamed join, the crest and the turn to a file', side => {
  // Page seven is the eighth terrace of the coastal band, beyond the crest.
  const { site, focus, down, paving, close } = walk(7);
  try {
    const route = districtRoute(site);
    const samples = [avenueDistance(quay + .25)];
    for (let lane = firstLane; lane < site.lane; lane += laneSpacing) {
      for (const dz of [-2.01, -1.99, 1.99, 2.01]) samples.push(avenueDistance(lane + dz));
    }
    for (let z = quay + 2; z < site.lane - 1; z += 2) samples.push(avenueDistance(z));
    for (let d = avenueDistance(site.lane) - 1; d < route.length * 16; d += 0.5) samples.push(d);
    samples.push(route.length * 16);
    for (const distance of samples.sort((a, b) => a - b)) {
      const { at } = route.position({ path: site.key, side, distance: distance / 16, facing: 1 });
      focus(at.z);
      const hit = down(at.x, at.z);
      expect(hit?.point.y, at.toArray().join(', ')).toBeCloseTo(at.y, 4);
      expect((hit?.object as T.Mesh).material).toBe(paving);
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
        for (let distance = route.length; distance >= (avenueDistance(door.lane) - 1) / 16; distance -= .015) {
          const pose = advance(route, { path: door.key, side, distance, facing: 1 }, 0, 0, 0);
          const { at } = route.position(pose);
          expect(down(at.x, at.z, cobbles)?.point.y, door.label + ' ' + at.toArray()).toBeCloseTo(at.y, 4);
        }
      }
      const x = door.x + 2;
      expect(paved(x, door.lane + laneBend(x, door.lane) + door.side * 2.3)).toBe(false);
      expect((down(door.x, door.z + door.side * .5)?.object as T.Mesh).material).toBe(paving);
      // Leave the gate resident off the edging stones.
      expect((down(door.x - door.side * .84, door.z)?.object as T.Mesh).material).toBe(paving);
    }
    expect(paved(site.x - 2, site.lane + laneBend(site.x, site.lane))).toBe(false);
  } finally {
    close();
  }
});

it('adds and withdraws a doorstep across the lane without paving a vacant plot or reshuffling the terrain', () => {
  const { streets, focus, site, down, paving, close } = walk(2);
  try {
    const opposite = { ...departingLane(site), key: 'opposite', side: -site.side };
    opposite.z = site.lane + laneBend(site.x, site.lane) + opposite.side * setback(opposite);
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
    // The canal plane ends at x = -29. Probe both sides of its old exposed
    // edge and the join with the western promenade backing at x = -23.
    for (const x of [-46, -34, -29.05, -28.95, -24, -23]) {
      for (const z of [-8, -4, 0, 4, 6, 8]) {
        expect(down(x, z, [shore])?.point.y, [x, z].join(', ')).toBeGreaterThan(river.water);
      }
    }
    expect(down(-15, 0, [shore])).toBeUndefined();
    const released = vi.fn();
    shore.geometry.addEventListener('dispose', released);
    focus(60);
    expect(hills()).toContain(shore);
    expect(released).not.toHaveBeenCalled();
    focus(site.lane / 2);
    expect(released).toHaveBeenCalledOnce();
    expect(down(avenueX(site.lane / 2), site.lane / 2)?.point.y).toBeCloseTo(streetHeight(site.lane / 2));
    expect(down(avenueX(site.lane), site.lane)).toBeUndefined();
    focus(site.lane);
    const slopes = hills();
    const extent = new T.Box3().setFromObject(scene);
    expect(extent.max.z - extent.min.z).toBeLessThan(260);
    const ridge = [-56, -48, -42, 20, 28, 36].map(x => down(x, site.lane, slopes)!.point.y);
    expect(Math.max(...ridge)).toBeGreaterThan(site.y + 2);
    for (const dz of [-72, -30, -8, 0, 8, 30, 72]) {
      for (const x of [site.x - 8, site.x, -12, avenueX(site.lane + dz), 4, 22]) {
        const soil = down(x, site.lane + dz, slopes);
        expect(soil, [x, dz].join(', ')).toBeDefined();
        if (x >= site.x && x <= avenueX(site.lane + dz)) {
          expect(soil!.point.y).toBeLessThan(site.y);
          // A band boundary's creek cuts its channel below the street corridor.
          // The channel bends with the lanes on either side of it.
          const near = laneZ(laneIndex(site.lane + dz));
          const z = site.lane + dz - (x < avenueX(near) - 2 ? terraceBend(x, near, site.lane + dz - near) : 0);
          if (creeksBetween(z - creekHalfWidth * .45, z + creekHalfWidth * .45).length)
            expect(soil!.point.y).toBeLessThan(creekWater(z));
          else if (!creeksBetween(z - creekHalfWidth, z + creekHalfWidth).length)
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
        if (part.parent?.name !== 'street-meadow' || radius < 0.1) continue;
        // A large tree's upper trunk is as thick as a sapling. Its foot is the lowest piece on that spot.
        const root = v().applyMatrix4(matrix).applyMatrix4(part.matrixWorld);
        const same = roots.findIndex(({ x, z }) => Math.hypot(x - root.x, z - root.z) < .01);
        if (same < 0) roots.push(root);
        else if (root.y < roots[same]!.y) roots[same] = root;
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

it('moves the end garden and hillside as a street grows without moving the first door', () => {
  const { scene, streets, focus, down, paving, close } = walk(0);
  try {
    const entries = Array.from({ length: 7 }, (_, i) => ({
      path: 'door' + i + '.ts', folder: false, files: 1, extension: '.ts', changed: 0,
    }));
    const sites = districtPlaces([], { checkoutId: 'local', entries, total: entries.length, largest: [] });
    const first = sites[0]!, last = sites.at(-1)!;
    const end = () => scene.getObjectByName('street-end-garden')!;
    const grow = (count: number) => {
      streets.update(sites.slice(0, count), []);
      focus(first.lane);
      return end().getWorldPosition(v());
    };
    const initial = grow(1);
    const oldGarden = end();
    const door = scene.getObjectByName(first.key)!;
    const foundation = door.matrixWorld.clone();
    expect(initial.x).toBeGreaterThan(last.x);
    const grown = grow(sites.length);
    expect(scene.getObjectById(oldGarden.id)).toBeUndefined();
    expect(grown.x).toBeLessThan(last.x - 2.75);
    expect(scene.getObjectByName(first.key)).toBe(door);
    expect(door.matrixWorld).toEqual(foundation);
    for (let x = first.x; x >= last.x; x -= .25) {
      const hit = down(x, first.lane + laneBend(x, first.lane))!;
      expect((hit.object as T.Mesh).material).toBe(paving);
      expect(hit.point.y).toBeCloseTo(first.y, 4);
    }
    expect(grow(1)).toEqual(initial);
    expect(grow(sites.length)).toEqual(grown);
  } finally {
    close();
  }
});

it('replaces a vacant orchard across a section boundary with the newly surveyed street', () => {
  const { scene, streets, site, paving, focus, down, close } = walk(2);
  try {
    // The vacant strip immediately before this lane belongs to the previous section.
    const lane = site.lane - laneSpacing;
    focus(lane);
    const soil = scene.getObjectsByProperty('name', 'street-hillside');
    const beds = () => scene.getObjectsByProperty('name', 'orchard-bed')
      .filter(bed => Math.abs(bed.getWorldPosition(v()).z - lane) < laneSpacing / 2 &&
        bed.getWorldPosition(v()).x < avenueX(lane));
    expect(beds().length).toBeGreaterThan(0);
    const first = beds()[0]!;
    streets.update([{ ...departingLane(site), label: 'Renamed' }], []);
    focus(lane);
    expect(beds()[0]).toBe(first);
    const next = neighbor(site, lane);
    streets.update([departingLane(site), { ...departingLane(next), key: 'neighbor' }], []);
    focus(lane);
    expect(beds()).toHaveLength(0);
    expect((down(next.x, lane + laneBend(next.x, lane))?.object as T.Mesh).material).toBe(paving);
    expect(scene.getObjectsByProperty('name', 'street-hillside')).toContain(soil.at(-1));
  } finally {
    close();
  }
});

it('leaves a lane bare while its street is still loading', () => {
  const { scene, streets, site, focus, close } = walk(2);
  try {
    const lane = site.lane - laneSpacing;
    const beds = () => scene.getObjectsByProperty('name', 'orchard-bed')
      .filter(bed => Math.abs(bed.getWorldPosition(v()).z - lane) < laneSpacing / 2 &&
        bed.getWorldPosition(v()).x < avenueX(lane)).length;
    const land = { width: () => 1, rise: () => undefined };
    streets.update([departingLane(site)], [], { ...land, awaited: new Set([laneKey(0, lane)]) });
    focus(lane);
    expect(beds()).toBe(0);
    streets.update([departingLane(site)], [], land);
    focus(lane);
    expect(beds()).toBeGreaterThan(0);
  } finally {
    close();
  }
});

it('joins neighbouring terraces without a slit beside the avenue or a lip above open ground', () => {
  const scene = new T.Scene(), paving = new T.MeshBasicMaterial();
  const streets = coastalStreets(scene, 17, paving);
  try {
    const entries = Array.from({ length: 24 }, (_, i) => ({ path: 'parcel' + i + '.ts', folder: false, files: 1, extension: '.ts', changed: 0 }));
    const sites = districtPlaces([], { checkoutId: 'local', entries, total: entries.length, largest: [] });
    const [first, last] = [...new Set(sites.map(site => site.lane))].sort((a, b) => a - b) as [number, number];
    expect(last - first).toBe(laneSpacing);
    streets.update(sites, []);
    streets.focus(v(avenueX(first), streetHeight(first), first), '');
    scene.updateMatrixWorld(true);
    const ray = new T.Raycaster(v(), v(0, -1, 0));
    const down = (x: number, z: number) => {
      ray.ray.origin.set(x, 48, z);
      return ray.intersectObjects(scene.children)[0]!;
    };
    for (const x of [-2, -3, -4, -6]) {
      let before: number | undefined;
      for (let dz = -.5; dz <= .5; dz += .01) {
        expect(down(x, first + laneSpacing / 2 + dz).object.name, `${x}, ${dz}`).not.toBe('street-hillside');
        const { y } = down(x, last + laneSpacing / 2 + dz).point;
        if (before !== undefined) expect(Math.abs(y - before), `${x}, ${dz}`).toBeLessThan(.02);
        before = y;
      }
    }
  } finally {
    streets.release();
    dispose(scene);
    paving.dispose();
  }
});

it('grows low flower terraces beside the avenue and yields the land to a surveyed street', () => {
  const { scene, streets, site, focus, down, paving, close } = walk(12);
  try {
    const lane = firstLane + laneSpacing * 4;
    focus(lane);
    const gardens = () => scene.getObjectsByProperty('name', 'avenue-garden')
      .filter(garden => garden.getWorldPosition(v()).z === lane);
    expect(gardens()).toHaveLength(1);
    for (const side of [-1, 1]) {
      const flowers = down(avenueX(lane - 1) + side * 4, lane - 1);
      expect(flowers!.point.y).toBeGreaterThan(streetHeight(lane) - .1);
      expect((down(avenueX(lane) + side * .55, lane)?.object as T.Mesh).material).toBe(paving);
    }
    const next = neighbor(site, lane);
    streets.update([departingLane(site), { ...departingLane(next), key: 'survey' }], []);
    focus(lane);
    expect(gardens()).toHaveLength(0);
    expect((down(next.x, lane + laneBend(next.x, lane))?.object as T.Mesh).material).toBe(paving);
  } finally {
    close();
  }
});

it('plants no empty section an express trip crosses and finishes the neighborhood where it stops', () => {
  const trip = walk(40), still = walk(40);
  const middle = neighbor(trip.site, firstLane + laneSpacing * 41);
  const sites = [departingLane(trip.site), { ...departingLane(middle), key: 'middle' }];
  const occupied = (start: number) => [trip.site.lane, middle.lane].some(lane => lane >= start && lane < start + 2 * laneSpacing);
  const meadows = new Set<T.Object3D>();
  const planted = () => trip.scene.getObjectsByProperty('name', 'street-meadow').filter(meadow => !meadows.has(meadow))
    .map(meadow => (meadows.add(meadow), meadow.parent!.position.z));
  const landscape = (scene: T.Scene) => {
    scene.updateMatrixWorld(true);
    const parts: string[] = [];
    scene.traverse(part => {
      if (!(part instanceof T.Mesh) || !['street-meadow', 'orchard-terraces'].includes(part.parent?.name ?? '')) return;
      const copies = part instanceof T.InstancedMesh ? Array.from(part.instanceMatrix.array) : [];
      parts.push(part.geometry.type + part.material.name + part.matrixWorld.elements + copies);
    });
    return parts.sort();
  };
  try {
    trip.streets.update(sites, []);
    trip.focus(trip.site.lane);
    expect(planted().length).toBeGreaterThan(0);
    let z = trip.site.lane, crossed = 0;
    for (; z > firstLane + 8 * laneSpacing; z -= 6 * laneSpacing) {
      trip.focus(z);
      for (const start of planted()) {
        expect(occupied(start), 'planted vacant tile at ' + start).toBe(true);
        expect(trip.scene.getObjectsByProperty('name', 'street-end-garden')
          .some(end => end.parent!.parent!.position.z === start)).toBe(true);
      }
      expect(trip.down(avenueX(z), z)?.point.y).toBeCloseTo(streetHeight(z), 4);
      crossed++;
    }
    expect(crossed).toBeGreaterThan(5);
    expect(meadows.size).toBeGreaterThan(5);
    // Arrive with a single step, as reduced motion does. The ground and its
    // heights are complete at once. The planting needs one further frame.
    trip.focus(firstLane);
    expect(planted()).toEqual([]);
    expect(trip.down(avenueX(firstLane), firstLane)?.point.y).toBeCloseTo(streetHeight(firstLane), 4);
    const ray = new T.Raycaster(v(-30, 48, firstLane), v(0, -1, 0));
    ray.layers.set(walkableLayer);
    expect(ray.intersectObjects(trip.scene.children)[0]?.object.name).toBe('street-hillside');
    expect(trip.streets.trace(0, true)).toBe(true);
    trip.focus(firstLane);
    expect(planted()).toHaveLength(3);
    expect(trip.streets.trace(0, true)).toBe(false);
    still.streets.update(sites, []);
    still.focus(firstLane);
    expect(landscape(trip.scene)).toEqual(landscape(still.scene));
    // Withdrawing the streets before that frame drops the pending planting.
    trip.focus(trip.site.lane);
    expect(trip.streets.trace(0, true)).toBe(true);
    trip.streets.update([], []);
    expect(trip.streets.trace(0, true)).toBe(false);
    expect(trip.scene.getObjectsByProperty('name', 'street-hillside')).toHaveLength(0);
  } finally {
    trip.close();
    still.close();
  }
});

it('streams distant map terrain alongside the retained walk without filling the gap', () => {
  const { scene, site, streets, down, close } = walk(1_000_000);
  try {
    const at = v(avenueX(firstLane), streetHeight(firstLane), firstLane);
    streets.focus(at, '');
    scene.updateMatrixWorld(true);
    const shore = down(avenueX(firstLane), firstLane)?.object;
    expect(shore).toBeDefined();
    const overview = { center: v(site.x, site.y, site.lane), radius: 42 };
    streets.focus(at, '', overview);
    scene.updateMatrixWorld(true);
    expect(down(avenueX(firstLane), firstLane)?.object).toBe(shore);
    expect(down(avenueX(site.lane), site.lane)?.point.y).toBeCloseTo(site.y);
    expect(down(avenueX(site.lane / 2), site.lane / 2)).toBeUndefined();
    expect(streets.focus(at, '', overview)).toBe(false);
    streets.focus(at, '');
    expect(down(avenueX(site.lane), site.lane)).toBeUndefined();
    expect(down(avenueX(firstLane), firstLane)?.object).toBe(shore);
  } finally {
    close();
  }
});

it('stands nested folders on the ground they share, however deep they lie', () => {
  const { streets, focus, down, paving, close } = walk(0);
  try {
    const entries = ['index.ts', 'src/a/b/deep.ts', 'src/a/b/c/d/e/f/deeper.ts'].map((path, parcel) => ({
      path, parcel: parcel * surveySize, folder: false, files: 1, extension: '.ts', changed: 0,
    }));
    const sites = districtPlaces([], { checkoutId: 'local', entries, total: entries.length, largest: [] });
    expect(sites.map(site => site.y)).toEqual(sites.map(site => streetHeight(site.lane)));
    streets.update(sites, []);
    for (const site of sites) {
      const route = districtRoute(site);
      for (let d = avenueDistance(site.lane) - 1; d <= route.length * 16; d += .1) {
        const { at } = route.position({ path: site.key, side: 0, distance: d / 16, facing: 1 });
        focus(at.z);
        const hit = down(at.x, at.z);
        expect(hit?.point.y, site.label + ' ' + at.toArray().join(', ')).toBeCloseTo(at.y, 3);
        expect((hit?.object as T.Mesh).material).toBe(paving);
      }
    }
  } finally {
    close();
  }
});

// A vertical ray can hit only triangles spanning its world z. The hillsides
// are static during this sweep. Keep a conservative span of the original
// draw order per metre, including both sides of a seam and any bent rows.
function hillsideSpans(hill: T.Mesh) {
  const { geometry } = hill;
  const { index, drawRange: { start, count } } = geometry;
  const positions = geometry.getAttribute('position');
  const end = Math.min(index?.count ?? positions.count, start + count);
  const rows = new Map<number, { start: number; end: number }>();
  const point = v();
  for (let i = start; i + 2 < end; i += 3) {
    let low = Infinity, high = -Infinity;
    for (let j = i; j < i + 3; j++) {
      const z = point.fromBufferAttribute(positions, index ? index.getX(j) : j).applyMatrix4(hill.matrixWorld).z;
      low = Math.min(low, z);
      high = Math.max(high, z);
    }
    for (let z = Math.floor(low - 1e-6); z <= Math.floor(high + 1e-6); z++) {
      const row = rows.get(z);
      if (row) row.end = i + 3;
      else rows.set(z, { start: i, end: i + 3 });
    }
  }
  return { geometry, start, count, rows };
}

it.each([{ band: 1, at: 'mid-section' }, { band: 2, at: 'a tile seam' }])(
  'carries the creek under a single bridge from its spring down to the western sea at $at', ({ band }) => {
  const { scene, streets, site, focus, down: cast, close } = walk(0);
  try {
    const uphill = laneZ(band * bandSpan);
    const z = uphill - laneSpacing / 2;
    streets.update([neighbor(site, uphill - laneSpacing), neighbor(site, uphill)], []);
    focus(z);
    const water: T.Mesh[] = [], sea: T.Mesh[] = [], hills: T.Mesh[] = [], bridges: T.Object3D[] = [];
    scene.traverse(node => {
      if (node.name === 'creek-water' && node instanceof T.Mesh) water.push(node);
      if (node.name === 'street-sea' && node instanceof T.Mesh) sea.push(node);
      if (node.name === 'street-hillside' && node instanceof T.Mesh) hills.push(node);
      if (node.name === 'creek-bridge') bridges.push(node);
    });
    expect(water).toHaveLength(1);
    expect(bridges).toHaveLength(1);
    const slopes = hills.map(hillsideSpans);
    const down = (x: number, z: number, meshes: T.Mesh[]) => {
      try {
        for (const { geometry, rows } of slopes) {
          const row = rows.get(Math.floor(z));
          geometry.setDrawRange(row?.start ?? 0, row ? row.end - row.start : 0);
        }
        return cast(x, z, meshes);
      } finally {
        for (const { geometry, start, count } of slopes) geometry.setDrawRange(start, count);
      }
    };
    const channel = water[0]!;
    const edges = channel.geometry.getAttribute('position');
    const bank = [...hills, ...sea];
    for (let i = 0; i < edges.count; i++) {
      const point = v().fromBufferAttribute(edges, i).applyMatrix4(channel.matrixWorld);
      const support = down(point.x, point.z, bank);
      expect(support?.point.y, 'exposed channel edge at ' + point.toArray()).toBeGreaterThanOrEqual(point.y - .001);
    }
    const surfaces = [...water, ...sea];
    const landscape = [...surfaces, ...hills];
    const west = Math.min(...hills.map(hill => new T.Box3().setFromObject(hill).min.x));
    let previous = creekWater(z);
    for (let x = avenueX(z) + 17; x >= west; x -= .25) {
      const middle = z + (laneBend(x, uphill) + laneBend(x, uphill - laneSpacing)) / 2;
      for (const offset of [-.65, 0, .65]) {
        const top = down(x, middle + offset, landscape);
        expect(surfaces, [x, offset].join(', ')).toContain(top?.object);
        expect(top!.point.y, String(x)).toBeLessThan(previous + 1e-4);
        if (offset === 0) previous = top!.point.y;
      }
    }
    expect(previous).toBeCloseTo(river.water, 4);
    for (let dz = -laneSpacing; dz <= laneSpacing; dz += 2.5) {
      const top = down(west + 1, z + dz, landscape);
      expect(sea, String(dz)).toContain(top?.object);
      expect(top!.point.y).toBeCloseTo(river.water, 4);
    }
  } finally {
    close();
  }
});

it('crosses each band boundary on a level bridge whose both ends land on walkable ground', () => {
  const { scene, streets, focus, down, paving, close } = walk(0);
  try {
    const project = { id: 'neighbour', label: 'Neighbour', group: 'Team' };
    const table = landTable(['local', project.id], bandLanes);
    // The last terrace of one estate and the first of the next, across the creek.
    const last = { path: 'src/last.ts', parcel: (bandLanes - 1) * surveySize, folder: false, files: 1, extension: '.ts', changed: 0 };
    const sites = districtPlaces([project], { checkoutId: 'local', entries: [last], total: 1, largest: [] }, 0, [], table, 'local')
      .concat(regionStreet(project, 'tree', [{ ...last, parcel: 0 }], table, 0));
    const gate = sites.find(site => site.region)!;
    const [zc] = creeksBetween(gate.lane - 2 * laneSpacing, gate.lane);
    expect(zc).toBe(gate.lane - 1.5 * laneSpacing);
    streets.update(sites, []);
    const route = districtRoute(gate);
    const water: T.Mesh[] = [];
    for (let z = zc! - 4; z <= zc! + 4; z += .25) {
      const { at } = route.position({ path: gate.key, side: 0, distance: avenueDistance(z) / 16, facing: 1 });
      focus(at.z);
      const hit = down(at.x, at.z);
      expect(hit?.point.y, at.toArray().join(', ')).toBeCloseTo(at.y, 4);
      expect((hit?.object as T.Mesh).material).toBe(paving);
    }
    scene.updateMatrixWorld(true);
    scene.traverse(node => { if (node.name === 'creek-water' && node instanceof T.Mesh) water.push(node); });
    expect(water.length).toBeGreaterThan(0);
    const level = new T.Box3().setFromObject(water[0]!).max.y;
    expect(level).toBeCloseTo(creekWater(zc!), 4);
    expect(level).toBeLessThan(streetHeight(zc!) - 1);
    // Beyond each abutment the ground under the avenue's lip is dry and walkable.
    const ray = new T.Raycaster(v(), v(0, -1, 0));
    ray.layers.set(walkableLayer);
    for (const z of [zc! - creekHalfWidth - .5, zc! + creekHalfWidth + .5]) {
      ray.ray.origin.set(avenueX(z) - 2.5, 48, z);
      const ground = ray.intersectObjects(scene.children, true)[0];
      expect(ground, String(z)).toBeDefined();
      expect(ground!.point.y).toBeGreaterThan(level + .5);
    }
    // Under the deck the channel is open water, not soil.
    ray.ray.origin.set(avenueX(zc!) - 6, 48, zc!);
    const bed = ray.intersectObjects(scene.children, true)[0];
    expect(bed === undefined || bed.point.y < level).toBe(true);
  } finally {
    close();
  }
});
