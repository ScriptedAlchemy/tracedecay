import * as T from 'three';
import { afterEach, expect, it, vi } from 'vitest';
import { districtPlaces, districtRoute, surveySize, withoutGlimpses, type DistrictSite } from './coastalDistrict.ts';
import { frameRoute } from './coastalScene.ts';
import { coastalStreets } from './coastalStreets.ts';
import { avenueX } from './streetDistance.ts';
import { landTable } from './landTable.testHelper.ts';
import { geometryBytes } from './loadBuilding.testHelper.ts';
import { dispose, v } from './models.ts';
import { neighbourhoodGate } from './neighbourhoodGate.ts';
import { streetKit } from './streetKit.ts';
import { streetWalking } from './streetWalking.ts';
import { surveyPages } from './surveyPage.testHelper.ts';
import { streetDoors, walkCourse } from './threadTravel.ts';
import { landShape } from './worldPlan.ts';

const files = (folder: string, count: number) => Array.from({ length: count }, (_, i) => `${folder}/f${i}.ts`);
const paths = ['README.md', 'package.json', ...files('src/main/java/com/example', 5), ...files('src/main/java/com/example/util', 3),
  'packages/api/package.json', ...files('packages/api/src', 30), 'packages/web/package.json', ...files('packages/web/src', 30), ...files('docs', 4)];
const { plan, page } = surveyPages('app', paths), table = landTable(['app'], 200);
const streets = (...directories: string[]) => withoutGlimpses(directories.flatMap(directory => {
  const pages: DistrictSite[] = [];
  for (let offset = 0, total = 1; offset < total; offset += surveySize) {
    const survey = page(directory, offset);
    total = survey.total;
    pages.push(...districtPlaces([], survey, offset, [], table, 'app'));
  }
  return pages;
}));
const named = (sites: readonly DistrictSite[], path: string) => sites.find(site => site.entry?.path === path)!;

afterEach(() => vi.unstubAllGlobals());

it('gives files buildings and folders gates, on every page that shows them', () => {
  const all = streets(...[...plan.streets.keys()].map(prefix => prefix.slice(0, -1)));
  expect(all.filter(site => !site.gateway).map(site => site.entry!.path).sort()).toEqual([...paths].sort());
  const gates = all.filter(site => site.gateway);
  expect(gates.every(site => !site.gateway!.glimpse)).toBe(true);
  expect(gates.map(site => site.entry!.path).sort()).toEqual(['', 'docs', 'packages/api', 'packages/api/src', 'packages/web', 'packages/web/src',
    'src/main/java/com/example', 'src/main/java/com/example/util']);
  // The root page alone already knows where its folders begin.
  const root = streets('');
  expect(named(root, 'docs')).toMatchObject({ gateway: { glimpse: true }, entry: { files: 4 } });
  for (const site of root) if (site.gateway?.glimpse) expect([site.x, site.z]).toEqual([named(all, site.entry!.path).x, named(all, site.entry!.path).z]);
});

it('leads the arrow keys through the gate, then the folder’s files, then its subfolders', () => {
  const all = streets(...[...plan.streets.keys()].map(prefix => prefix.slice(0, -1)));
  const doors = streetDoors(all.map(districtRoute)), byKey = new Map(all.map(site => [site.key, site.entry!.path]));
  const walk: string[] = [];
  for (let key: string | undefined = [...doors].find(([, { previous }]) => !previous)![0]; key; key = doors.get(key)!.next) walk.push(byKey.get(key)!);
  expect(walk).toHaveLength(all.length);
  expect(walk[0]).toBe('');
  const at = (path: string) => walk.indexOf(path);
  expect(walk.slice(at('src/main/java/com/example'), at('src/main/java/com/example/util') + 4).map(path => path.replace(/f\d\.ts$/, 'f')))
    .toEqual(['src/main/java/com/example', ...Array(5).fill('src/main/java/com/example/f'),
      'src/main/java/com/example/util', ...Array(3).fill('src/main/java/com/example/util/f')]);
  // A gate seen from afar never takes the next step away from a street that is still loading.
  const early = streetDoors(streets('').map(districtRoute));
  expect([...early.keys()].map(key => byKey.get(key)).sort()).toEqual(['', 'README.md', 'package.json']);
});

it('leaves the road, the walker and the camera clear under every gate, both ways', async () => {
  const bytes = await geometryBytes('streets');
  vi.stubGlobal('fetch', async () => new Response(bytes));
  const sites = streets('', 'docs', 'packages/api', 'packages/api/src', 'src/main/java/com/example');
  const scene = new T.Scene(), kit = streetKit(), paving = new T.MeshBasicMaterial();
  await kit.load();
  const street = coastalStreets(scene, 17, paving, undefined, kit);
  const camera = new T.PerspectiveCamera(50, 1.6, .055, 145), ray = new T.Raycaster();
  try {
    street.update(sites, [], landShape(table, new Map([['app', plan.hills]])));
    for (const path of ['docs', 'packages/api', 'packages/api/src', 'src/main/java/com/example']) {
      const gate = named(sites, path), road = districtRoute(gate);
      const beyond = sites.find(site => site.lane === gate.lane && !site.gateway && site.entry!.path.startsWith(path + '/'))!;
      const onward = districtRoute(beyond);
      street.focus(v(gate.x, gate.y, gate.z), beyond.key);
      scene.updateMatrixWorld(true);
      const model = scene.getObjectByName(gate.key)!, parts: T.Box3[] = [];
      expect(street.building(gate.key)).toBe(model);
      model.traverse(part => {
        if (!(part instanceof T.Mesh)) return;
        part.geometry.computeBoundingBox();
        for (let i = 0; i < (part instanceof T.InstancedMesh ? part.count : 1); i++) {
          const matrix = new T.Matrix4();
          if (part instanceof T.InstancedMesh) part.getMatrixAt(i, matrix);
          parts.push(part.geometry.boundingBox!.clone().applyMatrix4(matrix.premultiply(part.matrixWorld)));
        }
      });
      expect(parts.length).toBeGreaterThan(20);
      for (const direction of [1, -1]) for (let d = -2; d <= 5; d += .25) {
        const pose = { path: beyond.key, distance: (road.length * 16 + d) / 16, side: 0, facing: direction as 1 | -1 };
        const { at } = onward.position(pose);
        // Nothing of the gate reaches into the walker, who is just over a metre tall and half a metre wide.
        const body = new T.Box3(v(at.x - .3, at.y + .1, at.z - .3), v(at.x + .3, at.y + 1.6, at.z + .3));
        expect(parts.filter(part => part.intersectsBox(body)).map(part => part.min.toArray()), path + ' ' + d).toEqual([]);
        frameRoute(camera, onward, pose);
        const eye = at.clone().add(v(0, 1.04, 0));
        ray.ray.origin.copy(camera.position);
        ray.far = ray.ray.direction.subVectors(eye, camera.position).length();
        ray.ray.direction.normalize();
        expect(ray.intersectObject(model, true)[0]?.point.toArray(), `${path} ${d} hides the walker`).toBeUndefined();
      }
      // At the stop the name over the arch is in the picture, on a wide panel and on a phone.
      const stop = { path: gate.key, distance: road.length, side: 0, facing: 1 as const };
      const board = v(gate.x - 1.15, gate.y + 4.1, gate.z);
      for (const aspect of [1.6, .5]) {
        camera.aspect = aspect;
        frameRoute(camera, road, stop);
        camera.updateMatrixWorld();
        const seen = board.clone().project(camera);
        expect(Math.abs(seen.x), path).toBeLessThan(.5);
        // On a phone the buttons take the top quarter of the picture.
        expect(seen.y, path + ' ' + aspect).toBeLessThan(aspect < 1 ? .4 : .86);
        expect(seen.z).toBeLessThan(1);
        // The panel covers the left of the picture, so signposts stand on the right.
        const post = model.getObjectByName('fingerpost');
        expect(!!post, path).toBe(gate.gateway!.ways.length > 0);
        if (post) expect(post.getWorldPosition(v()).project(camera).x, path).toBeGreaterThan(.3);
      }
      camera.aspect = 1.6;
      // On free foot the walker passes under the arch without being stopped at its card.
      const foot = streetWalking(scene);
      street.focus(v(gate.x, gate.y, gate.z), gate.key);
      let step = foot.start(v(gate.x, gate.y, gate.z), -Math.PI / 2)!;
      for (let i = 0; i < 14; i++) step = foot.step(step, 1, 0, .1)!;
      expect(gate.x - step.x, path).toBeGreaterThan(3);
      expect(gate.x).toBeLessThan(avenueX(gate.lane) + 72 * 9);
    }
  } finally {
    street.release();
    kit.close();
    dispose(scene);
  }
}, 15_000);

it('keeps every signpost arm in the picture, whichever way its subfolder lies', () => {
  const gate = named(streets('', 'docs'), 'docs'), road = districtRoute(gate);
  const camera = new T.PerspectiveCamera(50, 1.6, .055, 145);
  frameRoute(camera, road, { path: gate.key, distance: road.length, side: 0, facing: 1 });
  camera.updateMatrixWorld();
  for (let turn = 0; turn < 16; turn++) {
    const angle = turn * Math.PI / 8, root = new T.Group();
    root.position.set(gate.x, gate.y, gate.z);
    const way = { path: 'docs/guide', key: '', entrance: { path: 'docs/guide', row: 9 }, x: gate.x + 30 * Math.sin(angle), z: gate.z + 30 * Math.cos(angle) };
    neighbourhoodGate(root, { ...gate, gateway: { ...gate.gateway!, ways: [way] } }, 'docs', 17);
    root.updateMatrixWorld(true);
    let edge = 0;
    root.getObjectByName('fingerpost')!.traverse(part => {
      if (!(part instanceof T.Mesh)) return;
      const at = part.geometry.getAttribute('position');
      for (let i = 0; i < at.count; i++) edge = Math.max(edge, v().fromBufferAttribute(at, i).applyMatrix4(part.matrixWorld).project(camera).x);
    });
    expect(edge, String(turn)).toBeLessThan(1);
    dispose(root);
  }
});

it('walks from any file to a gate and on to a file inside it', () => {
  const sites = streets('', 'docs', 'packages/api/src');
  const roads = sites.map(districtRoute), start = named(sites, 'docs/f0.ts'), gate = named(sites, 'packages/api/src');
  const from = districtRoute(start);
  const course = walkCourse({ path: start.key, distance: from.length, side: 0, facing: 1 }, roads, { to: gate.key })!;
  expect(course(Infinity).pose.path).toBe(gate.key);
  const on = walkCourse(course(Infinity).pose, roads, { to: named(sites, 'packages/api/src/f3.ts').key })!;
  expect(on(Infinity).done).toBe(true);
});
