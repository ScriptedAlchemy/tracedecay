import * as T from 'three';
import { afterEach, expect, it, vi } from 'vitest';
import { coastalMap } from './coastalMap.ts';
import { districtPlaces, districtRoute, streetCamera, streetStyle } from './coastalDistrict.ts';
import { coastalStreets } from './coastalStreets.ts';
import { houseNames } from './history.ts';
import { geometryBytes } from './loadBuilding.testHelper.ts';
import { dispose, v } from './models.ts';
import { requestLandmarkHeight, requestLandmarks } from './requestLandmarks.ts';
import type { Resident } from './residents.ts';
import { streetKit } from './streetKit.ts';
import type { WorldView } from './world.ts';

afterEach(() => vi.unstubAllGlobals());

function resident(i: number, requestIds: string[] = []): Resident {
  const id = 'resident-' + i;
  return {
    actor: { id, name: id, provider: 'codex', parentId: null, link: 'root', status: 'idle',
      startedAt: null, endedAt: null },
    active: [], requests: requestIds.length, requestIds, place: i,
  };
}

function address() {
  const [site] = districtPlaces([], { checkoutId: 'survey', total: 1, largest: [],
    entries: [{ path: 'src/garden.ts', extension: '.ts', files: 1, folder: false, changed: 0 }] });
  const road = districtRoute(site!);
  const gate = road.position({ path: road.path, distance: road.length, side: 0, facing: 1 });
  return { gate, road };
}

it('batches one sign per address and retires its buffers only when the address changes', () => {
  const root = new T.Group();
  const mark = requestLandmarks(root);
  const { gate } = address();
  const doors = new Map([['resident-1', gate], ['resident-2', gate]]);
  const one = resident(1, ['first']);
  const two = resident(2, ['second']);
  expect(mark([one, two], doors)).toEqual(doors);
  const batch = root.children[0]!;
  root.updateMatrixWorld(true);
  const bound = new T.Box3().setFromObject(batch);
  const expected = gate.at.clone().add(new T.Vector3(0, requestLandmarkHeight, 0));
  expect(bound.getCenter(new T.Vector3()).distanceTo(expected)).toBeLessThan(.05);
  expect(bound.min.y).toBeGreaterThan(gate.at.y + 2);
  const disposed = vi.fn();
  batch.traverse(part => {
    if (part instanceof T.InstancedMesh) part.addEventListener('dispose', disposed);
  });
  const instances = batch.children.filter(part => part instanceof T.InstancedMesh);
  expect(instances).toHaveLength(2);
  expect(instances.reduce((count, mesh) => count + mesh.count, 0)).toBe(7);
  mark([two, resident(1, ['third', 'first'])], doors);
  expect(root.children[0]).toBe(batch);
  expect(disposed).not.toHaveBeenCalled();
  mark([resident(1), resident(2)], doors);
  expect(root.children).toHaveLength(0);
  expect(disposed).toHaveBeenCalledTimes(instances.length);
});

it.each([[390, 'street'], [1300, 'district']] as const)(
  'gives each folded street its own space on a %i px map as requests arrive and settle at %s level', (width, level) => {
    const height = 690, half = width < 500 ? 85 : 100;
    const canvas = {
      clientWidth: width, clientHeight: height, dataset: {},
      addEventListener() {}, removeEventListener() {},
    } as unknown as HTMLCanvasElement;
    const { gate } = address();
    const scene = new T.Scene(), root = new T.Group();
    scene.add(root);
    const views: WorldView[] = [];
    const map = coastalMap(canvas, view => views.push(view), vi.fn(), vi.fn(), vi.fn(), vi.fn());
    map.attach(root, scene);
    // Fifty streets of four. Each group of four shares one part of the map.
    const streets = Array.from({ length: 50 }, (_, street) =>
      Array.from({ length: 4 }, (_, place) => ({ ...resident(street * 4 + place), district: 'area-' + street })));
    const doors = new Map(streets.flat().map((row, i) => ['door-' + i, {
      ...gate, at: gate.at.clone().add(new T.Vector3(Math.floor(i / 4) % 10 * 12, 0, Math.floor(i / 40) * 15)),
    }]));
    map.plan(doors, new Map(streets.flat().map((row, i) => [row.actor.id, 'door-' + i])));
    const camera = new T.PerspectiveCamera(50, width / height);
    map.position(camera, gate.at, true);
    // The waiting street stands at the left edge, where its wider pin has to slide in.
    const span = level === 'district' ? 82 : 54;
    map.restore({ x: gate.at.x + span * .42, y: gate.at.y + 1, z: gate.at.z, width: span });
    const draw = (waiting: number, stale = false) => {
      map.update(streets.map((rows, i) => i ? rows : rows.map((row, place) => place < waiting
        ? { ...row, requests: 1, requestIds: ['request-' + place] } : row)), null, false, false, stale, new Map(), null);
      map.frame(camera, 'departure', 0, true, new Map(), new Map());
      return views.at(-1)!;
    };
    draw(0);
    for (const waiting of [1, 4]) {
      const view = draw(waiting);
      expect(view.level).toBe(level);
      const pin = view.tags.find(tag => tag.key === 'street:0')!;
      expect(pin, waiting + ' waiting').toBeDefined();
      expect(pin.x).toBeGreaterThanOrEqual(half + 3);
      expect(pin.x).toBeLessThanOrEqual(width - half - 3);
      for (const marker of view.tags.filter(tag => tag.key.startsWith('request:'))) {
        const apart = Math.abs(marker.x - pin.x) >= half + 22 || marker.y + 22 <= pin.y || marker.y - 22 >= pin.y + 44;
        expect(apart, marker.key).toBe(true);
      }
    }
    expect(draw(4, true).tags.some(tag => tag.key.startsWith('request:'))).toBe(false);
    map.close();
  },
);

/** Draws streets of four whose doors stand at the given offsets. Other streets have no door in view. */
function foldedMap(width: number, span: number, center: readonly [number, number],
  offsets: readonly (readonly [number, number])[], streets: Resident[][]) {
  const canvas = { clientWidth: width, clientHeight: 690, dataset: {},
    addEventListener() {}, removeEventListener() {} } as unknown as HTMLCanvasElement;
  const { gate } = address();
  const scene = new T.Scene(), root = new T.Group();
  scene.add(root);
  const views: WorldView[] = [];
  const map = coastalMap(canvas, view => views.push(view), vi.fn(), vi.fn(), vi.fn(), vi.fn());
  map.attach(root, scene);
  const at = (street: number) => gate.at.clone().add(new T.Vector3(offsets[street]![0], 0, offsets[street]![1]));
  map.plan(new Map(offsets.map((_, i) => ['door-' + i, { ...gate, at: at(i) }])),
    new Map(offsets.flatMap((_, i) => streets[i]!.map(row => [row.actor.id, 'door-' + i] as const))));
  const camera = new T.PerspectiveCamera(50, width / 690);
  map.position(camera, gate.at, true);
  map.update(streets, null, false, false, false, new Map(), null);
  map.restore({ x: gate.at.x + center[0], y: gate.at.y + 1, z: gate.at.z + center[1], width: span });
  map.frame(camera, 'departure', 0, true, new Map(), new Map());
  const drawn = (street: number) => {
    const p = at(street).add(new T.Vector3(0, 1, 0)).project(camera);
    return Math.round((1 + p.x) * width / 2);
  };
  map.close();
  return { view: views.at(-1)!, drawn };
}

it('pins a neighborhood at the request waiting on its second street', () => {
  // Two streets share each neighborhood. Only the second street of the first one waits.
  const streets = Array.from({ length: 50 }, (_, street) => Array.from({ length: 4 }, (_, place) => ({
    ...resident(street * 4 + place, street === 1 && place === 2 ? ['pending'] : []),
    district: 'area-' + Math.floor(street / 2),
  })));
  const { view, drawn } = foldedMap(1300, 82, [10, 0], [[0, 0], [20, 0]], streets);
  expect(view.level).toBe('district');
  expect(drawn(1) - drawn(0)).toBeGreaterThan(200);
  expect(view.tags.filter(tag => tag.key.startsWith('street:')))
    .toEqual([{ key: 'street:0', x: drawn(1), y: expect.any(Number) }]);

  // With the first street out of view, its request does not take the pin away from the second.
  const both = streets.map((rows, i) => i ? rows : [{ ...rows[0]!, requests: 1, requestIds: ['away'] }, ...rows.slice(1)]);
  const panned = foldedMap(1300, 82, [100, 0], [[0, 0], [100, 0]], both);
  expect(panned.drawn(0)).toBeLessThan(0);
  expect(panned.view.tags.find(tag => tag.key === 'street:0')?.x).toBe(panned.drawn(1));
});

it.each([2, 5, 12])('keeps a route to each of %i crowded waiting streets on a phone', count => {
  const streets = Array.from({ length: 50 }, (_, street) => Array.from({ length: 4 }, (_, place) =>
    ({ ...resident(street * 4 + place, street < count ? ['request-' + place] : []), district: 'area-' + street })));
  const offsets = Array.from({ length: count }, (_, i) => [i % 4 * 3 - 4.5, Math.floor(i / 4) * 3 - 3] as const);
  const { view } = foldedMap(390, 54, [0, 0], offsets, streets);
  expect(view.level).toBe('street');
  const pins = view.tags.filter(tag => tag.key.startsWith('street:'));
  expect(new Set(pins.map(tag => tag.key))).toEqual(new Set(offsets.map((_, i) => 'street:' + i)));
  for (const [i, pin] of pins.entries()) {
    expect(pin.x, pin.key).toBeGreaterThanOrEqual(88);
    expect(pin.x, pin.key).toBeLessThanOrEqual(390 - 88);
    // Clear of the title above and the dock below.
    expect(pin.y, pin.key).toBeGreaterThanOrEqual(184);
    expect(pin.y + 44, pin.key).toBeLessThanOrEqual(690 - 110);
    for (const other of pins.slice(i + 1))
      expect(Math.abs(pin.x - other.x) >= 170 || Math.abs(pin.y - other.y) >= 44, pin.key + ' ' + other.key).toBe(true);
    for (const marker of view.tags.filter(tag => tag.key.startsWith('request:')))
      expect(Math.abs(marker.x - pin.x) >= 85 + 22 || marker.y + 22 <= pin.y || marker.y - 22 >= pin.y + 44,
        pin.key + ' ' + marker.key).toBe(true);
  }
});

it.each([[1, 390, 26], [10, 1300, 26], [50, 390, 54], [200, 1300, 82]])(
  'projects new work at the same walked address with %i residents and a %i px viewport',
  (count, width, span) => {
    const height = 690;
    const canvas = {
      clientWidth: width, clientHeight: height, dataset: {},
      addEventListener() {}, removeEventListener() {},
    } as unknown as HTMLCanvasElement;
    const { gate, road } = address();
    const scene = new T.Scene();
    const root = new T.Group();
    scene.add(root);
    const views: WorldView[] = [];
    const map = coastalMap(canvas, view => views.push(view), vi.fn(), vi.fn(), vi.fn(), vi.fn());
    map.attach(root, scene);
    const people = Array.from({ length: count }, (_, i) => resident(i));
    const last = count - 1;
    const id = people[last]!.actor.id;
    map.plan(new Map([[road.path, gate]]), new Map([[id, road.path]]));
    const camera = new T.PerspectiveCamera(50, width / height);
    map.position(camera, gate.at, true);
    map.restore({ x: gate.at.x, y: gate.at.y + 1, z: gate.at.z, width: span });
    const draw = (rows: Resident[], selected: string | null = null, stale = false, path = 'departure',
      cast: ReadonlyMap<string, T.Vector3> = new Map()) => {
      map.update(rows.map(row => [row]), selected, false, false, stale, new Map(), null);
      map.frame(camera, path, 0, count % 2 === 0, cast, new Map());
    };
    const pin = () => views.at(-1)!.tags.find(tag => tag.key === 'request:' + id);

    draw(people);
    expect(pin()).toBeUndefined();
    const pending = people.slice();
    pending[last] = resident(last, ['pending']);
    draw(pending);
    const first = pin();
    expect(first).toBeDefined();
    const expected = gate.at.clone().add(new T.Vector3(0, requestLandmarkHeight, 0)).project(camera);
    expect(first!.x).toBe(Math.round((1 + expected.x) * width / 2));
    expect(first!.y).toBe(Math.round((1 - expected.y) * height / 2));

    draw([resident(last, ['new', 'pending']), ...people.slice(0, last)]);
    expect(pin()).toEqual(first);
    if (count > 1) {
      draw(pending, people[0]!.actor.id);
      expect(pin()).toEqual(first);
    }
    if (span > 40) {
      draw(pending, null, false, road.path);
      const focused = views.at(-1)!.tags.find(tag => tag.key === 'gate:' + road.path);
      expect(focused).toBeDefined();
      const request = pin();
      expect(request).toBeDefined();
      expect(request!.x).toBe(focused!.x);
      // The request is centered on its projection while the gate extends down.
      expect(request!.y + 22).toBeLessThan(focused!.y);
      expect(request!.y).toBe(first!.y - 52);
    }
    if (width === 390 && span > 40) {
      draw(pending, id);
      map.restore({ x: gate.at.x, y: gate.at.y + 1, z: gate.at.z + 35, width: span });
      draw(pending, id);
      const projected = gate.at.clone().add(new T.Vector3(0, requestLandmarkHeight, 0)).project(camera);
      const beneathTitle = Math.round((1 - projected.y) * height / 2);
      expect(beneathTitle).toBeGreaterThan(52);
      expect(beneathTitle).toBeLessThan(178);
      expect(pin()!.y - 22).toBeGreaterThan(beneathTitle);
      expect(pin()!.y - 22).toBe(184);
      const name = views.at(-1)!.tags.find(tag => tag.key === id);
      expect(name).toBeDefined();
      expect(name!.x).toBe(pin()!.x);
      expect(name!.y - 6 - (pin()!.y + 22)).toBe(4);

      map.restore({ x: gate.at.x, y: gate.at.y + 1, z: gate.at.z, width: span });
      draw(pending, id);
      let marker = pin()!;
      const headHeight = 1.6;
      const floor = new T.Plane(new T.Vector3(0, 1, 0), -gate.at.y - headHeight);
      const ray = new T.Raycaster();
      const movedResident = (screenY: number) => {
        ray.setFromCamera(new T.Vector2(0, 1 - screenY / height * 2), camera);
        const location = ray.ray.intersectPlane(floor, new T.Vector3())!;
        location.y -= headHeight;
        draw(pending, id, false, 'departure', new Map([[id, location]]));
        expect(pin()).toEqual(marker);
        return views.at(-1)!.tags.find(tag => tag.key === id)!.y;
      };
      expect(movedResident(height - 106) + 48).toBe(height - 110);
      const formerlyOverlapping = movedResident(marker.y - 48);
      expect(formerlyOverlapping).toBeGreaterThan(marker.y + 22);

      map.restore({ x: gate.at.x, y: gate.at.y + 1, z: gate.at.z - 27, width: span });
      draw(pending, id);
      marker = pin()!;
      expect(marker.y + 26 + 48).toBeGreaterThan(height - 110);
      for (const offset of [0, 6]) expect(movedResident(marker.y + offset) + 48).toBe(marker.y - 26);
    }
    if (width === 1300 && span > 68) {
      map.restore({ x: gate.at.x + 35, y: gate.at.y + 1, z: gate.at.z + 20, width: span });
      draw(pending);
      const projected = gate.at.clone().add(new T.Vector3(0, requestLandmarkHeight, 0)).project(camera);
      expect(pin()!.x).toBeLessThan(200);
      expect(Math.round((1 - projected.y) * height / 2)).toBeLessThan(122);
      expect(pin()!.y - 22).toBe(100);
    }
    map.restore({ x: gate.at.x + 1000, y: gate.at.y + 1, z: gate.at.z, width: span });
    draw(pending);
    expect(pin()).toBeUndefined();
    expect(root.getObjectByName('request-landmarks')).toBeDefined();
    draw(people, null, true);
    expect(root.getObjectByName('request-landmarks')).toBeUndefined();
    map.close();
  },
);

it('keeps a request in view past the shipped buildings and roofs on both rows of a street', async () => {
  const bytes = await geometryBytes('streets');
  vi.stubGlobal('fetch', async () => new Response(bytes));
  const kit = streetKit();
  expect(await kit.load()).toBeDefined();
  // One building of each style on either side. Large files raise the bays beside their doors.
  const entries = ['worker.ts', 'lib.rs', 'guide.md', 'project.toml', 'worker.test.ts', 'app.tsx']
    .flatMap(path => [path, 'pkg/' + path])
    .map(path => ({ path, folder: false, files: 1, extension: '', changed: 0, bytes: 65_536 }));
  const sites = districtPlaces([], { checkoutId: 'root', total: entries.length, entries, largest: [] });
  const facing = sites.filter(site => site.side < 0), backing = sites.filter(site => site.side > 0);
  for (const row of [facing, backing])
    // Every building a file can stand in. The cottage is an agent's home.
    expect(new Set(row.map(streetStyle))).toEqual(new Set(Object.keys(houseNames).filter(style => style !== 'cottage')));

  const scene = new T.Scene(), root = new T.Group();
  const street = coastalStreets(scene, 17, new T.MeshBasicMaterial(), undefined, kit);
  try {
    const center = v((sites[0]!.x + sites.at(-1)!.x) / 2, 0, sites[0]!.lane);
    street.update(sites, []);
    street.focus(center, '', { center, radius: 26 });
    scene.updateMatrixWorld(true);
    const houses = sites.map(site => scene.getObjectByName(site.key)!);
    for (const [i, site] of sites.entries())
      expect(houses[i]?.getObjectByName(streetStyle(site)), site.label).toBeDefined();
    const ray = new T.Raycaster();
    const hidden = (from: T.Vector3, sign: T.Vector3) => [-.3, 0, .3].some(x => {
      ray.ray.origin.copy(from);
      ray.far = ray.ray.direction.copy(sign).add(v(x, 0, 0)).sub(from).length();
      ray.ray.direction.normalize();
      return ray.intersectObjects(houses).length > 0;
    });
    const roads = sites.map(districtRoute);
    const gates = roads.map(road => road.position({ path: road.path, distance: road.length, side: 0, facing: 1 }));
    const signs = gates.map(({ at }) => at.clone().add(v(0, requestLandmarkHeight, 0)));

    for (const width of [390, 1300]) {
      const height = 690, views: WorldView[] = [];
      const canvas = { clientWidth: width, clientHeight: height, dataset: {},
        addEventListener() {}, removeEventListener() {} } as unknown as HTMLCanvasElement;
      const map = coastalMap(canvas, view => views.push(view), vi.fn(), vi.fn(), vi.fn(), vi.fn());
      map.attach(root, scene);
      map.plan(new Map(sites.map((site, i) => [site.key, gates[i]!])),
        new Map(sites.map((site, i) => ['resident-' + i, site.key])));
      const camera = new T.PerspectiveCamera(50, width / height);
      map.position(camera, v(), true);
      for (const [i, site] of sites.entries()) {
        map.update([sites.map((_, n) => resident(n, n === i ? ['waiting'] : []))],
          null, false, false, false, new Map(), null);
        for (const span of [26, 54, 82]) {
          map.restore({ x: site.x, y: site.y + 1, z: site.z, width: span });
          map.frame(camera, 'departure', 0, true, new Map(), new Map());
          const view = [site.label, width, span].join(' ');
          // A house that backs onto the lens can stand in front of its own sign.
          // The map's marker is drawn above the canvas and has to stay on that sign.
          const marker = views.at(-1)!.tags.find(tag => tag.key === 'request:resident-' + i);
          const drawn = signs[i]!.clone().project(camera);
          expect(marker, view).toEqual({ key: 'request:resident-' + i,
            x: Math.round((1 + drawn.x) * width / 2), y: Math.round((1 - drawn.y) * height / 2) });
          if (site.side < 0) expect(hidden(camera.position, signs[i]!), view).toBe(false);
        }
      }
      map.close();
    }

    // On foot the sign shows on both rows, from either side of the player's view.
    for (const [i, site] of sites.entries()) for (const aspect of [390 / 690, 1300 / 690]) for (const yaw of [-.63, .63]) {
      const road = roads[i]!;
      const seen = Array.from({ length: 13 }, (_, step) => step * .25).some(back => {
        const { at, yaw: heading } = road.position({ path: site.key, distance: road.length - back / 16, side: 0, facing: 1 });
        const lens = streetCamera(site, at, heading, aspect, { yaw, pitch: 0 });
        return !hidden(v(lens.x, lens.y, lens.z), signs[i]!);
      });
      expect(seen, [site.label, aspect, yaw].join(' ')).toBe(true);
    }
    // The same check has to notice each building when it does stand in the way.
    for (const [i, site] of sites.entries())
      expect(hidden(signs[i]!.clone().add(v(0, 0, site.side * 6)), signs[i]!), site.label).toBe(true);
  } finally {
    street.release();
    kit.close();
    dispose(root);
    dispose(scene);
  }
});
