import * as T from 'three';
import { expect, it } from 'vitest';
import { avenueX } from './streetDistance.ts';
import { addresses, coastalRoute } from './coastalRoutes.ts';
import { districtPlaces, districtRoute } from './coastalDistrict.ts';
import { batch, dispose, v, walkableLayer } from './models.ts';
import { springGarden } from './springGarden.ts';
import { creekWater, creeksBetween } from './streetCreeks.ts';
import { promenade } from './springRiver.ts';
import { streetTerrain } from './streetTerrain.ts';

function bounds(group: T.Object3D) {
  group.updateWorldMatrix(true, true);
  const parts: T.Box3[] = [];
  const instance = new T.Matrix4();
  group.traverse(mesh => {
    if (!(mesh instanceof T.Mesh)) return;
    if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
    const box = mesh.geometry.boundingBox!;
    if (mesh instanceof T.InstancedMesh) {
      for (let i = 0; i < mesh.count; i++) {
        mesh.getMatrixAt(i, instance);
        parts.push(box.clone().applyMatrix4(instance.premultiply(mesh.matrixWorld)));
      }
    } else parts.push(box.clone().applyMatrix4(mesh.matrixWorld));
  });
  return parts;
}

function standingRoom(at: T.Vector3) {
  const room = new T.Box3();
  room.min.copy(at).add(v(-.38, .035, -.38));
  room.max.copy(at).add(v(.38, 1.95, .38));
  return room;
}

it('keeps the shipped coastal groves and shingle off both approaches to its civic destinations', () => {
  const scene = new T.Group();
  springGarden(scene, 17);
  const grove = scene.getObjectByName('quay-groves')!;
  const bank = scene.getObjectByName('riverbank-shingle')!;
  const stonework = new T.Group();
  promenade(stonework, 17, new T.MeshBasicMaterial());
  stonework.updateMatrixWorld(true);
  const down = new T.Raycaster(v(), v(0, -1, 0));
  down.layers.set(walkableLayer);
  for (const [x, z] of [[-23.3, -7.4], [-23.9, -2.4]] as const) {
    down.ray.origin.set(x, .2, z);
    expect(down.intersectObject(stonework)).toHaveLength(0);
  }
  for (const tree of grove.children) {
    const radius = .59 * tree.scale.x;
    for (const [x, z] of [[0, 0], [-1, 0], [1, 0], [0, -1], [0, 1]] as const) {
      down.ray.origin.copy(tree.position).add(v(x * radius, .2, z * radius));
      const contact = down.intersectObject(stonework)[0];
      expect(contact, tree.position.toArray().join(', ')).toBeDefined();
      expect(contact!.point.y).toBeCloseTo(tree.position.y, 1);
    }
  }
  for (const root of [grove, bank]) batch(root);
  const scenery = [...bounds(grove), ...bounds(bank)];
  expect(scenery.length).toBeGreaterThan(100);
  for (const address of addresses) {
    const road = coastalRoute(address);
    for (const side of [-.025, 0, .025]) for (let i = 0; i <= 100; i++) {
      const at = road.position({ path: address, distance: i / 100 * road.length, side, facing: 1 }).at;
      expect(scenery.some(part => part.intersectsBox(standingRoom(at))), address + ' step ' + i).toBe(false);
    }
  }
  dispose(stonework);
  dispose(scene);
});

it('grounds distinct seeded groves beyond dense and sparse streets and leaves the creek bridge clear', () => {
  const scene = new T.Scene();
  const paving = new T.MeshBasicMaterial();
  const ground = streetTerrain(scene, 17, paving);
  const entries = Array.from({ length: 13 }, (_, i) => ({
    path: 'repo/file-' + i + '.ts', extension: '.ts', files: 1, changed: 0, folder: false,
    parcel: i === 12 ? 96 : 84 + i,
  }));
  const sites = districtPlaces([], { checkoutId: 'region', total: 97, entries, largest: [] });
  const lanes = new Map<number, number>();
  for (const site of sites) lanes.set(site.lane, Math.min(lanes.get(site.lane) ?? Infinity, site.x));
  const [dense, sparse] = [...lanes.keys()];
  expect(lanes.size).toBe(2);
  const [creek] = creeksBetween(dense!, sparse!);
  expect(creek).toBeDefined();
  const overview = { center: v(0, 0, sparse!), radius: 14 };
  ground.update(sites);
  ground.focus({ x: 0, z: creek! }, overview);
  function planted() {
    const fields = scene.getObjectsByProperty('name', 'street-meadow');
    return fields.map(field => ({
      names: field.children.filter(child => child instanceof T.Group).map(child => child.name),
      parts: bounds(field),
    }));
  }
  const first = planted();
  const names = first.flatMap(field => field.names);
  expect(new Set(names.filter(name => name !== 'creek-edge-planting')).size).toBeGreaterThan(1);
  const scenery = first.flatMap(field => field.parts);
  expect(scenery.length).toBeGreaterThan(100);
  ground.clear();
  ground.update(sites.slice().reverse());
  ground.focus({ x: 0, z: creek! }, overview);
  expect(planted()).toEqual(first);

  for (const site of sites) {
    const road = districtRoute(site);
    for (let i = 0; i <= 100; i++) {
      const at = road.position({ path: site.key, distance: i / 100 * road.length, side: 0, facing: 1 }).at;
      const passage = standingRoom(at);
      expect(scenery.some(part => part.intersectsBox(passage)), site.label + ' step ' + i).toBe(false);
    }
  }
  for (const offset of [-2, 0, 2]) {
    const z = creek! + offset;
    const crossing = standingRoom(v(avenueX(z), creekWater(creek!) + 1.3, z));
    expect(scenery.some(part => part.intersectsBox(crossing))).toBe(false);
  }
  ground.clear();
  paving.dispose();
  expect(scene.children).toHaveLength(0);
});
