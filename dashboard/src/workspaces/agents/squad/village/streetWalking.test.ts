import * as T from 'three';
import { expect, it, vi } from 'vitest';
import { districtPlan } from '../../../../../scripts/bramblewick-index/districts.mjs';
import { districtPlaces, laneFloor, laneLift, laneSpacing, streetHeight, streetStyle } from './coastalDistrict.ts';
import { coastalStreets } from './coastalStreets.ts';
import { folderLandmark } from './estateLayout.ts';
import { folderComplex } from './folderComplex.ts';
import { geometryBytes } from './loadBuilding.testHelper.ts';
import { staticDetails } from './staticDetails.ts';
import { streetKit } from './streetKit.ts';
import { batch, dispose, v } from './models.ts';
import { springHills } from './springLandscape.ts';
import { promenade, springBridge } from './springRiver.ts';
import { river } from './springRoutes.ts';
import { creeksBetween, creekWater } from './streetCreeks.ts';
import { avenueX } from './streetDistance.ts';
import { streetWalking } from './streetWalking.ts';

it('walks across the mounted creek deck and dry banks and rejects the submerged bed after a tile reload', () => {
  const scene = new T.Scene();
  const paving = new T.MeshBasicMaterial();
  const streets = coastalStreets(scene, 17, paving);
  const walking = streetWalking(scene);
  try {
    const sites = districtPlaces([{ id: 'neighbour', label: 'Neighbour', group: 'Team' }]);
    const { lane } = sites[0]!;
    const z = creeksBetween(lane - laneSpacing, lane)[0]!;
    streets.update(sites, []);
    const focus = (at: number) => {
      if (streets.focus(v(avenueX(at), streetHeight(at), at), '')) walking.invalidate();
    };
    for (const direction of [1, -1]) {
      focus(z);
      const start = z - direction * 4;
      let pose = walking.start(v(avenueX(start), streetHeight(start), start), direction > 0 ? Math.PI : 0)!;
      expect(pose).toBeDefined();
      for (let step = 0; step < 40; step++) {
        const target = pose.z + direction * .24;
        const bearing = Math.atan2(avenueX(target) - pose.x, pose.z - target);
        pose = walking.step({ ...pose, bearing }, 1, 0, .1)!;
        expect(pose.y).toBeCloseTo(streetHeight(pose.z), 3);
      }
      expect((pose.z - z) * direction).toBeGreaterThan(4);
      expect(walking.start(v(avenueX(z) - 6, creekWater(z) - .35, z), 0)).toBeUndefined();
      focus(0);
      expect(walking.start(v(avenueX(z), streetHeight(z), z), 0)).toBeUndefined();
    }
  } finally {
    streets.release();
    dispose(scene);
    paving.dispose();
  }
});

it('supports an off-road turn on the promenade and stops at each transformed instance', () => {
  const scene = new T.Scene();
  const paving = new T.MeshBasicMaterial();
  const town = new T.Group();
  scene.add(town);
  promenade(town, 13, paving);
  springBridge(town, 13);
  const walls = new T.InstancedMesh(new T.BoxGeometry(.12, 2, 3), paving, 12);
  walls.position.set(-1, 1, 1);
  walls.setMatrixAt(0, new T.Matrix4().makeTranslation(-2, 0, 0));
  walls.setMatrixAt(1, new T.Matrix4().makeTranslation(2, 0, 0));
  for (let i = 2; i < 12; ++i) walls.setMatrixAt(i, new T.Matrix4().makeTranslation(50 + i, 0, 0));
  walls.setColorAt(0, new T.Color());
  town.add(walls);
  staticDetails(town);
  walls.count = 0;
  const actor = new T.Mesh(new T.BoxGeometry(1, 2, 1), paving);
  actor.name = 'actor';
  actor.position.copy(walls.position);
  town.add(actor);
  const walking = streetWalking(scene);
  try {
    for (const direction of [1, -1]) {
      let pose = walking.start(v(-1, 0, 1), direction * Math.PI / 2)!;
      expect(pose).toBeDefined();
      for (let step = 0; step < 20; step++) pose = walking.step(pose, 1, 0, .1)!;
      expect((pose.x + 1) * direction).toBeGreaterThan(1.5);
      expect((pose.x + 1) * direction).toBeLessThan(1.9);
    }
    expect(walking.start(v(0, 0, 0), 0)).toBeDefined();
    expect(walking.start(v(6, river.water, 0), 0)).toBeUndefined();
  } finally {
    dispose(scene);
    paving.dispose();
  }
});

it('starts Free walk at the square and a mounted folder inside the batched hillside rings', async () => {
  const bytes = await geometryBytes('streets');
  const scene = new T.Scene(), town = new T.Group();
  const paving = new T.MeshBasicMaterial();
  scene.add(town);
  promenade(town, 13, paving);
  springHills(town, 13);
  batch(town, 12);
  staticDetails(town);
  vi.stubGlobal('fetch', async () => new Response(bytes));
  const kit = streetKit();
  try {
    expect(await kit.load()).toBeDefined();
    const streets = coastalStreets(scene, 13, paving, undefined, kit);
    try {
      const walking = streetWalking(scene);
      const parcel = districtPlan(['src/library.ts']).get('src')!;
      const entries = [{ path: 'src', folder: true, files: 1, extension: '', changed: 0, parcel }];
      const sites = districtPlaces([], { checkoutId: 'home', total: 1, entries, largest: [] });
      const site = sites[0]!;
      streets.update(sites, []);
      const square = v(0, 0, 0);
      streets.focus(square, 'hall');
      const start = walking.start(square, 0);
      expect(start, 'square').toBeDefined();
      expect(walking.step(start!, 1, 0, .1)?.z).toBeCloseTo(-.24);
      expect(walking.start(v(-8.5, 0, 4.5), Math.PI / 4)).toBeDefined();
      const gate = v(site.x, site.y, site.z);
      streets.focus(gate, site.key);
      walking.invalidate();
      expect(streets.civic(site.key)).toBeDefined();
      const door = walking.start(gate, site.side > 0 ? Math.PI : 0);
      expect(door, 'folder').toBeDefined();
      const back = walking.step(door!, -1, 0, .1)!;
      expect(back.z).toBeCloseTo(site.z - site.side * .24);
      expect(walking.step(back, 1, 0, .1)?.z).toBeCloseTo(site.z);
    } finally {
      streets.release();
    }
  } finally {
    vi.unstubAllGlobals();
    kit.close();
    dispose(scene);
  }
});

it('blocks a hillside face across a raised ramp but leaves its off-axis corners clear', () => {
  const scene = new T.Scene(), town = new T.Group();
  const paving = new T.MeshBasicMaterial();
  scene.add(town);
  springHills(town, 13);
  batch(town, 12);
  const streets = coastalStreets(scene, 13, paving);
  const walking = streetWalking(scene);
  try {
    const path = 'src/app/library.ts';
    const parcel = districtPlan([path]).get(path)!;
    const entries = [{ path, folder: false, files: 1, extension: '.ts', changed: 0, parcel }];
    const sites = districtPlaces([], { checkoutId: 'home', total: 1, entries, largest: [] });
    const site = sites[0]!;
    const x = avenueX(site.lane) - 2;
    const center = v(x, laneFloor(x, site.lane, laneLift(site)), site.lane);
    streets.update(sites, []);
    streets.focus(center, '');
    expect(walking.start(center, 0)).toBeDefined();
    // One oblique facet crosses the real ramp. Both probes lie inside its
    // bounding box, but only the centre touches the slope.
    const facet = new T.BufferGeometry().setFromPoints([v(-1, 0, 0), v(1, 0, 0), v(0, 2, .2)]);
    facet.name = 'hillside';
    const hill = new T.InstancedMesh(facet, new T.MeshBasicMaterial(), 1);
    hill.setMatrixAt(0, new T.Matrix4().makeRotationY(-Math.PI / 4).setPosition(center));
    scene.add(hill);
    walking.invalidate();
    expect(walking.start(center, 0)).toBeUndefined();
    const corner = center.clone().add(v(.45, 0, -.45));
    expect(walking.start(corner, 0)).toBeDefined();
    hill.visible = false;
    walking.invalidate();
    expect(walking.start(center, 0)).toBeDefined();
  } finally {
    streets.release();
    dispose(scene);
    paving.dispose();
  }
});

it('walks up the marked garden and podium treads of a transformed folder', () => {
  const scene = new T.Scene();
  const lot = new T.Group();
  scene.add(lot);
  const landmark = folderLandmark({ path: 'src', folder: true, files: 4146, extension: '.ts', changed: 0 });
  folderComplex(lot, landmark, 42);
  lot.position.set(5, 1, -3);
  lot.rotation.y = Math.PI;
  const walking = streetWalking(scene);
  try {
    let pose = walking.start(v(5, 1.1, -5.56), Math.PI)!;
    expect(pose.y).toBeCloseTo(1.1);
    for (let step = 0; step < 18; ++step) pose = walking.step(pose, 1, 0, .025)!;
    expect(pose.z).toBeGreaterThan(-4.94);
    expect(pose.y).toBeGreaterThan(1.1);
    expect(pose.z).toBeLessThan(-4.6);
  } finally {
    dispose(scene);
  }
});

it('reaches both sides of all six mounted street models and stops outside their walls', async () => {
  const paths = ['worker.ts', 'crates', 'docs', 'project.toml', 'tests', 'app.tsx']
    .flatMap(name => ['a/' + name, 'b/' + name]);
  const plan = districtPlan(paths.map(path => path.includes('.') ? path : path + '/index.ts'));
  const entries = paths.map(path => ({
    path, folder: !path.includes('.'), files: 1, extension: '', changed: 0, parcel: plan.get(path)!,
  }));
  const sites = districtPlaces([], { checkoutId: 'root', total: entries.length, entries, largest: [] });
  for (const style of ['mill', 'forge', 'library', 'cottage', 'observatory', 'glasshouse']) {
    expect(sites.filter(site => streetStyle(site) === style).map(site => site.side).sort(), style).toEqual([-1, 1]);
  }
  const bytes = await geometryBytes('streets');
  vi.stubGlobal('fetch', async () => new Response(bytes));
  const kit = streetKit();
  const scene = new T.Scene();
  const paving = new T.MeshBasicMaterial();
  try {
    expect(await kit.load()).toBeDefined();
    const streets = coastalStreets(scene, 17, paving, undefined, kit);
    const walking = streetWalking(scene);
    try {
      streets.update(sites, []);
      for (const site of sites) {
        const gate = v(site.x, site.y, site.z);
        if (streets.focus(gate, site.key)) walking.invalidate();
        const house = streets.building(site.key)!;
        expect(house.getObjectByName(streetStyle(site))).toBeDefined();
        expect(house.getObjectByName('directory-sign-' + site.key)).toBeDefined();
        expect(!!streets.civic(site.key)).toBe(site.entry!.folder);
        expect(!!streets.fittings(site.key, site.entry!.path)).toBe(!site.entry!.folder);
        let pose = walking.start(v(site.x, site.y, site.z - site.side * 1.92), site.side > 0 ? Math.PI : 0)!;
        expect(pose, site.label).toBeDefined();
        for (let i = 0; i < 8; ++i) pose = walking.step(pose, 1, 0, .1)!;
        expect(pose.z, site.label).toBeCloseTo(gate.z);
        expect(pose.y, site.label).toBeCloseTo(gate.y, 1);
        for (let i = 0; i < 8; ++i) pose = walking.step(pose, 1, 0, .1)!;
        expect((pose.z - gate.z) * site.side, site.label).toBeLessThan(1.07);
      }
    } finally {
      streets.release();
    }
  } finally {
    vi.unstubAllGlobals();
    kit.close();
    dispose(scene);
    paving.dispose();
  }
});
