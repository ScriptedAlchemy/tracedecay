import * as T from 'three';
import { walkableLayer } from '../../src/workspaces/agents/squad/village/models.ts';
import { doorstep } from '../../src/workspaces/agents/squad/village/streetDistance.ts';
import { compare, rasterize, type Pixel, type View } from './pixels.ts';

// Reads the map of an installed plugin from its host page. The plugin draws with
// its own copy of Three, so this holds only what each completed draw hands over.

type Point = [number, number, number];
let view: View | undefined;
let draws = 0, last = 0, reading = false;

const devtools = new EventTarget();
devtools.addEventListener('observe', event => {
  const scene = (event as CustomEvent<T.Object3D>).detail;
  if (!(scene as T.Scene).isScene) return;
  const after = scene.onAfterRender;
  scene.onAfterRender = function (this: T.Object3D, ...args) {
    after.apply(this, args);
    const [renderer, drawn, camera] = args;
    if (reading || !(camera as T.PerspectiveCamera).isPerspectiveCamera || !renderer.domElement.isConnected) return;
    view = { renderer, scene: drawn, camera: (camera as T.PerspectiveCamera).clone() };
    draws++;
    last = performance.now();
  };
});
Object.assign(window, { __THREE_DEVTOOLS__: devtools });

function current() {
  if (!view?.renderer.domElement.isConnected) throw new Error('Bramblewick is not mounted');
  return view;
}
function drawn() {
  reading = true;
  try { return rasterize(current(), walkableLayer); } finally { reading = false; }
}
/** The page position of a buffer pixel's centre. */
function pageAt({ x, y }: Pixel) {
  const canvas = current().renderer.domElement, box = canvas.getBoundingClientRect();
  return { x: box.left + (x + .5) * box.width / canvas.width, y: box.top + (y + .5) * box.height / canvas.height };
}
function pixelAt(at: Pixel): Pixel {
  const canvas = current().renderer.domElement, box = canvas.getBoundingClientRect();
  return { x: Math.floor((at.x - box.left) * canvas.width / box.width), y: Math.floor((at.y - box.top) * canvas.height / box.height) };
}

const installedTerrain = {
  draws: () => draws,
  /** Wait for a draw after the numbered one, in the panel's present shape, and then for quiet. */
  async settle(since: number) {
    const deadline = performance.now() + 90_000;
    for (;;) {
      await new Promise(done => setTimeout(done, 100));
      const canvas = view?.renderer.domElement;
      const shaped = canvas?.isConnected && canvas.clientHeight > 0 &&
        Math.abs(view!.camera.aspect - canvas.clientWidth / canvas.clientHeight) < .01 &&
        Math.abs(canvas.width / canvas.height - canvas.clientWidth / canvas.clientHeight) < .02;
      if (shaped && draws > since && canvas!.dataset.view === 'map' && performance.now() - last > 1500) return;
      if (performance.now() > deadline)
        throw new Error(`The map did not settle: ${JSON.stringify({ since, draws, shaped, view: canvas?.dataset.view })}`);
    }
  },
  /** The ground, doors and labels of the present map. */
  read(checkoutId: string, paths: readonly string[]) {
    const { renderer, scene, camera } = current(), canvas = renderer.domElement;
    const ground = drawn(), box = canvas.getBoundingClientRect();
    const labels = new Map([...document.querySelectorAll<HTMLElement>('.td-town-gate:not(.td-town-gate-offscreen)')]
      .map(label => [label.title, label]));
    const doors = paths.flatMap(path => {
      const house = scene.getObjectByName(JSON.stringify(['path', checkoutId, path]));
      if (!house) return [];
      const gate = house.localToWorld(new T.Vector3(0, 0, doorstep.landing + doorstep.threshold));
      const p = gate.clone().project(camera);
      if (Math.abs(p.x) > .94 || Math.abs(p.y) > .94 || Math.abs(p.z) > 1) return [];
      const at = ground.at({ x: Math.floor((1 + p.x) * ground.width / 2), y: Math.floor((1 - p.y) * ground.height / 2) });
      // coastalMap hangs a gate's label a tenth of a unit above its ground, from the middle of its top edge.
      const pin = gate.clone().setY(gate.y + .1).project(camera), label = labels.get(path);
      // CivicLabels translates the button to avoid controls and other labels.
      // Measure its visible position and undo only that translation to check the map pin.
      let placement = null;
      if (label) {
        const rect = label.getBoundingClientRect();
        const x = rect.left + rect.width / 2 - box.left - (1 + pin.x) * box.width / 2;
        const y = rect.top - box.top - (1 - pin.y) * box.height / 2;
        const translate = getComputedStyle(label).translate;
        const [dx = 0, dy = 0] = translate === 'none' ? [] : translate.split(' ').map(parseFloat);
        placement = { distance: Math.hypot(x, y), shift: Math.hypot(dx, dy), pinError: Math.hypot(x - dx, y - dy) };
      }
      return [{
        path, gate: gate.toArray() as Point, drawn: at?.toArray() as Point | undefined, gap: at ? at.distanceTo(gate) : null,
        label: placement,
      }];
    });
    return {
      width: box.width, height: box.height, span: Number(canvas.dataset.span), eye: camera.position.toArray() as Point,
      ground: compare(ground, 16, 10), doors,
    };
  },
  /** Bare, gently sloping ground above a height, nearest the middle of the map, where no control covers the canvas. */
  bare(above: number) {
    const ground = drawn(), canvas = current().renderer.domElement;
    const middle = { x: ground.width / 2, y: ground.height / 2 }, step = 8, found: (Pixel & { at: T.Vector3; from: number })[] = [];
    for (let y = step; y < ground.height - step; y += step) for (let x = step; x < ground.width - step; x += step) {
      const at = ground.at({ x, y });
      if (!at || at.y < above) continue;
      const level = [[-2, 0], [2, 0], [0, -2], [0, 2]].every(([dx, dy]) => {
        const beside = ground.at({ x: x + dx!, y: y + dy! });
        return beside && Math.abs(beside.y - at.y) < .4 * Math.hypot(beside.x - at.x, beside.z - at.z) + .01;
      });
      if (level) found.push({ x, y, at, from: Math.hypot(x - middle.x, y - middle.y) });
    }
    for (const { x, y, at } of found.sort((a, b) => a.from - b.from)) {
      const point = pageAt({ x, y });
      if (document.elementFromPoint(point.x, point.y) === canvas) return { ...point, at: at.toArray() as Point };
    }
    throw new Error(`No bare ground above ${above} in view`);
  },
  /** The world position drawn under a point of the page. */
  under: (point: Pixel) => drawn().at(pixelAt(point))?.toArray() as Point | undefined,
  /** How far a world position is drawn from the middle of the map, in world units. */
  offCentre([x, y, z]: Point) {
    const { camera, renderer } = current(), p = new T.Vector3(x, y, z).project(camera);
    const span = Number(renderer.domElement.dataset.span);
    return Math.hypot(p.x * span / 2, p.y * span / camera.aspect / 2);
  },
};
declare global {
  interface Window { installedTerrain: typeof installedTerrain }
}
window.installedTerrain = installedTerrain;
