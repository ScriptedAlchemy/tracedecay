import * as T from 'three';
import { coastalMap } from './coastalMap.ts';
import { streetKit } from './streetKit.ts';
import { closeGraphics } from './worldGraphics.ts';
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
  const gl = renderer.getContext() as WebGL2RenderingContext;
  // On software WebGL, the shadow and reflection passes can block input for
  // seconds. Keep the same geometry and camera, and draw the town once.
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  const singlePass = !!info && /swiftshader|llvmpipe|softpipe|software rasterizer/i.test(
    gl.getParameter(info.UNMASKED_RENDERER_WEBGL),
  );
  renderer.shadowMap.enabled = !singlePass;
  renderer.shadowMap.type = T.PCFSoftShadowMap;
  renderer.shadowMap.autoUpdate = false;
  const kit = transfer?.kit ?? streetKit();
  let w = 0, h = 0, frame = 0, last = 0, yieldUntil = 0;
  let visible = true, closed = false, changed = true;
  let fence: WebGLSync | null = null;
  const overviewInterval = 1000 / 14;
  const map = coastalMap(canvas, show, select, visitWork, walk, wake);
  function wake() {
    changed = true;
    schedule();
  }
  let streetView: (() => void) | undefined;
  let paintReady: (() => boolean) | undefined;
  // Let the controls mount and paint before submitting a software frame.
  // Give the controls two paint opportunities before the first expensive overview draw.
  // The overview starts the full coastal scene even before the user opens the map.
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
    if (!closed && !frame && w && h && visible && !doc.hidden) frame = requestAnimationFrame(draw);
  }
  function draw(now: number) {
    frame = 0;
    // React detaches the canvas before passive cleanup. A queued overview
    // frame must not overwrite the cleared crossing with the old roster.
    if (neutral && !canvas.isConnected) return;
    if (!visible || doc.hidden || closed || !w || !h) return;
    const elapsedMs = now - last;
    if (fence) {
      if (gl.clientWaitSync(fence, 0, 0) === WebGL2RenderingContext.TIMEOUT_EXPIRED) {
        schedule();
        return;
      }
      gl.deleteSync(fence);
      fence = null;
      // An overloaded GPU can consume every paint with back-to-back draws.
      // Keep the controls responsive while walking as well as on the map.
      if (elapsedMs > 2 * overviewInterval) yieldForInput(now, elapsedMs);
    }
    if (!streetView || !changed) return;
    if (warmup) {
      warmup--;
      yieldForInput(now, elapsedMs);
    }
    if (now < yieldUntil) {
      schedule();
      return;
    }
    // Reserve the control paints while the textures are being prepared.
    if (paintReady && !paintReady()) return;
    paintReady = undefined;
    neutral = false;
    last = now;
    changed = false;
    streetView();
    fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    // Check completion promptly so time spent idle isn't counted as GPU work.
    if (fence) schedule();
  }
  const resize = new ResizeObserver(() => {
    w = canvas.clientWidth;
    h = canvas.clientHeight;
    if (!w || !h) return;
    const ratio = singlePass
      ? Math.min(window.devicePixelRatio, 1, 720 / Math.max(w, h))
      : Math.min(window.devicePixelRatio, 2, 1650 / Math.max(w, h));
    // Even assigning the same canvas dimensions discards the last WebGL frame.
    if (!transfer || canvas.width !== Math.floor(w * ratio) || canvas.height !== Math.floor(h * ratio) ||
        renderer.getPixelRatio() !== ratio) {
      renderer.setPixelRatio(ratio);
      renderer.setSize(w, h, false);
    }
    wake();
  });
  resize.observe(canvas);
  const visibility = new IntersectionObserver(([entry]) => {
    visible = !!entry?.isIntersecting;
    wake();
  });
  visibility.observe(canvas);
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
        get neutralFrame() { return neutral; },
        waitForPaint(ready: () => boolean) { paintReady = ready; },
        release(outdoors = false, retained?: PublicCoast) {
          coast = retained;
          neutral = outdoors;
          streetView = undefined;
          paintReady = undefined;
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
      doc.removeEventListener('visibilitychange', wake);
      map.close();
      if (fence) gl.deleteSync(fence);
      if (bridge && neutral && !gl.isContextLost()) bridge.park(renderer, kit, coast);
      else closeGraphics({ renderer, kit, coast });
    },
  };
}
