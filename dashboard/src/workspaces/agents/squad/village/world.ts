import * as T from 'three';
import { coastalMap } from './coastalMap.ts';
import { streetKit } from './streetKit.ts';
import { closeGraphics, drawResources } from './worldGraphics.ts';
import type { Journey } from './threadTravel.ts';
import type { PublicCoast } from './coastalScene.ts';

export interface Tag {
  key: string;
  x: number;
  y: number;
}
export interface WorldView {
  tags: Tag[];
  level: 'district' | 'street' | 'home';
  detailed: number;
  residents: number;
}
export function mountWorld(
  canvas: HTMLCanvasElement,
  show: (snapshot: WorldView) => void,
  select: (id: string) => void,
  visitWork: (id: string) => void,
  walk: (street: number, district: boolean) => void,
  seed: number,
  bridge?: Journey['bridge'],
) {
  const doc = canvas.ownerDocument;
  const transfer = bridge?.take(canvas);
  const renderer = transfer?.renderer ?? new T.WebGLRenderer({ canvas, antialias: true, powerPreference: 'low-power' });
  // Only a cleared frame can cross owners. A new street may be replaced
  // during layout before its first draw, especially under React StrictMode.
  let neutral = !!transfer;
  let coast = transfer?.coast;
  let departure = coast?.origin;
  renderer.toneMapping = T.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.12;
  let graphics = drawResources(renderer);
  const { gl } = graphics;
  // On software WebGL, the shadow and reflection passes can block input for
  // seconds. Keep the same geometry and camera, and draw the town once.
  function softwareRenderer() {
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    return !!info && /swiftshader|llvmpipe|softpipe|software rasterizer/i.test(
      gl.getParameter(info.UNMASKED_RENDERER_WEBGL),
    );
  }
  const singlePass = transfer ? !renderer.shadowMap.enabled : softwareRenderer();
  renderer.shadowMap.enabled = !singlePass;
  renderer.shadowMap.type = T.PCFSoftShadowMap;
  renderer.shadowMap.autoUpdate = false;
  const kit = transfer?.kit ?? streetKit();
  let w = 0, h = 0, frame = 0, last = 0, yieldUntil = 0;
  let visible = true, closed = false, changed = true, lost = false;
  const overviewInterval = 1000 / 14;
  const map = coastalMap(canvas, show, select, visitWork, walk, wake);
  function wake() {
    changed = true;
    schedule();
  }
  let streetView: (() => void) | undefined;
  let prepare: (() => void) | undefined;
  // Paint controls first. Queue links on the second paint, then leave a
  // paint boundary before first use even on drivers without parallel status.
  const initialPaints = 2;
  let warmup = initialPaints;
  function yieldForInput(now: number, elapsedMs: number) {
    // On software renderers a draw can occupy several seconds. Reserve a
    // quarter of that time for input, bounded so the view still advances.
    // The frame timestamp predates layout and asset work in this same paint.
    yieldUntil = singlePass
      ? performance.now() + T.MathUtils.clamp(elapsedMs / 4, overviewInterval, 600)
      : now + overviewInterval;
  }
  function schedule() {
    if (!closed && !lost && !frame && w && h && visible && !doc.hidden) frame = requestAnimationFrame(draw);
  }
  function draw(now: number) {
    frame = 0;
    // React detaches the canvas before passive cleanup. A queued overview
    // frame must not overwrite the cleared crossing with the old roster.
    if (neutral && !canvas.isConnected) return;
    if (!visible || doc.hidden || closed || lost || !w || !h) return;
    const elapsedMs = now - last;
    if (graphics.framePending) {
      if (!graphics.frameComplete()) {
        schedule();
        return;
      }
      // An overloaded GPU can consume every paint with back-to-back draws.
      // Keep the controls responsive while walking as well as on the map.
      if (last && elapsedMs > 2 * overviewInterval) yieldForInput(now, elapsedMs);
    }
    if (!streetView || !changed) return;
    if (warmup) {
      if (--warmup === 0) prepare?.();
      // Before submission the frame timestamp measures page age, not work.
      yieldForInput(now, 0);
    }
    if (now < yieldUntil || !graphics.linked()) {
      schedule();
      return;
    }
    neutral = false;
    last = now;
    changed = false;
    streetView();
    // Check completion promptly so time spent idle isn't counted as GPU work.
    if (graphics.trackSubmission()) schedule();
  }
  const resize = new ResizeObserver(() => {
    w = canvas.clientWidth;
    h = canvas.clientHeight;
    if (!w || !h) return;
    const ratio = singlePass
      ? Math.min(window.devicePixelRatio, 1, 720 / Math.max(w, h))
      : Math.min(window.devicePixelRatio, 2, 1650 / Math.max(w, h));
    // Even assigning the same canvas dimensions discards the last WebGL frame.
    if (canvas.width !== Math.floor(w * ratio) || canvas.height !== Math.floor(h * ratio) ||
        renderer.getPixelRatio() !== ratio) {
      renderer.setDrawingBufferSize(w, h, ratio);
    }
    wake();
  });
  resize.observe(canvas);
  const visibility = new IntersectionObserver(([entry]) => {
    visible = !!entry?.isIntersecting;
    wake();
  });
  visibility.observe(canvas);
  function contextLost() {
    lost = true;
    graphics.contextLost();
    delete canvas.dataset.scene;
    delete canvas.dataset.gate;
    delete canvas.dataset.building;
  }
  function contextRestored() {
    lost = false;
    graphics = drawResources(renderer);
    last = yieldUntil = 0;
    warmup = initialPaints;
    renderer.shadowMap.needsUpdate = true;
    wake();
  }
  canvas.addEventListener('webglcontextlost', contextLost);
  canvas.addEventListener('webglcontextrestored', contextRestored);
  doc.addEventListener('visibilitychange', wake);
  return {
    update: map.update,
    presence: map.presence,
    viewpoint: map.viewpoint,
    restore: map.restore,
    zoom: map.zoom,
    reset: map.reset,
    visit: map.visit,
    get departure() { return departure; },
    // One render loop owns every camera position, including the trip between views.
    streets(redraw: () => void) {
      departure = undefined;
      const resume = coast;
      coast = undefined;
      streetView = redraw;
      warmup = initialPaints;
      renderer.shadowMap.enabled = !singlePass;
      return {
        renderer, seed, wake, kit, singlePass, map, coast: resume,
        prepare(scene: T.Scene, camera: T.Camera) {
          prepare = () => graphics.prepare(scene, camera);
        },
        get neutralFrame() { return neutral || !last || lost; },
        release(outdoors = false, retained?: PublicCoast) {
          coast = retained;
          if (outdoors && !neutral && last && !lost) graphics.trackSubmission();
          neutral = outdoors;
          streetView = undefined;
          prepare = undefined;
          warmup = 0;
          yieldUntil = 0;
          renderer.shadowMap.enabled = !singlePass;
          renderer.shadowMap.needsUpdate = true;
          wake();
        },
      };
    },
    close() {
      if (closed) return;
      closed = true;
      cancelAnimationFrame(frame);
      resize.disconnect();
      visibility.disconnect();
      canvas.removeEventListener('webglcontextlost', contextLost);
      canvas.removeEventListener('webglcontextrestored', contextRestored);
      doc.removeEventListener('visibilitychange', wake);
      map.close();
      if (bridge && neutral && !lost && !gl.isContextLost()) bridge.park(renderer, kit, coast);
      else closeGraphics({ renderer, kit, coast });
    },
  };
}
