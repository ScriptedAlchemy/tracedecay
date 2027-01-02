import { Box3, PerspectiveCamera, Group, InstancedMesh, Matrix4, Mesh, MeshBasicMaterial, Raycaster, Triangle, type Vector3 } from 'three';
import { coastalHarbor } from './coastalHarbor.ts';
import { boatDesign, boatDesigns } from './crafts.ts';
import { squadHash } from '../layout.ts';
import { expect, it } from 'vitest';
import { doorstepFile, streetResidents } from './coast.ts';
import { addresses, coastalCamera, coastalRoute } from './coastalRoutes.ts';
import { currentHomes } from './history.ts';
import { batch, dispose, group, v } from './models.ts';
import type { Resident } from './residents.ts';
import { frameWalk, districtPlaces, districtRoute, surveySize } from './coastalDistrict.ts';
import { walkCourse } from './threadTravel.ts';
import { springGarden } from './springGarden.ts';
import { springFalls } from './springFalls.ts';
import { loadingDock, springPier } from './springPier.ts';
import { canal, hallStairs, quayWalls, springBridge, upperSteps } from './springRiver.ts';
import { bank, bridgeSteps, deck, landing, plunge, river, stairs, terrace, summit } from './springRoutes.ts';
import { advance, type WalkPose } from './walkRoad.ts';

it('walks from the shared square to every doorstep and back without crossing open water', () => {
  for (const key of addresses) {
    const road = coastalRoute(key);
    let pose: WalkPose = { path: key, side: 0, distance: 0, facing: 1 };
    for (const direction of [1, -1]) {
      for (let i = 0; i < Math.ceil(road.length * 60 / 0.235) + 1; i++) {
        const next = advance(road, pose, direction, 0, 1 / 60);
        if (pose === next) break;
        const { at } = road.position(next);
        expect(at.distanceTo(road.position(pose).at)).toBeLessThan(0.2);
        if (at.x > bank(at.z) && at.x < river.right) {
          if (key === 'dock' && at.z > 0) {
            expect(at.x).toBeGreaterThan(landing.edge);
            expect(Math.abs(at.z - landing.center)).toBeLessThan(landing.half);
          } else if (key === 'pier') expect(Math.abs(at.z + 5.7)).toBeLessThan(0.25);
          else expect(Math.abs(at.z - river.crossing)).toBeLessThan(river.width / 2);
        }
        pose = next;
      }
      expect(pose.distance).toBe(direction > 0 ? road.length : 0);
    }
    expect(road.position(pose).at).toEqual(v());
  }
});

it('keeps feet on the actual masonry arch, hall steps and timber wharf', () => {
  const town = new Group();
  const paving = new MeshBasicMaterial();
  hallStairs(town, () => '#eadac4', paving);
  upperSteps(town, 17, paving);
  springBridge(town, 17);
  springPier(group(town, bank(-5.7), 0, -5.7), 17);
  // Walk the same spatially batched geometry as the playable district.
  batch(town, 12);
  town.updateMatrixWorld();
  const ray = new Raycaster();
  for (const key of ['hall', 'pier', 'observatory', 'mill', 'forge'] as const) {
    const road = coastalRoute(key);
    const surfaces = new Set<number>();
    for (const side of key === 'mill' ? [-.02, 0, .02] : [0]) for (let i = 0; i <= 250; i++) {
      const distance = road.length * i / 250;
      const { at } = road.position({ path: key, side, distance, facing: 1 });
      if (key === 'mill' ? distance * 16 < 6.2 : key === 'hall' || key === 'forge' ? -at.z < stairs.first : key === 'pier' ? at.x <= bank(-5.7) :
        distance < road.near || distance > road.far) continue;
      ray.set(at.clone().add(v(0, 0.2, 0)), v(0, -1, 0));
      const hit = ray.intersectObject(town)[0];
      expect(hit, key + ' ' + i).toBeDefined();
      expect(Math.abs(hit!.point.y - at.y), key + ' ' + i + ' side ' + side).toBeLessThan(0.035);
      surfaces.add(at.y);
    }
    if (key === 'forge' || key === 'mill') expect(Math.max(...surfaces)).toBeCloseTo(summit);
    if (key === 'hall') expect(Math.max(...surfaces)).toBeCloseTo(terrace);
    expect(surfaces.size).toBeGreaterThan(3);
  }
  dispose(town);
});

it('supports both sides of every bridge riser at the walking height after batching', () => {
  const town = new Group();
  springBridge(town, 17);
  batch(town);
  town.updateMatrixWorld();
  const ray = new Raycaster();
  for (let i = 1; i < bridgeSteps.count; i++) {
    for (const offset of [-0.001, 0.001]) {
      const x = river.left + i * bridgeSteps.depth + offset;
      ray.set(v(x, deck(x) + 0.3, river.crossing), v(0, -1, 0));
      const hit = ray.intersectObject(town)[0];
      expect(hit).toBeDefined();
      expect(Math.abs(hit!.point.y - deck(x)), 'riser at ' + x).toBeLessThan(0.035);
    }
  }
  dispose(town);
});

it('keeps waterline shading against both quay faces through the bend', () => {
  const water = canal(false);
  water.updateMatrixWorld();
  const banks = water.geometry.getAttribute('banks');
  const vertices = water.geometry.getAttribute('position');
  const walls = new Group();
  quayWalls(walls, () => '#eadac4');
  walls.updateMatrixWorld();
  const ray = new Raycaster();
  for (let i = 0; i < vertices.count; i += 2) {
    const at = v().fromBufferAttribute(vertices, i).applyMatrix4(water.matrixWorld);
    if (at.z < plunge.z || at.z > 6) continue;
    at.x = (bank(at.z) + river.right) / 2;
    for (const side of [-1, 1]) {
      ray.set(at, v(side, 0, 0));
      const face = ray.intersectObject(walls)[0]!;
      const x = side < 0 ? banks.getX(i) : banks.getY(i);
      expect(Math.abs(face.point.x - x), 'wall at z=' + at.z).toBeLessThan(.15);
    }
  }
  water.geometry.dispose();
  water.dispose();
  dispose(walls);
});

it('lands every waterfall stream in open canal water and leaves the east quay walkable', () => {
  const water = canal();
  water.updateMatrixWorld();
  const ray = new Raycaster();
  const point = v();
  for (const seed of [1, 56, 31337, squadHash('Bramblewick')]) {
    const town = new Group();
    const falls = group(town, plunge.x, river.water, plunge.z);
    springFalls(falls, seed);
    const cliff = falls.getObjectByName('spring-cliff')!;
    const banks = group(town);
    quayWalls(banks, () => '#eadac4');
    batch(cliff);
    batch(banks);
    town.updateMatrixWorld();
    const sheet = falls.getObjectByName('falling-water') as Mesh;
    const positions = sheet.geometry.getAttribute('position');
    let ends = 0;
    for (let i = 0; i < positions.count; i++) {
      if (positions.getY(i) !== 0) continue;
      point.fromBufferAttribute(positions, i).applyMatrix4(sheet.matrixWorld);
      ray.set(v(point.x, 1, point.z), v(0, -1, 0));
      const first = ray.intersectObjects([water, cliff, banks])[0]!;
      expect(first.object === water, 'seed ' + seed + ', outlet ' + i).toBe(true);
      expect(first.point.y).toBeCloseTo(point.y);
      ends++;
    }
    expect(ends).toBe(49);
    dispose(town);
  }
  water.geometry.dispose();
  water.dispose();
  const path = 'falls';
  const road = coastalRoute(path);
  for (const side of [-0.02, 0.02]) {
    const { at } = road.position({ path, distance: road.length, facing: 1, side });
    expect(at.x).toBeGreaterThan(river.right + 0.45);
    expect(at.z).toBeGreaterThan(plunge.z);
    expect(at.z - plunge.z).toBeLessThan(4);
  }
});

function resident(id: string, path: string, branch = 'main'): Resident {
  return { place: 0, requests: 0, active: [], actor: {
    id, threadId: id, name: id, parentId: null, link: 'root', provider: 'test',
    status: 'idle', startedAt: null, endedAt: null, checkout: { id: 'checkout', name: 'Test', branch },
    files: [{ id, path, kind: 'file_change', checkoutId: 'checkout', at: '2026-01-01T00:00:01Z', status: 'completed' }],
  } };
}

it('follows a moved file at the door and drops removed or out-of-scope evidence', () => {
  const a = resident('one', 'src/old.ts');
  const b = resident('two', 'tests/view.test.ts');
  const other = resident('three', 'src/view.ts', 'sibling');
  const moved = (to: string | null) => {
    const home = currentHomes([a.actor], {
      checkoutId: 'checkout', branch: 'main', changes: [{ from: 'src/old.ts', to }],
    }).get('one');
    expect.assert(home);
    return { ...a, home };
  };
  expect(doorstepFile(moved('src/new.ts'))).toBe('src/new.ts');
  expect(doorstepFile(moved(null))).toBeUndefined();
  const street = streetResidents([a, b, other], 'one');
  expect(street.doors.get('observatory')).toEqual([b]);
  expect(street.neighbors).toEqual([b]);
  expect(streetResidents([b, other], 'one').doors.size).toBe(0);
});

it('sails every fully rigged PR design both ways without touching the bridge or its neighbors', () => {
  const stone = new Group();
  springBridge(stone, 17);
  batch(stone);
  const pier = new Group();
  springPier(group(pier, bank(-5.7), 0, -5.7), 17);
  batch(pier);
  const wharf = new Box3().setFromObject(pier, true);
  const dock = new Group();
  loadingDock(dock, 17);
  batch(dock);
  const cargo = new Box3().setFromObject(dock, true);
  const fleet = new Group();
  const port = coastalHarbor(fleet);
  expect(port.sail('missing', 0)).toBe(false);
  const vessel = (id: string, berth: number) =>
    ({ id, berth, label: 'PR #12345', state: 'open' as const, scale: 1.14, wear: 3 as const, layer: 4 });
  for (const design of boatDesigns) {
    const boats = [];
    for (let n = 0; boats.length < 3 && n < 1000; n++) {
      if (boatDesign(squadHash(String(n))) === design) boats.push(vessel(String(n), boats.length));
    }
    expect(boats).toHaveLength(3);
    port.moor(boats);
    for (const [slot, boat] of boats.entries()) {
      const hull = fleet.children[slot]!;
      const fixed = fleet.children.filter(c => c !== hull).map(c => new Box3().setFromObject(c, true));
      const bounds = () => new Box3().setFromObject(hull, true);
      const start = bounds();
      expect(start.min.z).toBeGreaterThan(river.crossing + river.width / 2);
      expect(port.sail(boat.id, 0)).toBe(true);
      expect(port.sail(boats[(slot + 1) % 3]!.id, 1)).toBe(false);
      expect(port.moor(boats)).toBe(false);
      const sweep = new Box3();
      let through = false;
      for (let t = 0; t <= 16000 && port.sailing; t += 125) {
        port.advance(t, false);
        const box = bounds();
        if (box.max.z < river.crossing - river.width / 2) through = true;
        if (box.max.z > river.crossing - 1.3 && box.min.z < river.crossing + 1.3) sweep.union(box);
        if (box.intersectsBox(cargo)) throw Error(design + ' dock at ' + t);
        if (box.intersectsBox(wharf) && intersectsMasonry(pier, box)) throw Error(design + ' pier at ' + t);
        if (fixed.some(other => box.intersectsBox(other))) throw Error(design + ' neighbor at ' + t);
        if (box.min.x < bank(box.min.z) + 0.21 || box.max.x > river.right - 0.21) throw Error(design + ' quay at ' + t);
      }
      expect(through).toBe(true);
      expect(port.sailing).toBe(false);
      expect(bounds().min.distanceTo(start.min)).toBeLessThan(0.001);
      // Sweep even the empty corners around the mast and flag through every course of stone.
      expect(sweep.isEmpty()).toBe(false);
      sweep.min.z = river.crossing - 1.4;
      sweep.max.z = river.crossing + 1.4;
      sweep.max.y += 0.12;
      expect(intersectsMasonry(stone, sweep), design).toBe(false);
    }
    expect(port.sail(boats[0]!.id, 0)).toBe(true);
    port.advance(900, true);
    expect(new Box3().setFromObject(fleet.children[0]!, true).max.z).toBeLessThan(river.crossing - river.width / 2);
    port.advance(1600, true);
    expect(port.sailing).toBe(false);
    port.sail(boats[0]!.id, 0);
    port.moor([]);
    expect(port.sailing).toBe(false);
    expect(new Box3().setFromObject(fleet).isEmpty()).toBe(true);
  }
  dispose(pier);
  dispose(dock);
  dispose(stone);
  dispose(fleet);
});

function intersectsMasonry(stone: Group, box: Box3) {
  const triangle = new Triangle(), world = new Matrix4();
  let hit = false;
  stone.updateWorldMatrix(true, true);
  stone.traverseVisible(part => {
    if (!(part instanceof Mesh) || hit) return;
    const { index, attributes: { position }, drawRange } = part.geometry;
    const end = Math.min(index?.count ?? position.count, drawRange.start + drawRange.count);
    const point = (i: number, p: Vector3) => p.fromBufferAttribute(position, index ? index.getX(i) : i).applyMatrix4(world);
    const copies = part instanceof InstancedMesh ? part.count : 1;
    for (let copy = 0; copy < copies; copy++) {
      if (part instanceof InstancedMesh) {
        part.getMatrixAt(copy, world);
        world.premultiply(part.matrixWorld);
      } else world.copy(part.matrixWorld);
      for (let i = drawRange.start; i + 2 < end; i += 3) {
        point(i, triangle.a);
        point(i + 1, triangle.b);
        point(i + 2, triangle.c);
        if (box.intersectsTriangle(triangle)) { hit = true; return; }
      }
    }
  });
  return hit;
}

it('detects a stone placed across the channel after batching', () => {
  const wall = new Group();
  springBridge(wall, 17);
  batch(wall);
  const passage = new Box3(v(6, 0, -8), v(6.7, 1.4, -7.4));
  expect(intersectsMasonry(wall, passage)).toBe(false);
  wall.position.y = -1;
  expect(intersectsMasonry(wall, passage)).toBe(true);
  dispose(wall);
});

it('gives native and script work separate doors above the guild hall in the same checkout', () => {
  const lead = resident('lead', 'src/main.ts');
  const smith = resident('smith', 'src/lib.rs');
  const miller = resident('miller', 'server/start.js');
  const away = resident('away', 'src/lib.rs', 'other');
  const { doors } = streetResidents([lead, smith, miller, away], 'lead');
  expect(doors.get('forge')).toEqual([smith]);
  expect(doors.get('mill')).toEqual([miller]);
  expect(doors.get('workshop')).toEqual([lead]);
});

it('keeps the sailing hull and its neighbours in place when PR rank and size change', () => {
  const dock = new Group();
  loadingDock(dock, 17);
  batch(dock);
  const cargo = new Box3().setFromObject(dock, true);
  const fleet = new Group();
  const port = coastalHarbor(fleet);
  const boats = ['a', 'b', 'c'].map((id, berth) => ({ id, berth, state: 'open' as const, label: id, scale: 1 }));
  port.moor(boats);
  port.sail('a', 0);
  for (let t = 100; t <= 4200; t += 100) port.advance(t, false);
  const bounds = () => fleet.children.map(child => new Box3().setFromObject(child, true));
  const [sailing, docked] = bounds();
  port.moor([boats[2]!, { ...boats[0]!, scale: 0.7 }, boats[1]!]);
  expect(port.sailing).toBe(true);
  for (const hull of bounds()) expect(hull.intersectsBox(cargo)).toBe(false);
  expect(bounds().slice(0, 2)).toEqual([sailing, docked]);
  for (let t = 4300; t <= 14000; t += 100) port.advance(t, false);
  expect(port.sailing).toBe(false);
  expect(bounds()[0]!.getSize(v()).y).toBeCloseTo(sailing!.getSize(v()).y * 0.7);
  expect(bounds()[1]).toEqual(docked);
  for (const hull of bounds()) expect(hull.intersectsBox(cargo)).toBe(false);
  dispose(dock);
  dispose(fleet);
});

it('plants both boots above the next riser even when paused just before the step', async () => {
  const { springTraveller } = await import('./springCast.ts');
  const scene = new Group();
  const person = springTraveller(scene);
  for (const path of ['hall', 'observatory'] as const) {
    const road = coastalRoute(path);
    const bridge = path === 'observatory';
    const edge = bridge ? river.left : stairs.first;
    person.actor.position.set(bridge ? edge - 0.05 : 0, 0, bridge ? river.crossing : -edge + 0.05);
    person.actor.rotation.y = bridge ? Math.PI / 2 : Math.PI;
    person.step(0, road.floor);
    scene.updateMatrixWorld();
    for (const name of ['left-boot', 'right-boot']) {
      const boot = person.actor.getObjectByName(name)!;
      const bottom = new Box3().setFromObject(boot, true).min.y;
      expect(bottom).toBeCloseTo(bridge ? 0.175 : stairs.height, 3);
    }
  }
  dispose(scene);
});

it('resumes a paused crossing and holds the last pose when motion is disabled', () => {
  const fleet = new Group(), port = coastalHarbor(fleet);
  port.moor([{ id: 'one', berth: 0, state: 'open', label: 'one', scale: 1 }]);
  const boat = fleet.children[0]!;
  const dock = boat.position.clone();
  port.sail('one', 0);
  for (let t = 100; t <= 3500; t += 100) port.advance(t, false);
  const before = boat.position.clone();
  expect(before.distanceTo(dock)).toBeGreaterThan(2);
  port.advance(35000, false);
  expect(boat.position.distanceTo(before)).toBeLessThan(1);
  const held = boat.position.clone();
  port.advance(35016, true);
  port.advance(35400, false);
  expect(boat.position).toEqual(held);
  port.advance(35816, false);
  expect(boat.position).toEqual(dock);
  expect(port.sailing).toBe(false);
  dispose(fleet);
});

it('follows the sloped quay cap and clears the coil after restarting a wharf walk', async () => {
  const road = coastalRoute('pier');
  for (const z of [-5.88, -5.52]) {
    expect(road.floor(bank(z) - 0.20, z)).toBeCloseTo(0.1215, 4);
    expect(road.floor(bank(z) - 0.22, z)).toBe(0);
  }
  const town = new Group();
  springPier(group(town, bank(-5.7), 0, -5.7), squadHash('/audit/wharf-10002'));
  const { springTraveller } = await import('./springCast.ts');
  const walker = springTraveller(town);
  town.updateMatrixWorld();
  const ropes = town.getObjectByName('mooring-rope')!.children.map(part => new Box3().setFromObject(part, true));
  for (const side of [0, 0.006]) {
    const { at, facing } = road.position({ path: 'pier', distance: road.length, side, facing: 1 });
    walker.actor.position.copy(at);
    walker.actor.rotation.y = facing;
    walker.step(1.5 * Math.PI, road.floor);
    town.updateMatrixWorld();
    const boot = new Box3().setFromObject(walker.actor.getObjectByName('left-boot')!, true);
    for (const rope of ropes) expect(boot.intersectsBox(rope)).toBe(false);
  }
  dispose(town);
});

it('keeps the bridge seats flush and connects both banks to the four corner posts', () => {
  const town = new Group();
  quayWalls(town, () => '#eadac4');
  springBridge(town, 17);
  batch(town);
  town.updateMatrixWorld();
  const ray = new Raycaster();
  function top(x: number, z: number) {
    ray.set(v(x, 1, z), v(0, -1, 0));
    return ray.intersectObject(town)[0]!.point.y;
  }
  for (const x of [river.left - 0.02, river.right + 0.02]) {
    expect(Math.abs(top(x, river.crossing))).toBeLessThan(0.01);
    for (const side of [-1, 1]) for (let i = 0; i <= 25; i++) {
      expect(top(x, river.crossing + side * (1.22 + 0.02 * i))).toBeGreaterThan(0.058);
    }
  }
  dispose(town);
});

it('walks from the east promenade through the parapet onto an unbroken loading dock', () => {
  const town = new Group();
  loadingDock(town, 17);
  quayWalls(town, () => '#eadac4');
  batch(town);
  town.updateMatrixWorld();
  const road = coastalRoute('dock');
  const ray = new Raycaster();
  for (const side of [-0.02, 0, 0.02]) {
    for (let i = 0; i <= 80; i++) {
      const distance = road.length - i * 0.003;
      const { at } = road.position({ path: 'dock', distance, side, facing: 1 });
      if (at.x > river.right) continue;
      ray.set(v(at.x, 1.2, at.z), v(0, -1, 0));
      const hit = ray.intersectObject(town)[0]!;
      expect(at.y).toBe(0);
      expect(Math.abs(hit.point.y - at.y)).toBeLessThan(0.015);
    }
  }
  dispose(town);
});

it('keeps all moored vessels in the default overlook on wide and narrow panels', () => {
  const fleet = new Group();
  const port = coastalHarbor(fleet);
  port.moor(['west', 'center', 'east'].map((id, berth) => ({ id, berth, label: 'PR #12345', state: 'open', scale: 1.14 })));
  fleet.updateMatrixWorld();
  for (const aspect of [0.4, 0.6, 1, 1.6, 2.4]) {
    const { x, y, z, angle, pitch, fov } = coastalCamera(v(), 0, aspect, { view: 'overlook', yaw: 0, pitch: 0 });
    const camera = new PerspectiveCamera(fov, aspect, 0.055, 145);
    camera.position.set(x, y, z);
    camera.rotation.set(pitch, -angle, 0, 'YXZ');
    camera.updateMatrixWorld();
    if (aspect >= 1.6) {
      const mill = coastalRoute('mill');
      const gate = mill.position({ path: 'mill', side: 0, distance: mill.length, facing: 1 }).at;
      for (const landmark of [gate, v(), v((river.left + river.right) / 2, 0, river.crossing)]) {
        const p = landmark.project(camera);
        expect(Math.abs(p.x)).toBeLessThan(1);
        expect(Math.abs(p.y)).toBeLessThan(.83);
      }
    }
    for (const boat of fleet.children) {
      const box = new Box3().setFromObject(boat, true);
      for (const a of [box.min, box.max]) for (const b of [box.min, box.max]) for (const c of [box.min, box.max]) {
        const p = v(a.x, b.y, c.z).project(camera);
        expect(Math.abs(p.x)).toBeLessThan(1);
        expect(Math.abs(p.y)).toBeLessThan(0.83);
      }
    }
  }
  dispose(fleet);
});

it.each([17, 116, 9041, 13773])('keeps the tracking camera clear of the garden between hilltop doors and distant streets at seed %i', seed => {
  const garden = new Group();
  springGarden(garden, seed);
  batch(garden, 12);
  garden.updateMatrixWorld(true);
  const camera = new PerspectiveCamera(55, 1.6, .055, 145);
  const ray = new Raycaster();
  const road = districtRoute(districtPlaces([], { checkoutId: 'local', total: 100,
    entries: [{ path: 'app.ts', folder: false, files: 1, changed: 0, extension: '.ts' }], largest: [] }, 32 * surveySize)[0]!);
  const obscured = new Map<string, string>();
  for (const path of ['forge', 'mill', 'library', 'glasshouse', 'observatory', 'cottage'] as const) {
    const city = coastalRoute(path);
    for (const returning of [false, true]) {
      const [from, to] = returning ? [road, city] as const : [city, road] as const;
      const sample = walkCourse({ path: from.path, distance: from.length, facing: 1, side: 0 },
        [city, road], { to: to.path })!;
      for (let t = 0; t <= 10500; t += 25) {
        const { pose, lift } = sample(t);
        if (pose.path !== path || !lift) continue;
        const { at, yaw } = city.position(pose);
        frameWalk(camera, coastalCamera(at, yaw, camera.aspect), at, lift);
        camera.updateMatrixWorld();
        const eye = at.clone().add(v(0, 1, 0));
        ray.ray.origin.copy(camera.position);
        ray.far = ray.ray.direction.subVectors(eye, ray.ray.origin).length();
        ray.ray.direction.normalize();
        ray.near = camera.near;
        const hit = ray.intersectObject(garden)[0];
        if (hit) obscured.set(path + ' ' + Math.round(at.z), hit.point.toArray().map(n => n.toFixed(2)).join(','));
      }
    }
  }
  dispose(garden);
  expect([...obscured]).toEqual([]);
});

it('keeps the walker visible around the mill bend and up both flights', () => {
  const garden = new Group();
  springGarden(garden, 17);
  upperSteps(garden, 17, new MeshBasicMaterial());
  batch(garden, 12);
  garden.updateMatrixWorld(true);
  const road = coastalRoute('mill');
  const ray = new Raycaster();
  const blocked = new Set<number>();
  for (const side of [-.02, 0, .02]) for (let i = 0; i <= 150; i++) {
    const { at, yaw } = road.position({ path: 'mill', side, distance: road.length * i / 150, facing: 1 });
    const { x, y, z } = coastalCamera(at, yaw, 1.6);
    ray.ray.origin.set(x, y, z);
    ray.far = ray.ray.direction.subVectors(at.add(v(0, 1, 0)), ray.ray.origin).length();
    ray.ray.direction.normalize();
    ray.near = .055;
    if (ray.intersectObject(garden).length) blocked.add(i);
  }
  dispose(garden);
  expect([...blocked]).toEqual([]);
});
