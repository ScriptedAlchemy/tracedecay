import * as T from 'three';
import { expect, it, vi } from 'vitest';
import { districtPlaces, laneSpacing, streetStyle } from './coastalDistrict.ts';
import { coastalStreets } from './coastalStreets.ts';
import { creature } from './creatures.ts';
import { functionRoom } from './functionRoom.ts';
import { geometryBytes, loadBuilding } from './loadBuilding.testHelper.ts';
import { dispose, group, v } from './models.ts';
import type { RoomView } from './program.ts';
import { springTraveller } from './springCast.ts';
import { streetKit } from './streetKit.ts';
import { benchSpots, fitRoom, frameRoom } from './streetRooms.ts';

const view: RoomView = {
  definition: {
    id: 'reserve', name: 'reserve', owner: '', kind: 'function', line: 1, endLine: 5, exported: true, limitations: [],
    blocks: [{ id: 'entry', exits: [], operations: [
      { id: 'read', kind: 'read', line: 2, endLine: 2, text: 'seat' },
      { id: 'hold', kind: 'write', line: 3, endLine: 3, text: 'seat.held = true' },
      { id: 'done', kind: 'return', line: 4, endLine: 4, text: 'return seat' },
    ] }],
  },
  block: 0, operation: 1, distance: 0,
};

// Probe the nearest drawn surface, including the enclosing street, soil, player
// and Blender model. Picking only generated benches would see through walls.
function firstSurface(scene: T.Scene, root: T.Group, distance: number, width: number, height: number) {
  const camera = new T.PerspectiveCamera(50, width / height, .055, 145);
  frameRoom(camera, { ...view, distance }, root, width, height);
  const press = root.localToWorld(v(0, 1.32, -1.12));
  const point = press.clone().project(camera);
  expect(Math.max(Math.abs(point.x), Math.abs(point.y), Math.abs(point.z))).toBeLessThan(1);
  const ray = new T.Raycaster();
  ray.setFromCamera(new T.Vector2(point.x, point.y), camera);
  const cosine = ray.ray.direction.dot(camera.getWorldDirection(v()));
  ray.near = camera.near / cosine;
  ray.far = Math.min(camera.far / cosine, camera.position.distanceTo(press) + .08);
  return ray.intersectObject(scene).find(({ object, face }) => {
    if (!(object instanceof T.Mesh)) return false;
    for (let part: T.Object3D | null = object; part; part = part.parent) if (!part.visible) return false;
    const material = Array.isArray(object.material) ? object.material[face?.materialIndex ?? 0] : object.material;
    return material?.visible && material.colorWrite && !(material.transparent && !material.opacity);
  })?.object;
}

it.each([0, 1, 5, 1_000_000])('keeps every press visible and its cellar beneath street page %i', async page => {
  const [bytes, shell] = await Promise.all([geometryBytes('streets'), loadBuilding('workshop')]);
  vi.stubGlobal('fetch', async () => new Response(bytes));
  const kit = streetKit();
  await kit.load();
  const scene = new T.Scene(), paving = new T.MeshBasicMaterial();
  const street = coastalStreets(scene, 17, paving, undefined, kit);
  const player = springTraveller(group(scene));
  const editors = benchSpots(view).map((_, i) => creature(i, i).root);
  scene.add(...editors);
  const root = new T.Group();
  functionRoom(root, view.definition, view.block, undefined, view.operation);
  const press = root.children.find(node => node.userData.operationId === 'hold')!;
  const entries = ['worker.ts', 'lib.rs', 'app.tsx', 'config.json', 'main.test.ts', 'README.md']
    .flatMap(name => ['east/' + name, 'west/' + name])
    .map(path => ({ path, folder: false, changed: 1, files: 1, extension: '' }));
  try {
    const offset = page * entries.length;
    const sites = districtPlaces([], { checkoutId: 'home', entries, total: offset + entries.length, largest: [] }, offset);
    // A file stands in one of five buildings. The sixth, the cottage, is an agent's home.
    expect(new Set(sites.map(site => streetStyle(site) + site.side)).size).toBe(10);
    street.update(sites, []);
    street.focus(v(-15, 0, sites[0]!.lane), '');
    scene.updateMatrixWorld(true);
    const ground: T.Mesh[] = [];
    scene.traverseVisible(node => {
      if (!(node instanceof T.Mesh)) return;
      // Let Three reject distant hillside triangles before testing each face.
      if (!node.geometry.boundingBox) node.geometry.computeBoundingBox();
      if (node.geometry instanceof T.BoxGeometry && node.geometry.parameters.depth === laneSpacing) ground.push(node);
    });
    expect(ground.length).toBeGreaterThan(0);
    const hills = scene.getObjectsByProperty('name', 'street-hillside');
    expect(hills.length).toBeGreaterThan(0);
    // The first curved terrace extends beyond the hillside's straight edge.
    const start = Math.min(...hills.map(part => new T.Box3().setFromObject(part).min.z));
    for (const site of sites) {
      const anchor = street.fittings(site.key, site.entry!.path)!;
      const building = anchor.parent!.getObjectByName(streetStyle(site))!;
      anchor.add(root, shell);
      fitRoom(root, false);
      fitRoom(shell, false);
      anchor.updateWorldMatrix(true, true);
      const cellar = new T.Box3().setFromObject(shell).expandByObject(root);
      const plot = new T.Box3().setFromObject(building);
      expect(cellar.max.y).toBeLessThan(plot.min.y);
      for (const x of [cellar.min.x, cellar.max.x]) for (const z of [cellar.min.z, cellar.max.z]) {
        expect(x).toBeGreaterThan(plot.min.x);
        expect(x).toBeLessThan(plot.max.x);
        expect(z).toBeGreaterThan(plot.min.z);
        expect(z).toBeLessThan(plot.max.z);
        // Test the deformed terrace triangles at the footprint corners.
        const down = new T.Raycaster(v(x, site.y + 1, z), v(0, -1, 0));
        const up = new T.Raycaster(v(x, -2, z), v(0, 1, 0));
        expect(down.intersectObjects(ground)[0]?.point.y).toBeGreaterThan(cellar.max.y);
        expect(up.intersectObjects(ground)[0]?.point.y).toBeLessThan(cellar.min.y);
        if (z >= start) expect(down.intersectObjects(hills)[0]?.point.y).toBeGreaterThan(cellar.max.y);
      }
      function position(distance: number) {
        player.actor.scale.setScalar(root.scale.x);
        player.actor.position.copy(root.localToWorld(v(-.67, 0, 3 - distance)));
        player.actor.rotation.y = anchor.parent!.rotation.y + Math.PI;
        player.step(distance * 5, () => player.actor.position.y);
        player.actor.updateWorldMatrix(true, true);
        const spots = benchSpots({ ...view, distance });
        for (const [i, { x, z, turn }] of spots.entries()) {
          const editor = editors[i]!;
          editor.scale.setScalar(.32 * root.scale.x);
          editor.position.copy(root.localToWorld(v(x, 0, z)));
          editor.rotation.y = anchor.parent!.rotation.y + turn;
          editor.updateWorldMatrix(true, true);
          for (const next of spots.slice(i + 1)) expect(Math.hypot(next.x - x, next.z - z)).toBeGreaterThan(.5);
        }
      }
      for (const distance of [0, 1, 2, 3]) {
        position(distance);
        for (const [w, h] of [[1430, 900], [390, 844]] as const) {
          const hit = firstSurface(scene, root, distance, w, h);
          expect(hit && press.getObjectById(hit.id) !== undefined,
            [site.label, distance, w, hit?.name, hit?.parent?.name].join(' / ')).toBe(true);
        }
      }
      if (site === sites[0] && !offset) {
        // Negative control: the former street-level mount projected the bench
        // onto the screen but its mill wall was closer than the machinery.
        for (const part of [shell, root]) part.position.set(0, .085, -.23);
        anchor.updateWorldMatrix(true, true);
        position(0);
        const wall = firstSurface(scene, root, 0, 1430, 900);
        expect(wall?.parent?.name).toBe('mill_studies');
      }
      anchor.remove(root, shell);
    }
  } finally {
    dispose(root);
    dispose(shell);
    street.release();
    kit.close();
    dispose(scene);
    paving.dispose();
    vi.unstubAllGlobals();
  }
}, 15_000);
