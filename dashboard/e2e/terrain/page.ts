import * as T from 'three';
import type { VillageViewpoint } from '../../src/workspaces/agents/squad/model.ts';
import { coastalScene } from '../../src/workspaces/agents/squad/village/coastalScene.ts';
import { districtRoute } from '../../src/workspaces/agents/squad/village/coastalDistrict.ts';
import { hillBlock } from '../../src/workspaces/agents/squad/village/hillBlock.testHelper.ts';
import { walkableLayer } from '../../src/workspaces/agents/squad/village/models.ts';
import { river } from '../../src/workspaces/agents/squad/village/springRoutes.ts';
import { mountWorld } from '../../src/workspaces/agents/squad/village/world.ts';
import { compare, rasterize, rayAt, type Pixel } from './pixels.ts';

// The shipped scene, mounted the way CoastalWalk mounts it. The driver resizes
// the page and points at it. Everything here reads what the GPU drew.

const front = { workshop: 'worker.ts', hall: 'Local', growth: 1 } as const;
const coastLayer = 9;
const coastNames = new Set(['street-hillside', 'street-sea', 'creek-water']);

type Frame = { width: number; height: number; colors: Uint8Array };

function mount(reversed: boolean) {
  const canvas = document.createElement('canvas');
  document.body.append(canvas);
  const { sites, land } = hillBlock(entries => reversed ? entries.reverse() : entries);
  const world = mountWorld(canvas, () => {}, () => {}, () => {}, () => {}, 17);
  let furnished = false, submitted = 0, presented = 0, at = 0;
  let staged: { scene: T.Scene; camera: T.PerspectiveCamera; frame: Frame } | undefined;
  // The walker waits at the same door, whatever the order of the survey.
  const home = districtRoute(sites.find(site => site.label === 'cell-0-0-0.ts')!);
  const pose = { path: home.path, distance: home.length, side: 0, facing: 1 } as const;
  const surface = world.streets(() => {
    if (coast.resized()) coast.position(pose, 0, undefined, true);
    if (coast.render()) surface.wake();
  });
  const { renderer } = surface, gl = renderer.getContext();
  const submit = surface.submit;
  surface.submit = (scene, camera, done) => {
    const id = ++submitted, lens = (camera as T.PerspectiveCamera).clone();
    at = performance.now();
    submit(scene, camera, () => {
      done();
      const { width, height } = canvas, colors = new Uint8Array(width * height * 4);
      // The drawing buffer is only readable in the task that drew it.
      renderer.setRenderTarget(null);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, colors);
      staged = { scene, camera: lens, frame: { width, height, colors } };
      presented = id;
      at = performance.now();
    });
  };
  const coast = coastalScene(surface, front, surface.wake, ready => { furnished = ready; });
  coast.updateDistrict(sites, [], front, new Map(), land);
  coast.position(pose, 0, undefined, true);

  function shown() {
    if (!staged) throw new Error('No frame has been presented');
    return staged;
  }
  const drawn = (layer: number) => {
    const { scene, camera } = shown();
    return rasterize({ renderer, scene, camera }, layer);
  };
  return {
    canvas, gl, world,
    name() {
      const info = gl.getExtension('WEBGL_debug_renderer_info');
      return { version: String(gl.getParameter(gl.VERSION)), adapter: info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : 'withheld' };
    },
    /** Ask for a fresh frame and wait until the scene has nothing left to draw. */
    async settle() {
      const before = submitted, deadline = performance.now() + 180_000;
      surface.wake();
      for (;;) {
        await new Promise(done => setTimeout(done, 100));
        if (furnished && submitted > before && presented === submitted && performance.now() - at > 1500) return;
        if (performance.now() > deadline)
          throw new Error(`The scene did not settle: ${JSON.stringify({ furnished, before, submitted, presented })}`);
      }
    },
    frame: () => shown().frame,
    ground() {
      const ground = drawn(walkableLayer);
      const doors = sites.flatMap(site => {
        const p = new T.Vector3(site.x, site.y, site.z).project(ground.lens);
        if (Math.abs(p.x) > .94 || Math.abs(p.y) > .94 || Math.abs(p.z) > 1) return [];
        const pixel = { x: Math.floor((1 + p.x) * ground.width / 2), y: Math.floor((1 - p.y) * ground.height / 2) };
        const at = ground.at(pixel);
        const scale = canvas.clientWidth / ground.width;
        return [{
          label: site.label, rise: site.rise ?? 0, gate: [site.x, site.y, site.z],
          drawn: at?.toArray(), gap: at ? at.distanceTo(new T.Vector3(site.x, site.y, site.z)) : null,
          css: { x: (pixel.x + .5) * scale, y: (pixel.y + .5) * scale },
        }];
      });
      return { ...compare(ground), doors };
    },
    /** The world position drawn under a point of the page. */
    under(point: Pixel) {
      const ground = drawn(walkableLayer), scale = ground.width / canvas.clientWidth;
      return ground.at({ x: Math.floor(point.x * scale), y: Math.floor(point.y * scale) })?.toArray();
    },
    /** Follow the edge of the sea through the pixels, one metre of coast at a time. */
    shore(center: number, reach: number) {
      const { scene } = shown(), marked: T.Object3D[] = [];
      scene.traverse(part => { if (coastNames.has(part.name)) { part.layers.enable(coastLayer); marked.push(part); } });
      try {
        const coast = drawn(coastLayer), sea = new T.Plane(new T.Vector3(0, 1, 0), -river.water);
        const edges = new Map<number, number[]>();
        let deepest: number[] | undefined;
        let holes = 0, seabed = 0, water = 0, land = 0;
        for (let y = 0; y < coast.height; y++) {
          let last: T.Vector3 | undefined;
          for (let x = 0; x < coast.width; x++) {
            const level = rayAt(coast, { x, y }).ray.intersectPlane(sea, new T.Vector3());
            const at = coast.at({ x, y });
            if (!level || Math.abs(level.z - center) > reach) { last = undefined; continue; }
            if (!at) { holes++; last = undefined; continue; }
            if (at.y < river.water - .01) {
              seabed++;
              if (!deepest || at.y < deepest[1]!) deepest = at.toArray();
            }
            const wet = Math.abs(at.y - river.water) < 1e-3;
            if (wet) water++;
            else land++;
            if (last && !wet && Math.abs(last.y - river.water) < 1e-3) {
              const row = Math.floor(at.z);
              edges.set(row, [...edges.get(row) ?? [], at.x]);
            }
            last = at;
          }
        }
        const median = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
        return { ...compare(coast), holes, seabed, deepest, water, land,
          edge: [...edges].map(([z, xs]): [number, number] => [z, median(xs)]).sort((a, b) => a[0] - b[0]) };
      } finally {
        for (const part of marked) part.layers.disable(coastLayer);
      }
    },
    close() {
      coast.close();
      world.close();
      canvas.remove();
    },
  };
}

let mounted: ReturnType<typeof mount> | undefined;
const kept = new Map<string, Frame>();
function current() {
  if (!mounted) throw new Error('Bramblewick is not mounted');
  return mounted;
}

const terrain = {
  mount(reversed: boolean) {
    mounted = mount(reversed);
    return mounted.name();
  },
  settle: () => current().settle(),
  restore: (view: VillageViewpoint) => current().world.restore(view),
  viewpoint: () => current().world.viewpoint(),
  ground: () => current().ground(),
  under: (point: Pixel) => current().under(point),
  shore: (center: number, reach: number) => current().shore(center, reach),
  buffer() {
    const { canvas } = current();
    return { width: canvas.width, height: canvas.height, span: Number(canvas.dataset.span), view: canvas.dataset.view };
  },
  keep: (name: string) => { kept.set(name, current().frame()); },
  /** The share of pixels that differ visibly from a kept frame. */
  difference(name: string) {
    const before = kept.get(name)!, after = current().frame();
    if (before.width !== after.width || before.height !== after.height) return 1;
    let changed = 0;
    for (let i = 0; i < before.colors.length; i += 4)
      if ([0, 1, 2].some(channel => Math.abs(before.colors[i + channel]! - after.colors[i + channel]!) > 12)) changed++;
    return changed / (before.width * before.height);
  },
  /** How many colours the presented frame holds. A blank canvas has one. */
  colors() {
    const { colors } = current().frame(), seen = new Set<number>();
    for (let i = 0; i < colors.length; i += 4) seen.add(colors[i]! >> 4 << 8 | colors[i + 1]! >> 4 << 4 | colors[i + 2]! >> 4);
    return seen.size;
  },
  close() {
    const { gl, close } = current();
    close();
    mounted = undefined;
    return { lost: gl.isContextLost(), canvases: document.querySelectorAll('canvas').length };
  },
};
export type Terrain = typeof terrain;
declare global {
  interface Window { terrain: Terrain }
}
window.terrain = terrain;
