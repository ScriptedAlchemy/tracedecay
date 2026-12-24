import * as T from 'three';
import { afterEach, expect, it } from 'vitest';
import { river } from './springRoutes.ts';
import { coastalMap } from './coastalMap.ts';
import { coastalStreets } from './coastalStreets.ts';
import { avenuePitch } from './avenue.ts';
import { streetHeight } from './coastalDistrict.ts';
import { hillBlock } from './hillBlock.testHelper.ts';
import { dispose, group, v, walkableLayer } from './models.ts';

const closing: (() => void)[] = [];
afterEach(() => { for (const close of closing.splice(0)) close(); });

/** The map over real streets and hills, without a renderer. */
function survey(size = { width: 1280, height: 800 }) {
  let wheel: (event: WheelEvent) => void = () => { throw new Error('Missing wheel listener'); };
  const canvas = {
    get clientWidth() { return size.width; }, get clientHeight() { return size.height; }, dataset: {} as DOMStringMap,
    getBoundingClientRect: () => ({ left: 0, top: 0, ...size }), setPointerCapture() {},
    addEventListener: (_type: string, listener: typeof wheel) => { wheel = listener; }, removeEventListener() {},
  } as unknown as HTMLCanvasElement;
  const scene = new T.Scene(), paving = new T.MeshBasicMaterial();
  const streets = coastalStreets(scene, 17, paving);
  const { sites, land } = hillBlock();
  streets.update(sites, [], land);
  const map = coastalMap(canvas, () => {}, () => {}, () => {}, () => {}, () => {});
  map.attach(group(scene), scene);
  map.plan(new Map(sites.map(site => [site.key, { at: v(site.x, site.y, site.z), facing: 0 }])), new Map());
  const camera = new T.PerspectiveCamera(50, size.width / size.height, .055, 145);
  const walker = v(0, 0, 4);
  closing.push(() => { map.close(); streets.release(); dispose(scene); paving.dispose(); });
  const draw = () => {
    camera.aspect = size.width / size.height;
    map.position(camera, walker, true);
    if (streets.focus(walker, '', map.frame(camera, '', 0, true, new Map(), new Map()))) scene.updateMatrixWorld(true);
  };
  const ray = new T.Raycaster(v(), v(0, -1, 0));
  ray.layers.set(walkableLayer);
  return {
    canvas, map, camera, size, draw,
    door: (path: string) => { const { x, y, z } = sites.find(site => site.label === path)!; return v(x, y, z); },
    /** How far the lens hangs above the ground beneath it. */
    clearance() {
      ray.ray.origin.set(camera.position.x, 200, camera.position.z);
      return camera.position.y - ray.intersectObjects(scene.children)[0]!.point.y;
    },
    pixel(at: T.Vector3) {
      const p = at.clone().project(camera);
      return { x: (1 + p.x) * size.width / 2, y: (1 - p.y) * size.height / 2 };
    },
    scroll({ x, y }: { x: number; y: number }, deltaY: number) {
      wheel({ clientX: x, clientY: y, deltaY, preventDefault() {} } as WheelEvent);
      draw();
    },
    drag(from: [number, number], to: [number, number]) {
      const event = ([clientX, clientY]: [number, number]) => ({ button: 0, pointerId: 1, clientX, clientY }) as PointerEvent;
      canvas.onpointerdown!(event(from));
      canvas.onpointermove!(event(to));
      canvas.onpointerup!(event(to));
      draw();
    },
  };
}

it('closes in on a door on a hill without sinking the lens into the ground', () => {
  const { map, camera, draw, door, pixel, scroll, clearance } = survey();
  const at = door('cell-1-4-0.ts');
  expect(at.y - streetHeight(at.z)).toBeGreaterThan(8);
  // A whole-world view keeps the grade of the valley.
  map.restore({ x: at.x, y: .9, z: at.z, width: 60 });
  draw();
  const cursor = pixel(at);
  for (let i = 0; i < 8; i++) {
    scroll(cursor, -120);
    // The paving under the door is what stays put. The nearest view has 213 pixels to the metre.
    expect(Math.hypot(pixel(at).x - cursor.x, pixel(at).y - cursor.y), String(i)).toBeLessThan(2);
    expect(clearance(), String(i)).toBeGreaterThan(2);
  }
  expect(map.viewpoint().width).toBe(6);
  // The nearest view has the size it has at a door in the valley.
  expect(camera.position.distanceTo(at)).toBeLessThan(12);
});

it('follows the ground when the map is dragged from a valley over a hill and back', () => {
  const { map, draw, door, drag, clearance } = survey();
  const valley = door('cell-0-4-0.ts'), hill = door('cell-1-4-0.ts');
  map.restore({ x: valley.x, y: valley.y + .9, z: valley.z, width: 12 });
  draw();
  const start = map.viewpoint();
  while (map.viewpoint().x < hill.x) {
    const { x } = map.viewpoint();
    drag([900, 400], [300, 400]);
    expect(map.viewpoint().x).toBeGreaterThan(x);
    expect(clearance(), String(map.viewpoint().x)).toBeGreaterThan(2);
  }
  expect(map.viewpoint().y).toBeGreaterThan(start.y + 4);
  while (map.viewpoint().x > valley.x) {
    drag([300, 400], [900, 400]);
    expect(clearance(), String(map.viewpoint().x)).toBeGreaterThan(2);
  }
  expect(Math.abs(map.viewpoint().y - start.y)).toBeLessThan(4);
});

it('fits a chosen span to a narrow panel and gives it back when the panel is wide again', () => {
  const { map, camera, canvas, size, draw, door } = survey();
  const at = door('cell-1-4-0.ts');
  const chosen = { x: at.x - avenuePitch / 2, y: at.y + .9, z: at.z, width: 90 };
  map.restore(chosen);
  draw();
  expect(canvas.dataset.span).toBe('90.00');
  const wide = camera.matrixWorld.clone(), lens = camera.projectionMatrix.clone();
  Object.assign(size, { width: 420, height: 760 });
  draw();
  expect(canvas.dataset.span).toBe('52.00');
  // Resizing is not a choice of view.
  expect(map.viewpoint()).toEqual(chosen);
  Object.assign(size, { width: 1280, height: 800 });
  draw();
  expect(canvas.dataset.span).toBe('90.00');
  expect(camera.matrixWorld).toEqual(wide);
  expect(camera.projectionMatrix).toEqual(lens);
  // On the narrow panel a zoom starts from what is shown.
  Object.assign(size, { width: 420, height: 760 });
  draw();
  map.zoom(1.25);
  draw();
  expect(map.viewpoint().width).toBeCloseTo(41.6, 6);
});

it('separates the beach from the sea in a narrow map and restores the walking lens', () => {
  const { map, camera, size, draw } = survey();
  const walkingNear = camera.near;
  Object.assign(size, { width: 420, height: 760 });
  map.restore({ x: -95, y: .9, z: 186, width: 60 });
  draw();
  // Compare the projected depths along one sightline in a 24-bit depth buffer.
  const distance = camera.position.distanceTo(v(-95, river.water, 186));
  const depth = (d: number) => Math.round((v(0, 0, -d).applyMatrix4(camera.projectionMatrix).z + 1) / 2 * (2 ** 24 - 1));
  expect(depth(distance + .01) - depth(distance)).toBeGreaterThan(1);
  map.position(camera, v(0, 0, 4), false);
  map.frame(camera, '', 0, true, new Map(), new Map());
  expect(camera.near).toBe(walkingNear);
});
