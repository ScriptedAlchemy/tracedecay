import * as T from 'three';
import { coastalMap } from './coastalMap.ts';
import { streetKit } from './streetKit.ts';
import { closeGraphics, drawResources } from './worldGraphics.ts';
import type { Crossing } from './threadTravel.ts';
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
  bridge?: Crossing,
) {
  const doc = canvas.ownerDocument;
  const transfer = bridge?.take(canvas);
  const options = { antialias: true, powerPreference: 'low-power' } as const;
  // The browser can withhold the adapter name. Three reuses a successful
  // context on this canvas, or creates one allowing software fallback.
  const accelerated = !transfer && canvas.getContext('webgl2', {
    ...options, alpha: true, failIfMajorPerformanceCaveat: true,
  });
  const renderer = transfer?.renderer ?? new T.WebGLRenderer({ canvas, ...options });
  // Only a cleared frame can cross owners. A new street may be replaced
  // during layout before its first draw, especially under React StrictMode.
  let neutral = !!transfer;
  let coast = transfer?.coast;
  // Three reads each program's log and waits for the GPU even when it linked. `verify` reports the broken ones.
  renderer.debug.checkShaderErrors = false;
  renderer.toneMapping = T.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.12;
  let graphics = drawResources(renderer);
  const { gl } = graphics;
  function needsSoftwareProfile() {
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    if (!info) return false;
    const name = gl.getParameter(info.UNMASKED_RENDERER_WEBGL);
    const softwareRasterizer = /swiftshader|llvmpipe|softpipe|software rasterizer/i.test(name);
    return softwareRasterizer || /apple paravirtual device/i.test(name);
  }
  const software = transfer ? !renderer.shadowMap.enabled : !accelerated || needsSoftwareProfile();
  renderer.shadowMap.enabled = !software;
  // Three replaces a removed type at its first shadow draw. Every program prepared before that is then linked again.
  renderer.shadowMap.type = T.PCFShadowMap;
  renderer.shadowMap.autoUpdate = false;
  const kit = transfer?.kit ?? streetKit();
  let w = 0, h = 0, ratio = 1, last = 0, yieldUntil = 0;
  let frame: number | undefined;
  let frameShown: (() => void) | undefined;
  let visible = false, closed = false, changed = true, lost = false, suspended = false, displayed = false;
  const overviewInterval = 1000 / 14;
  const map = coastalMap(canvas, show, select, visitWork, walk, wake);
  function wake() {
    if (closed) return;
    changed = true;
    schedule();
  }
  let streetView: (() => void) | undefined;
  let prepare: ((repainted?: boolean) => void) | undefined;
  let paintReady: (() => boolean) | undefined;
  // Programs to link before the next frame, and what the loop waits for.
  let unlinked: 'street' | 'room' | undefined, awaited: typeof unlinked;
  let drawing = false, held = false, left = false;
  // Paint controls first. Queue links on the second paint, then leave a
  // paint boundary before first use even on drivers without parallel status.
  // The overview starts the full coastal scene even before the user opens the map.
  const initialPaints = 2;
  let warmup = initialPaints;
  function yieldForInput(now: number, elapsedMs: number) {
    yieldUntil = software
      ? performance.now() + T.MathUtils.clamp(elapsedMs / 4, overviewInterval, 600)
      : now + overviewInterval;
  }
  function suspend() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    graphics.discardStaged();
    suspended = true;
    yieldUntil = 0;
  }
  function schedule() {
    if (closed || lost || !streetView || !w || !h || !visible || doc.hidden) return suspend();
    if (frame === undefined) frame = requestAnimationFrame(draw);
  }
  function draw(now: number) {
    frame = undefined;
    if (closed) return;
    if ((neutral || software) && !canvas.isConnected) return suspend();
    if (!visible || doc.hidden || lost || !w || !h || (software && gl.isContextLost())) return suspend();
    const elapsedMs = now - last;
    if (graphics.framePending) {
      if (!graphics.frameComplete()) {
        schedule();
        return;
      }
      // An overloaded GPU can consume every paint with back-to-back draws.
      // Keep the controls responsive while walking as well as on the map.
      // Time parked offscreen is not GPU work.
      if (!suspended && last && elapsedMs > 2 * overviewInterval) yieldForInput(now, elapsedMs);
      if (graphics.present()) {
        neutral = false;
        displayed = true;
        canvas.style.removeProperty('visibility');
        frameShown?.();
        if (changed) schedule();
        return;
      }
    }
    if (!streetView) return;
    if (displayed && !graphics.verify()) schedule();
    if (!changed) return;
    if (software) resizeBuffer();
    if (software && (!canvas.width || !canvas.height)) return;
    if (warmup) {
      if (--warmup === 0) prepare?.();
      // Before submission the frame timestamp measures page age, not work.
      yieldForInput(now, 0);
    }
    if (now < yieldUntil || (!left && !graphics.linked())) {
      schedule();
      return;
    }
    // Reserve the control paints while the textures are being prepared.
    if (paintReady) {
      if (!paintReady()) return;
      paintReady = undefined;
      // Fresh textures bring new programs. Link those in the background too.
      prepare?.(true);
      if (!graphics.linked()) {
        schedule();
        return;
      }
    }
    const before = { neutral, displayed };
    awaited = undefined;
    if (!software) {
      neutral = false;
      displayed = true;
    }
    suspended = false;
    last = now;
    changed = false;
    held = false;
    drawing = true;
    try {
      streetView();
    } finally {
      drawing = false;
    }
    if (held) {
      ({ neutral, displayed } = before);
      wake();
      return;
    }
    // Drawn straight onto the canvas, so it can be copied before the browser takes the buffer.
    if (!software) frameShown?.();
    // Check completion promptly so time spent idle isn't counted as GPU work.
    if (graphics.trackSubmission(software)) schedule();
  }
  function bufferChanged() {
    return canvas.width !== Math.floor(w * ratio) || canvas.height !== Math.floor(h * ratio) ||
      renderer.getPixelRatio() !== ratio;
  }
  function hideFrame() {
    canvas.style.visibility = 'hidden';
    displayed = false;
    clearFrameIdentity();
  }
  function resizeBuffer() {
    if (!bufferChanged()) return;
    if (software) hideFrame();
    renderer.setDrawingBufferSize(w, h, ratio);
  }
  const resize = new ResizeObserver(() => {
    if (closed) return;
    const previousWidth = w, previousHeight = h;
    w = canvas.clientWidth;
    h = canvas.clientHeight;
    if (!w || !h) return suspend();
    ratio = software
      ? Math.min(window.devicePixelRatio, 1, 720 / Math.max(w, h))
      : Math.min(window.devicePixelRatio, 2, 1650 / Math.max(w, h));
    // Even assigning the same canvas dimensions discards the last WebGL frame.
    if (w === previousWidth && h === previousHeight && !bufferChanged()) return;
    if (software) graphics.discardStaged();
    else resizeBuffer();
    wake();
  });
  resize.observe(canvas);
  const visibility = new IntersectionObserver(entries => {
    const next = !!entries.at(-1)?.isIntersecting;
    if (closed || visible === next) return;
    visible = next;
    wake();
  });
  visibility.observe(canvas);
  function clearFrameIdentity() {
    delete canvas.dataset.scene;
    delete canvas.dataset.view;
    delete canvas.dataset.gate;
    delete canvas.dataset.building;
    delete canvas.dataset.operator;
  }
  function contextLost() {
    lost = true;
    displayed = false;
    suspend();
    graphics.contextLost();
    left = false;
    awaited = undefined;
    clearFrameIdentity();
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
  function clearSoftwareFrame() {
    graphics.discardStaged();
    if (!software || !displayed || lost || gl.isContextLost()) return;
    hideFrame();
    renderer.clear();
    graphics.trackSubmission(true);
  }
  /** Take the last frame away until another is drawn. A hidden page draws nothing, but its pixels would still be there. */
  function conceal() {
    graphics.discardStaged();
    hideFrame();
  }
  return {
    /** Called once a frame is on the canvas, while its pixels can still be read. */
    onFrame(listener: (() => void) | undefined) { frameShown = listener; },
    update: map.update,
    presence: map.presence,
    viewpoint: map.viewpoint,
    restore: map.restore,
    zoom: map.zoom,
    reset: map.reset,
    visit: map.visit,
    seed, software, wake,
    /** A retained coast needs no building. */
    get raised() { return !!coast; },
    // One render loop owns every camera position, including the trip between views.
    streets(redraw: () => void) {
      graphics.discardStaged();
      const resume = coast;
      coast = undefined;
      streetView = redraw;
      warmup = initialPaints;
      unlinked = 'street';
      awaited = undefined;
      left = false;
      renderer.shadowMap.enabled = !software;
      wake();
      return {
        renderer, seed, wake, kit, software, map, coast: resume,
        prepare(scene: T.Scene, camera: T.Camera) {
          if (!software) prepare = repainted => graphics.prepare(scene, camera, repainted);
        },
        /** New models stand in the street. Link their programs before the next frame draws them. */
        rebuilt() { unlinked = 'street'; },
        /** A room's lamps ask for new programs. Leaving it needs none, so stop waiting for them. */
        furnished(open: boolean) {
          if (open) unlinked ??= 'room';
          else {
            if (unlinked === 'room') unlinked = undefined;
            if (awaited === 'room') left = true;
          }
        },
        submit(scene: T.Scene, camera: T.Camera, presented: () => void) {
          if (software) {
            const firstFrame = graphics.stage(scene, camera, presented);
            if (firstFrame) changed = true;
          } else {
            if (left) {
              left = false;
              graphics.stopWaiting(scene, camera);
            }
            // A departure clears the last picture, so it never waits.
            if (drawing && unlinked) {
              const next = unlinked;
              unlinked = undefined;
              held = graphics.prelink(scene, camera, next === 'room');
              if (held) {
                awaited = next;
                return;
              }
            }
            graphics.draw(scene, camera);
            canvas.style.removeProperty('visibility');
            presented();
          }
        },
        clearSoftwareFrame, conceal,
        get neutralFrame() { return neutral || !displayed || lost; },
        waitForPaint(ready: () => boolean) { paintReady = ready; },
        release(outdoors = false, retained?: PublicCoast) {
          coast = retained;
          clearSoftwareFrame();
          if (!software && outdoors && !neutral && last && !lost) graphics.trackSubmission();
          neutral = outdoors;
          streetView = undefined;
          prepare = undefined;
          paintReady = undefined;
          warmup = 0;
          renderer.shadowMap.enabled = !software;
          renderer.shadowMap.needsUpdate = true;
          suspend();
        },
      };
    },
    close() {
      if (closed) return;
      closed = true;
      clearSoftwareFrame();
      suspend();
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
