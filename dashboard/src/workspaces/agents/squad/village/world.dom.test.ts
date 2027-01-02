import * as T from 'three';
import { WebGLAttributes } from 'three/src/renderers/webgl/WebGLAttributes.js';
import { WebGLInfo } from 'three/src/renderers/webgl/WebGLInfo.js';
import { WebGLObjects } from 'three/src/renderers/webgl/WebGLObjects.js';
import { WebGLGeometries } from 'three/src/renderers/webgl/WebGLGeometries.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Operation } from '../model.ts';
import type * as paint from './paint.ts';
import type { Resident } from './residents.ts';
import { geometryBytes } from './loadBuilding.testHelper.ts';
import { departingLane, districtPlaces, districtRoute, laneBend, streetStyle, surveySize } from './coastalDistrict.ts';
import { coastalScene, raiseCoast } from './coastalScene.ts';
import type { CoastalPaintReply } from './coastalPaint.worker.ts';
import { coastalRoute } from './coastalRoutes.ts';
import { summit } from './springRoutes.ts';
import { box, group, dispose, walkableLayer } from './models.ts';
import { lamplight } from './streetDetails.ts';
import { surface as paintSurface } from './surfaces.ts';
import { crossing } from './threadTravel.ts';
import { mountWorld } from './world.ts';
import { drawResources } from './worldGraphics.ts';

const rendered = vi.hoisted(() => new Map<HTMLCanvasElement, { scene: T.Scene; camera: T.Camera }>());
type PresentedFrame = { size: [number, number]; background: T.Scene['background'] };
const presentations = vi.hoisted(() => new Map<HTMLCanvasElement, PresentedFrame>());
let adapter: string | undefined;
const appleParavirtualAdapter = 'ANGLE (Apple, ANGLE Metal Renderer: Apple Paravirtual device, Unspecified Version)';
let parallel = false;
// Each scene is prepared for the direct view and for the canal's mirror.
const passes = 2;
const completion = 0x91b1;

vi.mock('three', async (importOriginal) => {
  const three = await importOriginal<typeof T>();
  return {
    ...three,
    WebGLRenderer: vi.fn(class {
      shadowMap = { enabled: false, autoUpdate: true, needsUpdate: false, type: 0 };
      renderLists = { dispose: vi.fn() };
      toneMapping = 0;
      toneMappingExposure = 1;
      outputColorSpace = three.SRGBColorSpace;
      debug = { checkShaderErrors: true };
      canvas: HTMLCanvasElement;
      constructor({ canvas }: { canvas: HTMLCanvasElement }) {
        this.canvas = canvas;
      }
      get domElement() { return this.canvas; }
      info = { programs: [] as { program: object }[] };
      compile = vi.fn(() => { this.info.programs.push({ program: {} }); });
      gl = {
        TIMEOUT_EXPIRED: 0x911b,
        ALREADY_SIGNALED: 0x911a,
        CONDITION_SATISFIED: 0x911c,
        SYNC_GPU_COMMANDS_COMPLETE: 0x9117,
        LINK_STATUS: 0x8b82,
        isContextLost: () => false,
        getExtension: (name: string) => name === 'KHR_parallel_shader_compile'
          ? parallel ? { COMPLETION_STATUS_KHR: completion } : null
          : adapter ? { UNMASKED_RENDERER_WEBGL: 0x9246 } : null,
        // Programs link. Their parallel compilation finishes when a test says so.
        getProgramParameter: vi.fn((_program: object, name: number) => name === 0x8b82),
        getParameter: () => adapter,
        fenceSync: () => ({ id: Symbol() }), clientWaitSync: () => 0x911a, deleteSync() {},
        flush() {},
      };
      getContext = () => this.gl;
      ratio = 1;
      getPixelRatio() { return this.ratio; }
      private target: T.WebGLRenderTarget | null = null;
      private submitted = new Map<T.Texture, PresentedFrame & { scene: T.Scene; camera: T.Camera }>();
      setRenderTarget(target: T.WebGLRenderTarget | null) { this.target = target; }
      setDrawingBufferSize(width: number, height: number, ratio: number) {
        this.canvas.width = Math.floor(width * ratio);
        this.canvas.height = Math.floor(height * ratio);
        this.ratio = ratio;
      }
      render(scene: T.Scene | T.Mesh, camera: T.Camera) {
        scene.updateMatrixWorld();
        if (scene instanceof three.Mesh && scene.material instanceof three.RawShaderMaterial) {
          const frame = this.submitted.get(scene.material.uniforms.tDiffuse!.value);
          if (frame) {
            rendered.set(this.canvas, frame);
            presentations.set(this.canvas, frame);
          }
        } else if (scene instanceof three.Scene) {
          const frame = { scene, camera };
          if (this.target) this.submitted.set(this.target.texture, {
            ...frame, size: [this.target.width, this.target.height], background: scene.background,
          });
          else rendered.set(this.canvas, frame);
        }
      }
      clear() { rendered.delete(this.canvas); }
      dispose() {}
      forceContextLoss() {}
    }),
  };
});

vi.mock('./paint.ts', async (importOriginal) => {
  const original = await importOriginal<typeof paint>();
  const gradient = () => ({ addColorStop() {} });
  return {
    ...original,
    paper: (_width: number, _height: number, seed: number) => ({
      c: {
        save() {}, restore() {}, arc() {}, rotate() {}, roundRect() {}, setLineDash() {}, setTransform() {}, resetTransform() {}, rect() {}, strokeRect() {}, clip() {},
        bezierCurveTo() {}, ellipse() {}, fillRect() {}, translate() {}, scale() {}, stroke() {}, beginPath() {},
        moveTo() {}, lineTo() {}, quadraticCurveTo() {}, closePath() {}, fill() {}, fillText() {},
        createLinearGradient: gradient, createRadialGradient: gradient,
        measureText: (label: string) => ({ width: label.length * 16 }),
      },
      dab() {},
      wash: () => '#ffffff',
      random: original.brush(seed),
      finish: () => new T.Texture(),
    }),
    leaves: () => new T.Texture(),
  };
});

let frames: FrameRequestCallback[] = [];
let hidden = false;
const mounted: { close(): void }[] = [];

beforeEach(() => {
  adapter = undefined;
  parallel = false;
  now = 0;
  frames = [];
  hidden = false;
  rendered.clear();
  presentations.clear();
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
  vi.stubGlobal('Path2D', class { lineTo() {} moveTo() {} closePath() {} quadraticCurveTo() {} });
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly changed: () => void) {}
    observe() { this.changed(); }
    disconnect() {}
  });
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private readonly changed: (entries: { isIntersecting: boolean }[]) => void) {}
    observe() { this.changed([{ isIntersecting: true }]); }
    disconnect() {}
  });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
});

afterEach(() => {
  for (const scene of mounted.splice(0)) scene.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, 'hidden');
});

function lead(...kinds: string[]): Resident {
  return {
    actor: {
      id: 'lead', threadId: 'thread-lead', name: 'Lead', provider: 'codex', parentId: null, link: 'root',
      status: 'running', startedAt: null, endedAt: null,
    },
    active: kinds.map((kind, i): Operation => ({ id: `${kind}-${i}`, actorId: 'lead', kind, label: kind, status: 'running' })),
    requests: 0,
    place: 0,
  };
}

type Options = { id?: string | null; paused?: boolean };

function mount(size = { width: 800, height: 600 }, bridge?: ReturnType<typeof crossing>, performanceCaveat = false) {
  const canvas = document.createElement('canvas');
  const context = vi.fn((type: string, options?: WebGLContextAttributes) =>
    type === 'webgl2' && !(performanceCaveat && options?.failIfMajorPerformanceCaveat) ? {} : null);
  Object.defineProperty(canvas, 'getContext', { value: context });
  document.body.append(canvas);
  mounted.push({ close() { canvas.remove(); } });
  Object.defineProperty(canvas, 'clientWidth', { get: () => size.width });
  Object.defineProperty(canvas, 'clientHeight', { get: () => size.height });
  canvas.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
  const walk = vi.fn();
  const show = vi.fn();
  const scene = mountWorld(canvas, show, () => {}, () => {}, walk, 7, bridge);
  mounted.push(scene);
  return { canvas, scene, walk, show, context };
}

function world(row: Resident, options: Options = {}) {
  const { canvas, scene } = mount();
  const view = new T.Scene();
  const camera = new T.PerspectiveCamera(50, 4 / 3, .055, 145);
  const surface = scene.streets(() => {
    surface.map.frame(camera, 'library', now, false, new Map(), new Map());
    surface.submit(view, camera, () => {});
  });
  mounted.push({ close() { dispose(view); } });
  surface.map.attach(group(view));
  const road = coastalRoute('library');
  const gate = road.position({ path: road.path, distance: road.length, side: 0, facing: 1 });
  surface.map.plan(new Map([[road.path, gate]]), new Map([[row.actor.id, road.path]]));
  surface.map.position(camera, gate.at, true);
  const update = (next: Resident, { id = null, paused = false }: Options = {}) => {
    const replay = next.recorded ? { moment: { time: 0, records: [] }, reducedMotion: true } : undefined;
    scene.update([[next]], id, false, paused, false, new Map(), null, replay);
  };
  update(row, options);
  return {
    update,
    scene,
    get view() { return rendered.get(canvas)!.scene; },
    get stations() {
      const names: string[] = [];
      this.view.traverse((part) => {
        if (part.name === 'file_search' || part.name === 'test') names.push(part.name);
      });
      return names;
    },
    get resident() {
      let rig: T.Object3D | undefined;
      this.view.traverse((part) => { if (part.userData.actorId === 'lead' && part.userData.threadId) rig = part; });
      return rig!;
    },
    get position() {
      return this.resident.position.clone();
    },
  };
}

const frameMs = 100;
let now = 0;
function step(count = 1) {
  for (let i = 0; i < count; i++) {
    now += frameMs;
    const due = frames;
    frames = [];
    for (const callback of due) callback(now);
  }
}

// Advance every mounted world together, including comparison scenes.
// The first two paints are reserved for input before the scene is submitted.
function firstFrame() {
  step(3);
}

function pendingCoastalPaint() {
  const worker = {
    postMessage: vi.fn(), terminate: vi.fn(),
    onmessage: null as ((event: MessageEvent<CoastalPaintReply>) => void) | null,
    onerror: null as (() => void) | null,
    onmessageerror: null as (() => void) | null,
  };
  vi.stubGlobal('Worker', class { constructor() { return worker; } });
  vi.stubGlobal('OffscreenCanvas', class {});
  const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const front = { workshop: 'worker.ts', hall: 'Local', growth: 1 } as const;
  const { scene: world, canvas } = mount();
  const surface = world.streets(() => coast.render());
  const coast = coastalScene(surface, front, surface.wake, vi.fn());
  return { worker, coast, surface, context, canvas };
}

it('submits the first street frame with both full-resolution paintings', () => {
  adapter = 'ANGLE (NVIDIA GeForce RTX)';
  const { worker, coast, surface, context, canvas } = pendingCoastalPaint();
  mounted.push({ close() { coast.close(); } });
  expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith(7);
  firstFrame();
  expect(rendered.has(canvas)).toBe(false);
  expect(canvas.dataset.scene).toBeUndefined();
  expect(frames).toHaveLength(0);
  const drawImage = vi.fn();
  context.mockReturnValue({ drawImage } as unknown as ReturnType<HTMLCanvasElement['getContext']>);
  const sky = { width: 2048, height: 1024, close: vi.fn() } as unknown as ImageBitmap;
  const paving = { width: 1024, height: 1024, close: vi.fn() } as unknown as ImageBitmap;
  worker.onmessage?.(new MessageEvent('message', { data: { sky, paving } }));
  expect(drawImage.mock.calls).toEqual([[sky, 0, 0], [paving, 0, 0]]);
  expect(sky.close).toHaveBeenCalledOnce();
  expect(paving.close).toHaveBeenCalledOnce();
  expect(worker.terminate).toHaveBeenCalledOnce();
  firstFrame();
  const scene = rendered.get(canvas)?.scene;
  expect(canvas.dataset.scene).toBe('street');
  expect(scene?.background).toMatchObject({ mapping: T.EquirectangularReflectionMapping, image: { width: 2048, height: 1024 } });
  expect(surface.renderer.shadowMap.enabled).toBe(true);
  const water = scene?.getObjectByProperty('isReflector', true) as T.Mesh<T.BufferGeometry, T.ShaderMaterial>;
  expect(water.material.defines.SINGLE_PASS).toBeUndefined();
});

it('cancels pending paint when the street closes before any frame', () => {
  const { worker, coast, surface, canvas } = pendingCoastalPaint();
  expect(coast.depart({ path: 'hall', distance: 0, side: 0, facing: 1 })).toBe(false);
  coast.close();
  surface.release();
  firstFrame();
  expect(worker.terminate).toHaveBeenCalledOnce();
  expect(worker.onmessage).toBeNull();
  expect(worker.onerror).toBeNull();
  expect(rendered.has(canvas)).toBe(false);
});

it('draws the same software scene if the paint worker fails', () => {
  adapter = 'ANGLE (SwiftShader Device)';
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const { worker, coast, surface, canvas } = pendingCoastalPaint();
  mounted.push({ close() { coast.close(); } });
  worker.onerror?.();
  firstFrame();
  expect(worker.terminate).toHaveBeenCalledOnce();
  expect(canvas.dataset.scene).toBeUndefined();
  step();
  expect(canvas.dataset.scene).toBe('street');
  expect(surface.renderer.shadowMap.enabled).toBe(false);
  const water = rendered.get(canvas)?.scene.getObjectByProperty('isReflector', true) as T.Mesh<T.BufferGeometry, T.ShaderMaterial>;
  expect(water.material.defines.SINGLE_PASS).toBe(1);
  expect(presentations.get(canvas)?.background).toBeInstanceOf(T.Color);
  step(2);
  expect(presentations.get(canvas)?.background).toMatchObject({ mapping: T.EquirectangularReflectionMapping });
});

it.each(['SwiftShader', appleParavirtualAdapter])('waits for the current street buffer on %s', name => {
  adapter = name;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  let resize!: () => void;
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: typeof resize) { resize = callback; }
    observe() { resize(); }
    disconnect() {}
  });
  vi.stubGlobal('devicePixelRatio', 2);
  const size = { width: 800, height: 600 };
  const { scene: world, canvas } = mount(size);
  const surface = world.streets(() => coast.render());
  const coast = coastalScene(surface, { workshop: 'Tools', hall: 'Local', growth: 1 }, surface.wake, vi.fn());
  mounted.push({ close() { coast.close(); } });
  coast.position({ path: 'hall', distance: 0, side: 0, facing: 1 }, 0, undefined, true);
  const gl = surface.renderer.getContext() as WebGL2RenderingContext;
  const wait = vi.spyOn(gl, 'clientWaitSync').mockReturnValue(gl.TIMEOUT_EXPIRED);
  firstFrame();
  expect(canvas.width).toBe(720);
  expect(canvas.height).toBe(540);
  expect(canvas.dataset.scene).toBeUndefined();
  expect(canvas.dataset.view).toBeUndefined();
  expect(rendered.has(canvas)).toBe(false);

  size.width = 600;
  size.height = 500;
  resize();
  step(3);
  expect(canvas.width).toBe(720);
  expect(rendered.has(canvas)).toBe(false);

  wait.mockReturnValueOnce(gl.CONDITION_SATISFIED);
  step();
  expect(rendered.has(canvas)).toBe(false);
  step(3);
  expect(canvas.dataset.scene).toBeUndefined();
  expect(canvas.width).toBe(600);
  expect(canvas.height).toBe(500);
  wait.mockReturnValueOnce(gl.ALREADY_SIGNALED);
  step();
  expect(canvas.dataset.scene).toBe('street');
  expect(canvas.dataset.view).toBe('map');
  expect(presentations.get(canvas)?.size).toEqual([600, 500]);

  rendered.clear();
  surface.wake();
  step();
  canvas.dispatchEvent(new Event('webglcontextlost'));
  expect(canvas.dataset.scene).toBeUndefined();
  expect(canvas.dataset.view).toBeUndefined();
  step();
  wait.mockReturnValue(gl.ALREADY_SIGNALED);
  canvas.dispatchEvent(new Event('webglcontextrestored'));
  firstFrame();
  expect(rendered.has(canvas)).toBe(false);
  expect(canvas.dataset.view).toBeUndefined();
  step();
  expect(canvas.dataset.scene).toBe('street');
  expect(canvas.dataset.view).toBe('map');
});

it.each(['SwiftShader', appleParavirtualAdapter, undefined])('clears the staged street across owners on %s', name => {
  adapter = name;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const bridge = crossing();
  const { scene: world, canvas, context } = mount(undefined, bridge, name === undefined);
  const surface = world.streets(() => coast.render());
  expect(surface.software).toBe(true);
  const front = { workshop: 'Tools', hall: 'Local', growth: 1 } as const;
  const coast = coastalScene(surface, front, surface.wake, vi.fn());
  const pose = { path: 'hall', distance: 0, side: 0, facing: 1 } as const;
  coast.position(pose, 0);
  firstFrame();
  step();
  expect(canvas.dataset.scene).toBe('street');
  expect(rendered.has(canvas)).toBe(true);

  const gl = surface.renderer.getContext() as WebGL2RenderingContext;
  const wait = vi.spyOn(gl, 'clientWaitSync').mockReturnValue(gl.TIMEOUT_EXPIRED);
  world.presence({ actorId: 'lead', state: 'composing' });
  step();
  expect(coast.depart(pose)).toBe(true);
  expect(canvas.style.visibility).toBe('hidden');
  expect(canvas.dataset.scene).toBeUndefined();
  expect(rendered.has(canvas)).toBe(false);
  surface.release(true, coast.close(true));
  world.close();

  const successor = mountWorld(canvas, vi.fn(), vi.fn(), vi.fn(), vi.fn(), 7, bridge);
  mounted.push(successor);
  const next = successor.streets(() => nextCoast.render());
  expect(next.software).toBe(true);
  expect(context).toHaveBeenCalledOnce();
  const nextCoast = coastalScene(next, front, next.wake, vi.fn());
  mounted.push({ close() { nextCoast.close(); } });
  expect(next.renderer).toBe(surface.renderer);
  step(3);
  wait.mockReturnValue(gl.CONDITION_SATISFIED);
  firstFrame();
  expect(canvas.dataset.scene).toBeUndefined();
  expect(rendered.has(canvas)).toBe(false);
  step();
  expect(canvas.dataset.scene).toBe('street');
  expect(canvas.dataset.operator).toBeUndefined();
  expect(canvas.style.visibility).toBe('');
});

function gpuScene(world: ReturnType<typeof mountWorld>, view: T.Scene) {
  const camera = new T.PerspectiveCamera();
  const surface = world.streets(() => drawResources(surface.renderer).draw(view, camera));
  return surface;
}

function recordResources(renderer: T.WebGLRenderer, spritesOnly = false) {
  const buffers = new Set<WebGLBuffer>();
  const gl = Object.assign(renderer.getContext(), {
    createBuffer() {
      const buffer = {};
      buffers.add(buffer);
      return buffer;
    },
    bindBuffer() {}, bufferData() {},
    deleteBuffer(buffer: WebGLBuffer) { buffers.delete(buffer); },
  });
  const info = new WebGLInfo(gl);
  const attributes = new WebGLAttributes(gl);
  const remove = vi.spyOn(attributes, 'remove');
  // The installed Three types omit WebGLGeometries' binding-state argument and
  // the release hook WebGLObjects calls when an instanced mesh is disposed.
  const bindingStates = { releaseStatesOfGeometry() {}, releaseStatesOfObject() {} };
  const registry = Reflect.construct(WebGLGeometries, [gl, attributes, info, bindingStates]);
  const objects: WebGLObjects = Reflect.construct(WebGLObjects, [gl, registry, attributes, bindingStates, info]);
  const resources = new Map<T.BufferGeometry | T.Material | T.Texture, ReturnType<typeof vi.fn>>();
  function record(resource: T.BufferGeometry | T.Material | T.Texture) {
    if (resources.has(resource)) return;
    const released = vi.fn();
    resource.addEventListener('dispose', released);
    resources.set(resource, released);
  }
  const render = vi.spyOn(renderer, 'render').mockImplementation(scene => {
    info.render.frame++;
    scene.traverse(part => {
      if (!(part instanceof T.Sprite || (!spritesOnly && part instanceof T.Mesh))) return;
      record(objects.update(part));
      for (const material of Array.isArray(part.material) ? part.material : [part.material]) {
        record(material);
        for (const value of Object.values(material)) if (value instanceof T.Texture) record(value);
      }
    });
  });
  return { info, remove, render, resources, buffers };
}

it('releases each of twenty retiring renderers while another world keeps its buffers', () => {
  function open() {
    const { scene: world } = mount();
    const view = new T.Scene();
    const part = box(view, paintSurface('stone'), 0, 0, 0, 1, 1, 1);
    const lamp = lamps(view);
    const surface = gpuScene(world, view);
    const probe = recordResources(surface.renderer);
    firstFrame();
    expect(probe.info.memory.geometries).toBe(2);
    expect(probe.resources.size).toBe(8);
    expect(probe.buffers.size).toBeGreaterThan(0);
    expect(lamp.sprite.geometry).toBe(lamp.geometry);
    expect(probe.resources.has(lamp.geometry)).toBe(false);
    expect(probe.resources.has(lamp.material)).toBe(true);
    expect(probe.resources.has(lamp.map)).toBe(true);
    return { part, lamp, probe, surface, close() { dispose(view); world.close(); } };
  }
  const a = open();
  const disposeSource = vi.spyOn(a.lamp.geometry, 'dispose');
  for (let i = 0; i < 20; i++) {
    const b = open();
    expect(b.part.geometry).toBe(a.part.geometry);
    expect(b.part.material).toBe(a.part.material);
    expect(b.lamp.geometry).toBe(a.lamp.geometry);
    expect(b.lamp.material).not.toBe(a.lamp.material);
    expect(b.lamp.map).not.toBe(a.lamp.map);
    dispose(b.lamp.town);
    b.close();
    b.close();
    expect(b.probe.info.memory.geometries).toBe(0);
    expect(b.probe.buffers.size).toBe(0);
    for (const released of b.probe.resources.values()) expect(released).toHaveBeenCalledOnce();
    a.surface.wake();
    step();
    expect(a.probe.info.memory.geometries).toBe(2);
    expect(a.probe.resources.size).toBe(8);
    expect(a.lamp.sprite.geometry).toBe(a.lamp.geometry);
    expect(a.probe.remove).not.toHaveBeenCalled();
    for (const released of a.probe.resources.values()) expect(released).not.toHaveBeenCalled();
  }
  expect(a.probe.render).toHaveBeenCalledTimes(21);
  expect(a.probe.resources.has(a.part.geometry)).toBe(false);
  a.close();
  expect(disposeSource).not.toHaveBeenCalled();
  expect(a.probe.buffers.size).toBe(0);
  expect(a.probe.info.memory.geometries).toBe(0);
  for (const released of a.probe.resources.values()) expect(released).toHaveBeenCalledOnce();
});

function lamps(view: T.Scene) {
  const town = group(view);
  const post = group(town);
  post.name = 'lantern-post';
  group(town).name = 'lantern';
  lamplight(town, undefined, 1);
  const sprite = post.children[0];
  if (!(sprite instanceof T.Sprite) || !sprite.material.map) throw new Error('Missing lamp glow');
  return { town, sprite, geometry: sprite.geometry, material: sprite.material, map: sprite.material.map };
}

it('restores lamp geometry after a failed draw and evicts it when the last lamp leaves', () => {
  const { scene: world } = mount();
  const view = new T.Scene();
  const lamp = lamps(view);
  const surface = gpuScene(world, view);
  const probe = recordResources(surface.renderer);
  const draw = probe.render.getMockImplementation()!;
  probe.render.mockImplementationOnce((scene, camera) => {
    draw(scene, camera);
    throw new Error('draw failed');
  });
  expect(() => drawResources(surface.renderer).draw(view, new T.Camera())).toThrow('draw failed');
  expect(lamp.sprite.geometry).toBe(lamp.geometry);
  expect(probe.resources.has(lamp.geometry)).toBe(false);
  expect(probe.info.memory.geometries).toBe(1);
  firstFrame();
  expect(lamp.sprite.geometry).toBe(lamp.geometry);
  expect(probe.resources.size).toBe(3);
  expect(probe.remove).not.toHaveBeenCalled();

  dispose(lamp.town);
  surface.wake();
  step();
  expect(probe.info.memory.geometries).toBe(0);
  for (const released of probe.resources.values()) expect(released).toHaveBeenCalledOnce();
  const replacement = lamps(view);
  surface.wake();
  step();
  expect(replacement.sprite.geometry).toBe(lamp.geometry);
  expect(probe.info.memory.geometries).toBe(1);
  expect(probe.resources.size).toBe(6);
  dispose(view);
  world.close();
  expect(probe.info.memory.geometries).toBe(0);
  for (const released of probe.resources.values()) expect(released).toHaveBeenCalledOnce();
});

it('retains the public coast lamps across a canvas transfer and retires them on expiry', () => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const bridge = crossing();
  const { canvas, scene: world } = mount(undefined, bridge);
  document.body.append(canvas);
  const front = { workshop: 'worker.ts', hall: 'Local', growth: 1 } as const;
  try {
    const surface = world.streets(() => coast.render());
    const coast = coastalScene(surface, front, surface.wake, vi.fn());
    const probe = recordResources(surface.renderer, true);
    firstFrame();
    expect(probe.info.memory.geometries).toBe(1);
    const retained = coast.close(true)!;
    const lamp = retained.scene.getObjectByProperty('isSprite', true) as T.Sprite;
    const geometry = lamp.geometry;
    const material = lamp.material;
    const map = material.map!;
    expect(probe.resources.has(geometry)).toBe(false);
    surface.release(true, retained);
    world.close();
    expect(bridge.canvas).toBe(canvas);
    const successor = mountWorld(canvas, vi.fn(), vi.fn(), vi.fn(), vi.fn(), 7, bridge);
    mounted.push(successor);
    const transferred = successor.streets(() => next.render());
    expect(transferred.coast).toBe(retained);
    const next = coastalScene(transferred, front, transferred.wake, vi.fn());
    vi.advanceTimersByTime(21000);
    firstFrame();
    expect(probe.render).toHaveBeenCalledTimes(2);
    expect(surface.renderer.compile).toHaveBeenCalledTimes(passes);
    expect(lamp.geometry).toBe(geometry);
    expect(probe.remove).not.toHaveBeenCalled();
    expect(probe.info.memory.geometries).toBe(1);
    expect(probe.resources.get(material)).not.toHaveBeenCalled();
    expect(probe.resources.get(map)).not.toHaveBeenCalled();

    transferred.release(true, next.close(true));
    successor.close();
    expect(probe.info.memory.geometries).toBe(1);
    vi.advanceTimersByTime(21000);
    expect(bridge.canvas).toBeUndefined();
    expect(probe.info.memory.geometries).toBe(0);
    expect(probe.buffers.size).toBe(0);
    for (const released of probe.resources.values()) expect(released).toHaveBeenCalledOnce();
  } finally {
    canvas.remove();
    bridge.release();
    vi.useRealTimers();
  }
});

it('drops draw copies of removed scenery without rebuilding the remaining buffers', () => {
  const { scene: world } = mount();
  const view = new T.Scene();
  box(view, paintSurface('stone'), 0, 0, 0, 1, 1, 1);
  const removable = group(view);
  box(removable, paintSurface('timber'), 0, 0, 0, 1, 1, 1);
  const surface = gpuScene(world, view);
  const probe = recordResources(surface.renderer);
  firstFrame();
  expect(probe.resources.size).toBe(9);
  dispose(removable);
  surface.wake();
  step();
  expect(probe.info.memory.geometries).toBe(1);
  expect(probe.remove).not.toHaveBeenCalled();
  expect([...probe.resources.values()].filter(release => release.mock.calls.length)).toHaveLength(4);
  dispose(view);
  world.close();
  for (const released of probe.resources.values()) expect(released).toHaveBeenCalledOnce();
});

it('reuses mixed material bindings and restores the original list after a failed draw', () => {
  const { scene: world } = mount();
  const view = new T.Scene();
  const owned = new T.MeshBasicMaterial();
  const template = paintSurface('stone');
  const source = [owned, template];
  const part = new T.Mesh(new T.BoxGeometry(), source);
  view.add(part);
  const surface = gpuScene(world, view);
  let bound: T.Material[] | undefined;
  const render = vi.spyOn(surface.renderer, 'render').mockImplementation(() => {
    expect(part.material).not.toBe(source);
    expect(part.material).toHaveLength(2);
    expect(part.material[0]).toBe(owned);
    expect(part.material[1]).toBeInstanceOf(T.Material);
    expect(part.material[1]).not.toBe(template);
    if (!bound) {
      bound = part.material;
      throw new Error('draw failed');
    }
    expect(part.material).toBe(bound);
  });
  expect(() => drawResources(surface.renderer).draw(view, new T.Camera())).toThrow('draw failed');
  expect(part.material).toBe(source);
  firstFrame();
  expect(render).toHaveBeenCalledTimes(2);
  expect(part.material).toBe(source);
  dispose(view);
  world.close();
});

it('draws changes to a world-owned material and its texture on the next frame', () => {
  const { scene: world } = mount();
  const view = new T.Scene();
  const map = new T.Texture();
  const material = new T.MeshBasicMaterial({ map, transparent: true });
  const part = box(view, material, 0, 0, 0, 1, 1, 1);
  const surface = gpuScene(world, view);
  const appearance: [string, number, number, number][] = [];
  vi.spyOn(surface.renderer, 'render').mockImplementation(() => {
    expect(part.material).toBe(material);
    expect(material.map).toBe(map);
    appearance.push([material.color.getHexString(), material.opacity, map.offset.x, map.version]);
  });
  firstFrame();
  material.color.set('#aa8844');
  material.opacity = .4;
  map.offset.x = .25;
  map.needsUpdate = true;
  surface.wake();
  step();
  expect(appearance).toEqual([['ffffff', 1, 0, 0], ['aa8844', .4, .25, 1]]);
  dispose(view);
  world.close();
});

it('keeps draw copies and the loaded street kit during canvas transfer and releases them on expiry', async () => {
  const streets = await geometryBytes('streets');
  vi.stubGlobal('fetch', async () => new Response(streets));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const bridge = crossing();
  const { canvas, scene: world } = mount(undefined, bridge);
  document.body.append(canvas);
  try {
    const view = new T.Scene();
    box(view, paintSurface('stone'), 0, 0, 0, 1, 1, 1);
    const surface = gpuScene(world, view);
    const { renderer, kit } = surface;
    const closeKit = vi.spyOn(kit, 'close');
    const closeRenderer = vi.spyOn(renderer, 'dispose');
    const loseContext = vi.spyOn(renderer, 'forceContextLoss');
    const home = (await kit.load())!('cottage');
    const facade = home.getObjectByProperty('isMesh', true) as T.Mesh;
    view.add(home);
    const probe = recordResources(renderer);
    firstFrame();
    expect(probe.info.memory.geometries).toBeGreaterThan(1);
    expect(probe.resources.has(facade.geometry)).toBe(true);

    surface.release(true);
    world.close();
    world.close();
    expect(bridge.canvas).toBe(canvas);
    expect(closeKit).not.toHaveBeenCalled();
    const successor = mountWorld(canvas, vi.fn(), vi.fn(), vi.fn(), vi.fn(), 7, bridge);
    mounted.push(successor);
    const transferred = gpuScene(successor, view);
    expect(transferred.renderer).toBe(renderer);
    expect(transferred.kit).toBe(kit);
    expect(bridge.canvas).toBeUndefined();
    const count = probe.resources.size;
    vi.advanceTimersByTime(21000);
    firstFrame();
    expect(probe.resources.size).toBe(count);
    expect(probe.remove).not.toHaveBeenCalled();

    transferred.release(true);
    successor.close();
    vi.advanceTimersByTime(21000);
    bridge.release();
    expect(bridge.canvas).toBeUndefined();
    expect(closeKit).toHaveBeenCalledOnce();
    expect(closeRenderer).toHaveBeenCalledOnce();
    expect(loseContext).toHaveBeenCalledOnce();
    expect(probe.info.memory.geometries).toBe(0);
    for (const released of probe.resources.values()) expect(released).toHaveBeenCalledOnce();
  } finally {
    canvas.remove();
    bridge.release();
    vi.useRealTimers();
  }
});

function trace(subject: ReturnType<typeof world>, count: number) {
  const points = [subject.position];
  for (let i = 0; i < count; i++) {
    step();
    points.push(subject.position);
  }
  return points;
}

const largestStride = (points: T.Vector3[]) =>
  Math.max(...points.slice(1).map((p, i) => Math.hypot(p.x - points[i]!.x, p.z - points[i]!.z)));

function untilAway(subject: ReturnType<typeof world>, gate: T.Vector3, distance: number) {
  for (let i = 0; i < 200 && subject.position.distanceTo(gate) < distance; i++) step();
  expect(subject.position.distanceTo(gate)).toBeGreaterThan(distance);
}

const maxWalkingUnitsPerSecond = 4.5;
const walkingStride = maxWalkingUnitsPerSecond * frameMs / 1000;

function alongside(subject: ReturnType<typeof world>, control: ReturnType<typeof world>, count: number) {
  for (let i = 0; i < count; i++) {
    step();
    expect(subject.position.distanceTo(control.position)).toBeLessThan(1e-9);
  }
}

it('leaves room for input after a slow draw and resumes with the latest activity', () => {
  const subject = world(lead('file_search'));
  firstFrame();
  expect(subject.stations).toContain('file_search');
  rendered.clear();
  now += 1000;
  step();
  expect(rendered.size).toBe(0);
  subject.update(lead('test'));
  step();
  expect(subject.stations).toContain('test');
  expect(subject.stations).not.toContain('file_search');
});

it('suspends a hidden street, coalesces its return and ignores late resizes after release', () => {
  let intersect!: (entries: { isIntersecting: boolean }[]) => void;
  let resize!: () => void;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: typeof intersect) { intersect = callback; }
    observe() {}
    disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: typeof resize) { resize = callback; }
    observe() { resize(); }
    disconnect() {}
  });
  const pending = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => {
    pending.set(id, fn);
    return id++;
  });
  vi.stubGlobal('cancelAnimationFrame', (key: number) => pending.delete(key));
  function paint() {
    const callbacks = [...pending.values()];
    pending.clear();
    now += frameMs;
    for (const callback of callbacks) callback(now);
  }
  const size = { width: 800, height: 600 };
  const { scene } = mount(size);
  const draw = vi.fn();
  const surface = scene.streets(draw);
  const buffer = vi.spyOn(surface.renderer, 'setDrawingBufferSize');
  const wait = vi.spyOn(surface.renderer.getContext() as WebGL2RenderingContext, 'clientWaitSync');
  intersect([{ isIntersecting: true }]);
  surface.wake();
  expect(pending.size).toBe(1);
  paint();
  paint();
  paint();
  expect(draw).toHaveBeenCalledOnce();
  expect(pending.size).toBe(1);
  intersect([{ isIntersecting: true }, { isIntersecting: false }]);
  expect(pending.size).toBe(0);
  hidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
  intersect([{ isIntersecting: true }]);
  surface.wake();
  surface.wake();
  now += 60_000;
  expect(pending.size).toBe(0);
  expect(wait).not.toHaveBeenCalled();
  hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  paint();
  expect(draw).toHaveBeenCalledTimes(2);
  paint();
  resize();
  expect(pending.size).toBe(0);
  expect(buffer).not.toHaveBeenCalled();
  surface.wake();
  surface.release();
  expect(pending.size).toBe(0);
  scene.close();
  size.width = 400;
  resize();
  expect(buffer).not.toHaveBeenCalled();
  expect(pending.size).toBe(0);
});

it.each([undefined, 'ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)'])('keeps the full street on %s', name => {
  adapter = name;
  const { scene } = mount();
  const redraw = vi.fn();
  const view = scene.streets(redraw);
  expect(view.software).toBe(false);
  expect(view.renderer.shadowMap.enabled).toBe(true);
  view.wake();
  step(2);
  expect(redraw).not.toHaveBeenCalled();
  step();
  expect(redraw).toHaveBeenCalledOnce();
  step();
  expect(frames).toHaveLength(0);
  now += 1000;
  view.wake();
  step();
  expect(redraw).toHaveBeenCalledTimes(2);
});

it('reuses the cleared crossing until a replacement street actually draws', () => {
  const { scene, canvas } = mount();
  document.body.append(canvas);
  const first = scene.streets(vi.fn());
  firstFrame();
  expect(first.neutralFrame).toBe(false);
  first.release(true);
  const replay = scene.streets(vi.fn());
  expect(replay.neutralFrame).toBe(true);
  replay.release(true);
  const draw = vi.fn();
  const admitted = scene.streets(draw);
  expect(admitted.neutralFrame).toBe(true);
  firstFrame();
  expect(draw).toHaveBeenCalledOnce();
  expect(admitted.neutralFrame).toBe(false);
  admitted.release();
  canvas.remove();
});

it.each([undefined, 'SwiftShader'])('keeps a concealed frame off the screen until the next draw on %s', name => {
  adapter = name;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const { scene, canvas } = mount();
  const view = new T.Scene(), camera = new T.PerspectiveCamera();
  const presented = vi.fn(() => { canvas.dataset.scene = 'file'; });
  const surface = scene.streets(() => surface.submit(view, camera, presented));
  step(12);
  expect(presented).toHaveBeenCalled();
  expect(canvas.style.visibility).toBe('');
  surface.conceal();
  expect([canvas.style.visibility, canvas.dataset.scene]).toEqual(['hidden', undefined]);
  now += 1000;
  surface.wake();
  step(6);
  expect([canvas.style.visibility, canvas.dataset.scene]).toEqual(['', 'file']);
});

it('leaves the software warmup paints free for input before the first shared frame', () => {
  adapter = 'SwiftShader';
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const subject = world(lead());
  step(2);
  expect(rendered.size).toBe(0);
  step();
  expect(rendered.size).toBe(0);
  step();
  expect(subject.resident.userData.actorId).toBe('lead');
});

it('does not charge software warmup for time spent elsewhere before visiting the street', () => {
  adapter = 'SwiftShader';
  now = 60_000;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const { scene } = mount();
  const draw = vi.fn();
  scene.streets(draw).wake();
  step(2);
  expect(draw).not.toHaveBeenCalled();
  step();
  expect(draw).toHaveBeenCalledOnce();
});

it('submits the latest pose once cold street shaders finish linking', () => {
  parallel = true;
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const { scene: world, canvas } = mount();
  const front = { workshop: 'Tools', hall: 'Local', growth: 1 } as const;
  const surface = world.streets(() => coast.render());
  const coast = coastalScene(surface, front, surface.wake, vi.fn());
  mounted.push({ close() { coast.close(); } });
  const { renderer } = surface;
  const gl = renderer.getContext() as WebGL2RenderingContext;
  const fence = vi.spyOn(gl, 'fenceSync');
  const pose = { path: 'hall', distance: 0, side: 0, facing: 1 } as const;
  coast.position(pose, 0);
  firstFrame();
  expect(renderer.compile).toHaveBeenCalledTimes(passes);
  expect(rendered.has(canvas)).toBe(false);
  expect(canvas.dataset.scene).toBeUndefined();
  expect(fence).not.toHaveBeenCalled();
  const next = { ...pose, distance: 2 };
  coast.position(next, 0);
  surface.wake();
  step(3);
  const program = renderer.info.programs![0]!.program;
  expect(gl.getProgramParameter).toHaveBeenCalledWith(program, completion);
  expect(renderer.compile).toHaveBeenCalledTimes(passes);
  expect(rendered.has(canvas)).toBe(false);
  vi.mocked(gl.getProgramParameter).mockReturnValue(true);
  step();
  expect(fence).toHaveBeenCalledOnce();
  expect(canvas.dataset.scene).toBe('street');
  const actor = rendered.get(canvas)!.scene.getObjectByName('actor')!;
  expect(actor.position).toEqual(coastalRoute('hall').position(next).at);
});

it('names the operator on the canvas only after a frame draws that presence', () => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const { scene: world, canvas } = mount();
  const surface = world.streets(() => coast.render());
  const coast = coastalScene(surface, { workshop: 'Tools', hall: 'Local', growth: 1 }, surface.wake, vi.fn());
  coast.position({ path: 'hall', distance: 0, side: 0, facing: 1 }, 0);
  firstFrame();
  expect(canvas.dataset.scene).toBe('street');
  expect(canvas.dataset.operator).toBeUndefined();
  world.presence({ actorId: 'lead', state: 'focused' });
  expect(canvas.dataset.operator).toBeUndefined();
  step();
  expect(canvas.dataset.operator).toBe('focused');
  world.presence({ actorId: 'lead', state: 'composing' });
  expect(canvas.dataset.operator).toBe('focused');
  step();
  expect(canvas.dataset.operator).toBe('composing');
  world.presence();
  step();
  expect(canvas.dataset.operator).toBeUndefined();
  world.presence({ actorId: 'lead', state: 'focused' });
  step();
  expect(canvas.dataset.operator).toBe('focused');
  canvas.dispatchEvent(new Event('webglcontextlost'));
  expect(canvas.dataset.operator).toBeUndefined();
  canvas.dispatchEvent(new Event('webglcontextrestored'));
  firstFrame();
  expect(canvas.dataset.operator).toBe('focused');
  coast.close();
  expect(canvas.dataset.operator).toBeUndefined();
});

it('can leave before the first draw without forcing shader links in teardown', () => {
  parallel = true;
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const { scene: world, canvas } = mount();
  const surface = world.streets(() => coast.render());
  const coast = coastalScene(surface, { workshop: 'Tools', hall: 'Local', growth: 1 }, surface.wake, vi.fn());
  const pose = { path: 'hall', distance: 0, side: 0, facing: 1 } as const;
  coast.position(pose, 0);
  step(2);
  expect(coast.depart(pose)).toBe(true);
  surface.release(true, coast.close(true));
  world.close();
  step(5);
  expect(rendered.has(canvas)).toBe(false);
  expect(frames).toHaveLength(0);
});

it('holds the last view and every building’s trim when the next surface resumes the walk', () => {
  const bridge = crossing();
  const { scene: world, canvas } = mount(undefined, bridge);
  document.body.append(canvas);
  const surface = world.streets(() => coast.render());
  const front = { workshop: 'Tools', hall: 'Local', growth: 1 } as const;
  const coast = coastalScene(surface, front, surface.wake, vi.fn());
  const draw = vi.spyOn(drawResources(surface.renderer), 'draw');
  const view = () => {
    const camera = draw.mock.lastCall![1] as T.PerspectiveCamera;
    return [...camera.position.toArray(), ...camera.quaternion.toArray(), camera.fov].map(n => +n.toFixed(6));
  };
  const pose = { path: 'hall', distance: 1, side: 0, facing: 1 } as const, look = { yaw: .4, pitch: .1 };
  try {
    coast.position(pose, 0, look);
    firstFrame();
    coast.render();
    const seen = view(), scene = draw.mock.lastCall![0], drawn = draw.mock.calls.length;
    expect(coast.depart(pose, { look, keys: ['ArrowUp'] })).toBe(true);
    expect(draw.mock.calls.length).toBeGreaterThan(drawn);
    expect(view()).toEqual(seen);
    surface.release(true, coast.close(true));
    world.close();
    expect(bridge.stance).toMatchObject({ pose, look, keys: ['ArrowUp'], seed: surface.seed });

    const successor = mountWorld(canvas, vi.fn(), vi.fn(), vi.fn(), vi.fn(), surface.seed + 1, bridge);
    mounted.push(successor);
    const next = successor.streets(() => nextCoast.render());
    const nextCoast = coastalScene(next, front, next.wake, vi.fn());
    mounted.push({ close() { nextCoast.close(); } });
    nextCoast.position(pose, 0, look);
    nextCoast.render();
    expect(draw.mock.lastCall![0]).toBe(scene);
    expect(view()).toEqual(seen);
  } finally {
    canvas.remove();
    bridge.release();
  }
});

it('keeps the in-flight GPU fence across remount without relinking the retained coast', () => {
  parallel = true;
  const bridge = crossing();
  const { scene: world, canvas } = mount(undefined, bridge);
  document.body.append(canvas);
  const view = new T.Scene();
  const camera = new T.PerspectiveCamera();
  const draw = vi.fn();
  const first = world.streets(draw);
  first.prepare(view, camera);
  const { renderer } = first;
  const gl = renderer.getContext() as WebGL2RenderingContext;
  vi.mocked(gl.getProgramParameter).mockReturnValue(true);
  const wait = vi.spyOn(gl, 'clientWaitSync').mockReturnValue(gl.TIMEOUT_EXPIRED);
  const retire = vi.spyOn(gl, 'deleteSync');
  const fence = vi.spyOn(gl, 'fenceSync');
  const resize = vi.spyOn(renderer, 'setDrawingBufferSize');
  try {
    firstFrame();
    expect(draw).toHaveBeenCalledOnce();
    first.release(true);
    const departure = fence.mock.results.at(-1)!.value;
    world.close();
    expect(retire).not.toHaveBeenCalledWith(departure);
    const successor = mountWorld(canvas, vi.fn(), vi.fn(), vi.fn(), vi.fn(), 7, bridge);
    mounted.push(successor);
    const next = successor.streets(draw);
    next.prepare(view, camera);
    next.wake();
    step(6);
    expect(wait).toHaveBeenCalledWith(departure, 0, 0);
    expect(draw).toHaveBeenCalledOnce();
    expect(resize).not.toHaveBeenCalled();
    wait.mockReturnValue(0x911a);
    firstFrame();
    expect(retire).toHaveBeenCalledWith(departure);
    expect(draw).toHaveBeenCalledTimes(2);
    expect(renderer.compile).toHaveBeenCalledTimes(passes);
    expect(vi.mocked(gl.getProgramParameter).mock.calls.filter(([, name]) => name === completion)).toHaveLength(passes);

    // A fresh street on this renderer owns different materials.
    next.release(true);
    const replacement = successor.streets(draw);
    replacement.prepare(new T.Scene(), camera);
    firstFrame();
    expect(renderer.compile).toHaveBeenCalledTimes(2 * passes);
    expect(draw).toHaveBeenCalledTimes(3);
  } finally {
    canvas.remove();
    bridge.release();
  }
});

it('reports a shader that failed to link, with its material, once its driver has finished', () => {
  parallel = true;
  const { scene: world } = mount();
  const surface = world.streets(vi.fn());
  surface.prepare(new T.Scene(), new T.PerspectiveCamera());
  const { renderer } = surface;
  const gl = renderer.getContext() as WebGL2RenderingContext;
  const failure = vi.spyOn(console, 'error').mockImplementation(() => {});
  const road = { id: 'road' }, slow = { id: 'slow' };
  let finished = false;
  vi.mocked(gl.getProgramParameter).mockReturnValue(true);
  firstFrame();
  expect(failure).not.toHaveBeenCalled();
  (renderer.info.programs as unknown[]).push({ program: road, name: 'broken-road', type: 'ShaderMaterial' }, { program: slow, name: '', type: 'MeshBasicMaterial' });
  gl.getProgramInfoLog = () => "ERROR: 0:57: 'nope'";
  vi.mocked(gl.getProgramParameter).mockImplementation((program, name) =>
    name === completion ? program !== slow || finished : program !== road);
  surface.wake();
  step(4);
  expect(failure.mock.calls).toEqual([[`Shader for ShaderMaterial "broken-road" failed to link. ERROR: 0:57: 'nope'`]]);
  // An unfinished program is asked again on later frames, never waited for.
  expect(gl.getProgramParameter).not.toHaveBeenCalledWith(slow, gl.LINK_STATUS);
  finished = true;
  step(4);
  expect(gl.getProgramParameter).toHaveBeenCalledWith(slow, gl.LINK_STATUS);
  expect(failure).toHaveBeenCalledOnce();
  vi.mocked(gl.getProgramParameter).mockClear();
  surface.wake();
  step(4);
  expect(gl.getProgramParameter).not.toHaveBeenCalled();
});

it('raises the coast in steps and retires what stands when the walk closes between them', () => {
  const steps = raiseCoast(7, true, vi.fn());
  for (let i = 0; i < 4; i++) expect(steps.next().done).toBe(false);
  const retired = vi.spyOn(T.BufferGeometry.prototype, 'dispose').mockClear();
  steps.return(undefined as never);
  expect(retired).toHaveBeenCalled();
  expect(steps.next()).toEqual({ done: true, value: undefined });
});

it('links the programs of the mirrored canal and of late paint before the first draw', () => {
  parallel = true;
  const { scene: world } = mount();
  const view = new T.Scene();
  const camera = new T.PerspectiveCamera();
  const draw = vi.fn();
  const surface = world.streets(draw);
  let painted = false;
  surface.waitForPaint(() => painted);
  surface.prepare(view, camera);
  const { renderer } = surface;
  const gl = renderer.getContext() as WebGL2RenderingContext;
  const targets: unknown[] = [];
  let target: unknown = null;
  const setTarget = renderer.setRenderTarget.bind(renderer);
  vi.spyOn(renderer, 'setRenderTarget').mockImplementation(next => { target = next; setTarget(next); });
  const compile = vi.mocked(renderer.compile).getMockImplementation()!;
  vi.mocked(renderer.compile).mockImplementation((...args) => { targets.push(target); return compile(...args); });
  // A removed shadow type is replaced at the first draw, which links every prepared program again.
  expect(renderer.shadowMap.type).toBe(T.PCFShadowMap);
  // Three's own check reads every program's log and waits for the GPU.
  expect(renderer.debug.checkShaderErrors).toBe(false);
  vi.mocked(gl.getProgramParameter).mockReturnValue(true);
  firstFrame();
  expect(targets).toEqual([null, expect.any(T.WebGLRenderTarget)]);
  expect(draw).not.toHaveBeenCalled();
  painted = true;
  vi.mocked(gl.getProgramParameter).mockReturnValue(false);
  surface.wake();
  step(6);
  expect(targets).toHaveLength(4);
  expect(draw).not.toHaveBeenCalled();
  vi.mocked(gl.getProgramParameter).mockReturnValue(true);
  firstFrame();
  expect(draw).toHaveBeenCalledOnce();
  expect(renderer.compile).toHaveBeenCalledTimes(2 * passes);
});

it('keeps the last picture while a room links, and draws at once when it is left or the walk departs', () => {
  parallel = true;
  const { scene: world } = mount();
  const view = new T.Scene(), camera = new T.PerspectiveCamera(), shown = vi.fn();
  const render = () => surface.submit(view, camera, shown);
  const surface = world.streets(render);
  const { renderer } = surface;
  const linked = vi.mocked((renderer.getContext() as WebGL2RenderingContext).getProgramParameter);
  linked.mockReturnValue(false);
  firstFrame();
  step(3);
  // Nothing is drawn yet, so a departure has nothing to clear.
  expect(shown).not.toHaveBeenCalled();
  expect(surface.neutralFrame).toBe(true);
  linked.mockReturnValue(true);
  step(2);
  expect(shown).toHaveBeenCalledOnce();
  expect(surface.neutralFrame).toBe(false);

  const enter = () => {
    linked.mockReturnValue(false);
    surface.furnished(true);
    surface.wake();
    step(4);
  };
  enter();
  expect(shown).toHaveBeenCalledOnce();
  linked.mockReturnValue(true);
  step(2);
  expect(shown).toHaveBeenCalledTimes(2);

  enter();
  surface.furnished(false);
  surface.wake();
  step(2);
  expect(shown).toHaveBeenCalledTimes(3);

  enter();
  render();
  expect(shown).toHaveBeenCalledTimes(4);
});

it('abandons stale shader polls and GPU fences when the WebGL context is lost', () => {
  parallel = true;
  const { scene: world, canvas } = mount();
  const view = new T.Scene();
  const camera = new T.PerspectiveCamera();
  const draw = vi.fn(() => { canvas.dataset.scene = 'street'; });
  const surface = world.streets(draw);
  surface.prepare(view, camera);
  const { renderer } = surface;
  const gl = renderer.getContext() as WebGL2RenderingContext;
  const wait = vi.spyOn(gl, 'clientWaitSync');
  firstFrame();
  expect(draw).not.toHaveBeenCalled();
  expect(gl.getProgramParameter).toHaveBeenCalledOnce();
  canvas.dispatchEvent(new Event('webglcontextlost'));
  surface.wake();
  step(4);
  expect(frames).toHaveLength(0);
  expect(gl.getProgramParameter).toHaveBeenCalledOnce();

  // Three creates a new program registry before notifying the owner.
  renderer.info = new WebGLInfo(gl);
  renderer.info.programs = [];
  vi.mocked(gl.getProgramParameter).mockReturnValue(true);
  canvas.dispatchEvent(new Event('webglcontextrestored'));
  firstFrame();
  expect(renderer.compile).toHaveBeenCalledTimes(2 * passes);
  expect(draw).toHaveBeenCalledOnce();
  expect(canvas.dataset.scene).toBe('street');
  canvas.dispatchEvent(new Event('webglcontextlost'));
  expect(canvas.dataset.scene).toBeUndefined();
  step(3);
  expect(wait).not.toHaveBeenCalled();
  world.close();
  canvas.dispatchEvent(new Event('webglcontextrestored'));
  expect(frames).toHaveLength(0);
});

it('allows input between slow software frames and coalesces pending street draws', () => {
  adapter = 'ANGLE (Google, Vulkan 1.3 (SwiftShader Device (Subzero)))';
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  const { scene } = mount();
  const redraw = vi.fn();
  const view = scene.streets(redraw);
  expect(view.software).toBe(true);
  expect(view.renderer.shadowMap.enabled).toBe(false);
  view.wake();
  step();
  // Asset preparation consumes 200 ms after the frame timestamp is taken.
  clock.mockReturnValueOnce(now + frameMs + 200);
  step();
  now += 200 - frameMs;
  step();
  expect(redraw).not.toHaveBeenCalled();
  step();
  expect(redraw).toHaveBeenCalledOnce();
  now += 1000;
  view.wake();
  step();
  view.wake();
  expect(redraw).toHaveBeenCalledOnce();
  step(3);
  expect(redraw).toHaveBeenCalledTimes(2);
  view.release();
  step(2);
  expect(redraw).toHaveBeenCalledTimes(2);
  expect(view.renderer.shadowMap.enabled).toBe(false);
});

it('keeps simultaneous stations visible and holds a repeated edit at its own station', () => {
  const subject = world(lead('file_search', 'test'));
  firstFrame();
  expect(subject.stations.sort()).toEqual(['file_search', 'test']);
  subject.update(lead('file_change'));
  step(40);
  const editor = subject.position;
  subject.update(lead('file_change', 'file_change'));
  expect(trace(subject, 140).every(point => point.distanceTo(editor) < 1e-9)).toBe(true);
  subject.update(lead('test'));
  step(40);
  expect(subject.position.distanceTo(editor)).toBeGreaterThan(1);
});

it('walks search → edit → test from the displayed position to each station', () => {
  const subject = world(lead('file_search'));
  const editing = world(lead('file_change'));
  const testing = world(lead('test'));
  firstFrame();
  const before = subject.position;
  subject.update(lead('file_change'));
  const edit = trace(subject, 40);
  expect(edit[0]!.distanceTo(before)).toBe(0);
  expect(largestStride([before, ...edit])).toBeLessThan(walkingStride);
  expect(subject.position.distanceTo(editing.position)).toBeLessThan(1e-9);
  subject.update(lead('file_change', 'file_change'));
  subject.update(lead('file_change'));
  alongside(subject, editing, 20);
  expect(subject.position.distanceTo(before)).toBeGreaterThan(2);
  const beforeTest = subject.position;
  subject.update(lead('test'));
  const test = trace(subject, 40);
  expect(largestStride([beforeTest, ...test])).toBeLessThan(walkingStride);
  expect(subject.position.distanceTo(testing.position)).toBeLessThan(1e-9);
});

it('keeps a resident at a station while a concurrent operation starts, reorders and ends', () => {
  const subject = world(lead('file_search'));
  const searching = world(lead('file_search'));
  step(60);
  for (const kinds of [['file_search', 'test'], ['test', 'file_search'], ['file_search']]) {
    subject.update(lead(...kinds));
    alongside(subject, searching, 5);
  }
});

it('holds the search station through delegation and reordering until only the test bench remains', () => {
  const row = lead('subagent', 'file_search', 'test');
  const [delegate, search, test] = row.active;
  const subject = world({ ...row, active: [delegate!, search!] });
  const searching = world(lead('file_search'));
  const testing = world(lead('test'));
  firstFrame();
  alongside(subject, searching, 5);
  subject.update(row);
  alongside(subject, searching, 5);
  subject.update({ ...row, active: [test!, delegate!, search!] });
  alongside(subject, searching, 5);
  subject.update({ ...row, active: [delegate!, test!] });
  step(40);
  expect(subject.position.distanceTo(searching.position)).toBeGreaterThan(1);
  expect(subject.position.distanceTo(testing.position)).toBeLessThan(1e-9);
});

it('keeps live station choice and attention separate from the recorded scene', () => {
  const live = { ...lead('subagent', 'file_search', 'test'), requests: 1 };
  const subject = world(live);
  const searching = world(lead('file_search'));
  const testing = world(lead('test'));
  firstFrame();
  alongside(subject, searching, 2);
  expect(subject.resident.getObjectByName('signal')?.visible).toBe(true);

  subject.update({ ...lead(), recorded: ['test', 'file_search'] }, { paused: true });
  alongside(subject, testing, 2);
  expect(subject.resident.getObjectByName('signal')?.visible).toBe(false);

  subject.update(live);
  alongside(subject, searching, 2);
  expect(subject.resident.getObjectByName('signal')?.visible).toBe(true);
});

it('freezes mid-walk on Pause, snaps a task change while paused, and resumes without a jump', () => {
  const subject = world(lead('file_search'));
  const testing = world(lead('test'));
  firstFrame();
  subject.update(lead('file_change'));
  step(3);
  const frozen = subject.position;
  subject.update(lead('file_change'), { paused: true });
  testing.update(lead('test'), { paused: true });
  expect(trace(subject, 10).every((p) => p.distanceTo(frozen) === 0)).toBe(true);

  const station = world(lead('test'), { paused: true });
  subject.update(lead('test'), { paused: true });
  firstFrame();
  expect(subject.position.distanceTo(station.position)).toBeLessThan(1e-9);
  expect(subject.position.distanceTo(frozen)).toBeGreaterThan(0.5);
  const still = subject.position;
  expect(trace(subject, 10).every((p) => p.distanceTo(still) === 0)).toBe(true);
  subject.update(lead('test'));
  testing.update(lead('test'));
  step(30);
  alongside(subject, testing, 20);

  subject.update(lead('file_change'));
  step(3);
  const paused = subject.position;
  subject.update(lead('file_change'), { paused: true });
  step(5);
  expect(subject.position.distanceTo(paused)).toBe(0);
  subject.update(lead('file_change'));
  expect(largestStride([paused, ...trace(subject, 40)])).toBeLessThan(walkingStride);
});

it('starts a task change made while hidden from the displayed position once the scene is visible', () => {
  const subject = world(lead('file_search'));
  firstFrame();
  const before = subject.position;
  hidden = true;
  subject.update(lead('file_change'));
  step(30);
  expect(subject.position.distanceTo(before)).toBe(0);
  hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  const shown = trace(subject, 40);
  expect(largestStride([before, ...shown])).toBeLessThan(walkingStride);
});

it('finishes a return home after the last operation has stopped and then sleeps', () => {
  const subject = world(lead('file_search'));
  const row = lead();
  const idle = { ...row, actor: { ...row.actor, status: 'idle' } };
  const home = world(idle);
  step(50);
  expect(subject.position.distanceTo(home.position)).toBeGreaterThan(1);
  subject.update(idle);
  step(50);
  expect(subject.position.distanceTo(home.position)).toBeLessThan(1e-9);
  expect(frames).toHaveLength(0);
});

it('keeps a delegate travelling when work without a station moves ahead of it', () => {
  const subject = world(lead('subagent', 'work'));
  const travelling = world(lead('subagent'));
  firstFrame();
  subject.update(lead('work', 'subagent'));
  alongside(subject, travelling, 10);
});

it('walks a travelling resident back to the yard when it is selected', () => {
  const subject = world(lead('subagent'));
  firstFrame();
  const gate = subject.position;
  untilAway(subject, gate, 3);
  const before = subject.position;
  subject.update(lead('subagent'), { id: 'lead' });
  expect(largestStride([before, ...trace(subject, 40)])).toBeLessThan(walkingStride);
});

it('picks a grouped request and frames its occupied door even when the survey continues far inland', () => {
  const { scene, canvas, show, walk } = mount();
  const rows = Array.from({ length: 14 }, (_, i) => {
    const row = lead();
    const id = 'resident-' + i;
    return { ...row, actor: { ...row.actor, id, threadId: id }, district: id, requests: i === 5 ? 1 : 0 };
  });
  const homes = rows.map(({ actor }, slot) => ({
    id: actor.id, slot, label: actor.name, style: 'library' as const,
  }));
  const roads = [coastalRoute('hall'), ...districtPlaces([], undefined, 0, homes).map(districtRoute)];
  const gates = new Map(roads.map(road => [road.path,
    road.position({ path: road.path, distance: road.length, side: 0, facing: 1 })]));
  const camera = new T.PerspectiveCamera(50, 4 / 3, .055, 145);
  const surface = scene.streets(() => surface.map.frame(camera, 'hall', now, false, new Map(), new Map()));
  surface.map.plan(gates, new Map(rows.map(({ actor }) => [actor.id, actor.id])));
  surface.map.position(camera, new T.Vector3(), true);
  const streets = rows.map(row => [row]);
  const selected = homes[5]!.id;
  scene.update(streets, null, false, true, false, new Map(), null);
  firstFrame();
  expect(canvas.dataset.level).toBe('district');
  const pin = show.mock.lastCall![0].tags.find((p: { key: string }) => p.key === 'street:5');
  expect(pin).toBeDefined();
  canvas.setPointerCapture = vi.fn();
  const event = { button: 0, pointerId: 1, clientX: pin.x, clientY: pin.y } as PointerEvent;
  canvas.onpointerdown!(event);
  canvas.onpointerup!(event);
  expect(walk).toHaveBeenCalledWith(5, true);
  scene.visit(5, true);
  step();
  const gate = gates.get(selected)!.at;
  expect(scene.viewpoint()).toMatchObject({ x: gate.x, z: gate.z });
  expect(canvas.dataset.level).toBe('home');
  scene.update(streets, selected, false, true, false, new Map(), null);
  step();
  const label = () => show.mock.lastCall![0].tags.find((p: { key: string }) => p.key === selected);
  const initial = label().y;
  scene.zoom(1.25);
  step();
  expect(initial - label().y).toBeGreaterThan(5);
});

it('reveals the waiting resident when one neighborhood and its streets span the map', () => {
  const { scene, canvas, show } = mount();
  const rows = Array.from({ length: 15 }, (_, i) => {
    const row = lead();
    const id = 'resident-' + i;
    return { ...row, actor: { ...row.actor, id, threadId: id }, district: i < 4 ? 'shared' : id, requests: i === 3 ? 1 : 0 };
  });
  const gates = new Map(rows.map(({ actor }, i) => [actor.id, {
    at: new T.Vector3(i < 4 ? (i % 2 ? 38 : -38) : i - 10, 0, i < 4 ? 0 : 19), facing: 0,
  }]));
  const camera = new T.PerspectiveCamera(50, 4 / 3, .055, 145);
  const surface = scene.streets(() => surface.map.frame(camera, 'hall', now, true, new Map(), new Map()));
  surface.map.plan(gates, new Map(rows.map(({ actor }) => [actor.id, actor.id])));
  surface.map.position(camera, new T.Vector3(), true);
  const streets = [rows.slice(0, 2), rows.slice(2, 4), ...rows.slice(4).map(row => [row])];
  scene.update(streets, null, false, true, false, new Map(), null);
  const keys = () => show.mock.lastCall![0].tags.map((p: { key: string }) => p.key);
  firstFrame();
  expect(canvas.dataset.level).toBe('district');
  expect(keys()).toContain('street:0');
  scene.visit(0, true);
  step();
  expect(canvas.dataset.level).toBe('street');
  expect(keys()).toContain('street:1');
  scene.visit(1);
  step();
  expect(canvas.dataset.level).toBe('home');
  expect(keys()).toContain('resident-3');
  scene.reset();
  step();
  expect(canvas.dataset.level).toBe('district');
});

it('pulls the same lens above a surveyed gate and lands at the exact pose without replacing a mesh or boat', async () => {
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const streets = await geometryBytes('streets');
  const fetchAsset = vi.fn(async (url: URL) => {
    expect(url.pathname).toContain('streets.glb');
    return new Response(streets);
  });
  vi.stubGlobal('fetch', fetchAsset);
  const { scene: world, canvas, show } = mount();
  const front = { workshop: 'worker.ts', hall: 'Local', growth: 1 } as const;
  const entries = ['src/worker.ts', 'src/app.tsx'].map(path =>
    ({ path, folder: false, files: 1, extension: '.ts', changed: 0 }));
  const sites = districtPlaces([], { checkoutId: 'local', total: 2, entries, largest: [] });
  const road = districtRoute(sites[0]!);
  const surface = world.streets(() => coast.render());
  const coast = coastalScene(surface, front, surface.wake, vi.fn());
  mounted.push({ close() { coast.close(); } });
  coast.updateDistrict(sites, [], front, new Map([['lead', road.path]]));
  const row = lead('test');
  const issue = { kind: 'issue' as const, id: 'issue-1', key: '#1', scope: 'local', title: 'Help' };
  const places = new Map([[issue.id, { item: issue, residents: [row.actor] }]]);
  world.update([[row]], null, false, false, false, places, null);
  coast.cast([]);
  coast.moor([{ id: 'pr-3', berth: 0, label: 'PR #3', state: 'open', scale: 1 }]);
  const pose = { path: road.path, distance: road.length - .005, side: .008, facing: -1 } as const;
  const look = { yaw: .18, pitch: -.05 };
  coast.position(pose, 0, look);
  // Focusing the gate starts the shared load. Let it furnish the shell
  // before checking the next frame for the building and its fixtures.
  firstFrame();
  expect(fetchAsset).toHaveBeenCalledOnce();
  expect(await surface.kit.load()).toBeDefined();
  step();
  const { scene, camera } = rendered.get(canvas)!;
  const walker = scene.getObjectByName('actor')!;
  const door = scene.getObjectByName(road.path)!;
  const building = door.getObjectByName(streetStyle(sites[0]!))!;
  const hull = () => {
    let found: T.Object3D | undefined;
    scene.traverse(part => { if (part.userData.workId === 'pr-3') found = part; });
    return found;
  };
  const vessel = hull();
  expect(vessel).toBeDefined();
  const planter = scene.getObjectByName('blossom')!.parent!;
  expect(planter.userData.workId).toBe(issue.id);
  expect(planter.position.distanceTo(walker.position)).toBeLessThan(1.5);
  const studies = building.getObjectByName(building.name + '_studies')!;
  const mesh = studies.getObjectByProperty('isMesh', true) as T.Mesh;
  const disposed = vi.fn();
  mesh.geometry.addEventListener('dispose', disposed);
  const before = camera.matrixWorld.clone(), projection = camera.projectionMatrix.clone();
  const feet = walker.matrixWorld.clone();
  expect(walker.position).toEqual(road.position(pose).at);
  coast.position(pose, 0, look, true);
  surface.wake();
  step(2);
  const middle = camera.position.y;
  expect(middle).toBeGreaterThan(before.elements[13]!);
  step(6);
  expect(camera.position.y).toBeGreaterThan(middle);
  expect(canvas.dataset.view).toBe('map');
  expect(rendered.get(canvas)!.scene).toBe(scene);
  expect(rendered.get(canvas)!.camera).toBe(camera);
  expect(door.parent).toBe(scene);
  expect(door.getObjectByName(streetStyle(sites[0]!))).toBe(building);
  expect(hull()).toBe(vessel);
  expect(scene.getObjectByName('blossom')!.parent).toBe(planter);
  expect(walker.matrixWorld).toEqual(feet);
  const gate = road.position({ ...pose, distance: road.length, side: 0 }).at;
  const p = gate.clone().add(new T.Vector3(0, .1, 0)).project(camera);
  expect(show.mock.lastCall![0].tags).toContainEqual({
    key: 'gate:' + road.path, x: Math.round((1 + p.x) * 400), y: Math.round((1 - p.y) * 300),
  });
  world.zoom(1.25);
  step();
  world.update([[lead('file_change')]], null, false, false, false, new Map(), null);
  step();
  expect(planter.parent).toBeNull();
  coast.position(pose, 0, look);
  surface.wake();
  step(8);
  expect(canvas.dataset.view).toBe('walk');
  expect(rendered.get(canvas)!.camera).toBe(camera);
  expect(camera.matrixWorld).toEqual(before);
  expect(camera.projectionMatrix).toEqual(projection);
  expect(walker.matrixWorld).toEqual(feet);
  expect(hull()).toBe(vessel);
  expect(scene.getObjectByName(road.path)).toBe(door);
  expect(door.getObjectByName(studies.name)).toBe(studies);
  expect(fetchAsset).toHaveBeenCalledOnce();
  expect(disposed).not.toHaveBeenCalled();
  mounted.pop()!.close();
  mounted.pop()!.close();
  expect(disposed).toHaveBeenCalledOnce();
});

it('keeps the overview framed while its panel is hidden and reframes after a real resize', async () => {
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const streets = await geometryBytes('streets');
  vi.stubGlobal('fetch', async () => new Response(streets));
  const size = { width: 800, height: 600 };
  const { scene: world, canvas } = mount(size);
  const front = { workshop: 'worker.ts', hall: 'Local', growth: 1 } as const;
  const entries = ['src/worker.ts', 'src/app.tsx'].map(path =>
    ({ path, folder: false, files: 1, extension: '.ts', changed: 0 }));
  const sites = districtPlaces([], { checkoutId: 'local', total: 2, entries, largest: [] });
  const road = districtRoute(sites[0]!);
  const surface = world.streets(() => coast.render());
  const coast = coastalScene(surface, front, surface.wake, vi.fn());
  mounted.push({ close() { coast.close(); } });
  coast.updateDistrict(sites, [], front, new Map([['lead', road.path]]));
  world.update([[lead('file_change')]], null, false, false, false, new Map(), null);
  const pose = { path: road.path, distance: road.length, side: 0, facing: 1 } as const;
  coast.position(pose, 0, undefined, true);
  await surface.kit.load();
  step(8);
  const camera = rendered.get(canvas)!.camera as T.PerspectiveCamera;
  expect(canvas.dataset.view).toBe('map');
  expect(camera.aspect).toBe(4 / 3);
  const framed = camera.matrixWorld.clone();

  Object.assign(size, { width: 0, height: 0 });
  expect(coast.resized()).toBe(false);
  coast.position(pose, 0, undefined, true);
  expect(camera.aspect).toBe(4 / 3);
  surface.wake();
  step(2);
  expect(camera.matrixWorld).toEqual(framed);

  Object.assign(size, { width: 600, height: 600 });
  expect(coast.resized()).toBe(true);
  coast.position(pose, 0, undefined, true);
  surface.wake();
  step(2);
  expect(camera.aspect).toBe(1);
  expect(camera.matrixWorld.elements.every(Number.isFinite)).toBe(true);
  expect(camera.matrixWorld).not.toEqual(framed);
});

it('draws the same travelling agent once while the walker stays at the first gate, then withdraws it', async () => {
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const streets = await geometryBytes('streets');
  vi.stubGlobal('fetch', async () => new Response(streets));
  const { scene: world, canvas } = mount();
  const front = { workshop: 'worker.ts', hall: 'Local', growth: 1 } as const;
  const entries = ['src/worker.ts', 'src/app.tsx'].map(path =>
    ({ path, folder: false, files: 1, extension: '.ts', changed: 0 }));
  const sites = districtPlaces([], { checkoutId: 'local', total: 2, entries, largest: [] });
  const road = districtRoute(sites[0]!);
  const surface = world.streets(() => coast.render());
  const coast = coastalScene(surface, front, surface.wake, vi.fn());
  mounted.push({ close() { coast.close(); } });
  coast.updateDistrict(sites, [], front, new Map([['lead', road.path]]));
  world.update([[lead('file_change')]], null, false, false, false, new Map(), null);
  const visit = (i: number) => ({ scope: 'local', path: entries[i]!.path, key: sites[i]!.key,
    at: i + 1, reason: 'Last edit' });
  const agent = { name: 'Lead', actorId: 'lead', threadId: 'thread-lead', active: true,
    status: 'active' as const, word: 'Working', requests: 0 };
  coast.cast([{ ...agent, role: 'gate', visit: visit(0) }]);
  coast.position({ path: road.path, distance: road.length, side: 0, facing: 1 }, 0);
  firstFrame();
  expect(await surface.kit.load()).toBeDefined();
  step();
  const { scene } = rendered.get(canvas)!;
  const walker = scene.getObjectByName('actor')!;
  const feet = walker.position.clone();
  const bodies = () => {
    const agents: T.Object3D[] = [];
    scene.traverseVisible(o => { if (o.userData.threadId === agent.threadId) agents.push(o); });
    return agents;
  };
  expect(bodies()).toHaveLength(1);
  const actor = bodies()[0]!;
  const start = actor.position.clone();
  expect(start.distanceTo(feet)).toBeCloseTo(.84);
  coast.cast([{ ...agent, role: 'file-0', visit: visit(1) }]);
  expect(coast.render()).toBe(true);
  now += 1000;
  expect(coast.render()).toBe(true);
  expect(actor.position.distanceTo(start)).toBeGreaterThan(.1);
  expect(bodies().map(o => o.uuid)).toEqual([actor.uuid]);
  now += 11000;
  expect(coast.render()).toBe(false);
  expect(actor.position.z).toBeCloseTo(sites[1]!.z);
  expect(walker.position.equals(feet)).toBe(true);
  world.update([], null, false, false, false, new Map(), null);
  coast.cast([]);
  coast.render();
  expect(actor.parent).toBeNull();
  expect(bodies()).toHaveLength(0);
});

it('lets a proven editor walk in while its workshop is open, and moves nobody who is already there', async () => {
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const [streets, workshop] = await Promise.all([geometryBytes('streets'), geometryBytes('workshop')]);
  vi.stubGlobal('fetch', async (url: URL | string) => new Response(String(url).includes('workshop') ? workshop : streets));
  const { scene: world, canvas } = mount();
  const front = { workshop: 'worker.ts', hall: 'Local', growth: 1 } as const;
  const entries = ['src/worker.ts', 'src/app.tsx'].map(path =>
    ({ path, folder: false, files: 1, extension: '.ts', changed: 0 }));
  const sites = districtPlaces([], { checkoutId: 'local', total: 2, entries, largest: [] });
  const road = districtRoute(sites[0]!);
  const surface = world.streets(() => coast.render());
  const coast = coastalScene(surface, front, surface.wake, vi.fn());
  mounted.push({ close() { coast.close(); } });
  coast.updateDistrict(sites, [], front, new Map());
  const person = (id: string, role: 'file-0' | 'file-1', door: number, at: number) => ({ name: id, actorId: id, threadId: 't-' + id, role,
    active: false, status: 'idle' as const, word: '', requests: 0,
    visit: { scope: 'local', path: entries[door]!.path, key: sites[door]!.key, at, reason: 'Last edit' } });
  const proof = (actorId: string) => ({ actorId, path: entries[0]!.path, digest: 'one', name: 'load', line: 1, endLine: 3 });
  const place = () => coast.position({ path: road.path, distance: road.length, side: 0, facing: 1 }, 0);
  coast.cast([person('first', 'file-0', 0, 1), person('second', 'file-1', 1, 1)]);
  place();
  firstFrame();
  expect(await surface.kit.load()).toBeDefined();
  step();
  const status = vi.fn();
  coast.room({ definition: { id: 'load', name: 'load', owner: '', kind: 'function', line: 1, endLine: 3, exported: true, limitations: [],
    blocks: [{ id: 'entry', exits: [], operations: [{ id: 'done', kind: 'return', line: 2, endLine: 2, text: 'return' }] }] },
  path: entries[0]!.path, digest: 'one', block: 0, operation: 0, distance: 1 }, status);
  await vi.waitFor(() => expect(status).toHaveBeenLastCalledWith('ready'));
  coast.attend([proof('first')]);
  place();
  coast.render();
  const { scene } = rendered.get(canvas)!;
  const inside = () => {
    const found = new Map<string, T.Vector3>();
    scene.traverseVisible(part => { if (part.userData.visit) found.set(part.userData.actorId, part.position.clone()); });
    return found;
  };
  expect([...inside().keys()]).toEqual(['first']);
  const spot = inside().get('first')!;

  // The newest editor comes first in the list and must not take the first one's place.
  coast.cast([person('second', 'file-0', 0, 2), person('first', 'file-1', 0, 1)]);
  coast.attend([proof('second'), proof('first')]);
  place();
  expect(coast.render()).toBe(true);
  now += 100;
  expect(coast.render()).toBe(true);
  expect([...inside().keys()]).toEqual(['first']);
  now += 12000;
  coast.render();
  now += 1000;
  expect(coast.render()).toBe(false);
  expect([...inside().keys()].sort()).toEqual(['first', 'second']);
  expect(inside().get('first')!.distanceTo(spot)).toBeLessThan(1e-6);
  const other = inside().get('second')!;
  expect(other.distanceTo(spot)).toBeGreaterThan(.01);

  // The first one leaves. The other stays where it is.
  coast.cast([person('second', 'file-0', 0, 2)]);
  coast.attend([proof('second')]);
  place();
  coast.render();
  expect([...inside().keys()]).toEqual(['second']);
  expect(inside().get('second')!.distanceTo(other)).toBeLessThan(1e-6);
});

it('paces nearby work like the water, and keeps live work and search signs out of a replay', () => {
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const { scene: world, canvas } = mount();
  const front = { workshop: 'worker.ts', hall: 'Local', growth: 1 } as const;
  const entries = Array.from({ length: 40 }, (_, i) => ({ path: `src/a${i}.ts`, folder: false, files: 1, extension: '.ts', changed: 0 }));
  const sites = districtPlaces([], { checkoutId: 'local', total: entries.length, entries, largest: [] });
  const site = sites.at(-1)!, road = districtRoute(site);
  const surface = world.streets(() => coast.render());
  const coast = coastalScene(surface, front, surface.wake, vi.fn());
  mounted.push({ close() { coast.close(); } });
  coast.updateDistrict(sites, [], front, new Map([['lead', road.path]]));
  const show = (replay?: Parameters<typeof world.update>[7]) =>
    world.update([[lead('test')]], null, false, false, false, new Map(), null, replay);
  const agent = { name: 'Lead', actorId: 'lead', threadId: 'thread-lead', active: true, status: 'active' as const, word: 'Working', requests: 0, role: 'gate' as const,
    visit: { scope: 'local', path: site.entry!.path, key: site.key, at: 1, reason: 'Last edit' } };
  show();
  coast.cast([agent]);
  coast.signs([{ key: site.key, path: site.entry!.path, actors: ['lead'] }]);
  coast.position({ path: road.path, distance: road.length, side: 0, facing: 1 }, 0);
  firstFrame();
  coast.render();
  expect(coast.flowing, 'no water in this view').toBe(false);
  coast.cast([{ ...agent, work: 'testing' }]);
  now += 2000;
  coast.render();
  expect(coast.flowing).toBe(true);
  const sign = rendered.get(canvas)!.scene.getObjectByName('search-sign')!;
  expect(sign.visible).toBe(true);
  show({ moment: { time: 0, records: [] }, reducedMotion: false });
  coast.render();
  expect(coast.flowing).toBe(false);
  expect(sign.visible).toBe(false);
});

it('centers on the mounted upper plaza through prop occluders and keeps its grade when dragged', () => {
  const { scene: world, canvas } = mount();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const front = { workshop: 'Tools', hall: 'Local', growth: 1 } as const;
  const surface = world.streets(() => coast.render());
  const coast = coastalScene(surface, front, surface.wake, vi.fn());
  mounted.push({ close() { coast.close(); } });
  coast.updateDistrict([], [], front, new Map());
  coast.position({ path: 'hall', distance: 0, side: 0, facing: 1 }, 0, undefined, true);
  world.restore({ x: -12, y: .9, z: -26, width: 32 });
  firstFrame();
  const { scene, camera } = rendered.get(canvas)!;
  const pixel = (at: T.Vector3) => {
    const p = at.clone().project(camera);
    return { x: (1 + p.x) * 400, y: (1 - p.y) * 300 };
  };
  const at = new T.Vector3(-9.4, summit, -27.9);
  const before = pixel(at);
  const ray = new T.Raycaster();
  ray.setFromCamera(new T.Vector2(before.x / 400 - 1, 1 - before.y / 300), camera);
  // Each visible prop intercepts the same ray, including a top-facing roof.
  const occluders = ['roof', 'sign', 'actor', 'planter'].map((name, index) => {
    const mesh = new T.Mesh(new T.BoxGeometry(.6, .2, .8), new T.MeshBasicMaterial());
    mesh.name = name;
    mesh.position.copy(ray.ray.at(ray.ray.origin.distanceTo(at) - 1 - index, new T.Vector3()));
    scene.add(mesh);
    return mesh;
  });
  const hidden = group(scene);
  hidden.visible = false;
  const hiddenGround = occluders[0]!.clone();
  hiddenGround.layers.enable(walkableLayer);
  hidden.add(hiddenGround);
  scene.updateMatrixWorld(true);
  for (const part of occluders) expect(ray.intersectObject(part).length).toBeGreaterThan(0);

  canvas.dispatchEvent(new WheelEvent('wheel', { clientX: before.x, clientY: before.y, deltaY: -120 }));
  step();
  expect(pixel(at).x).toBeCloseTo(before.x, 2);
  expect(pixel(at).y).toBeCloseTo(before.y, 2);
  expect(world.viewpoint().y).toBe(.9);

  canvas.setPointerCapture = vi.fn();
  const pointer = (x: number, y: number) => ({ button: 0, pointerId: 1, clientX: x, clientY: y } as PointerEvent);
  const click = pointer(before.x, before.y);
  canvas.onpointerdown!(click);
  canvas.onpointerup!(click);
  expect(world.viewpoint()).toMatchObject({ width: 15 });
  expect(world.viewpoint().x).toBeCloseTo(at.x, 4);
  expect(world.viewpoint().y).toBeCloseTo(at.y + .9, 4);
  expect(world.viewpoint().z).toBeCloseTo(at.z, 4);

  step();
  const initial = world.viewpoint();
  const start = pointer(415, 355), end = pointer(500, 280);
  ray.setFromCamera(new T.Vector2(start.clientX / 400 - 1, 1 - start.clientY / 300), camera);
  const anchor = ray.ray.intersectPlane(new T.Plane(new T.Vector3(0, 1, 0), -initial.y), new T.Vector3())!;
  canvas.onpointerdown!(start);
  canvas.onpointermove!(end);
  canvas.onpointerup!(end);
  step();
  expect(world.viewpoint().y).toBe(initial.y);
  expect(pixel(anchor).x).toBeCloseTo(end.clientX, 2);
  expect(pixel(anchor).y).toBeCloseTo(end.clientY, 2);
});

it('picks the grade of a streamed inland lane', () => {
  const { scene: world, canvas } = mount();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const front = { workshop: 'Tools', hall: 'Local', growth: 1 } as const;
  const entries = [{ path: 'inland.ts', folder: false, files: 1, extension: '.ts', changed: 0 }];
  const site = districtPlaces([], { checkoutId: 'local', entries, total: 4 * surveySize + 1, largest: [] }, 4 * surveySize)[0]!;
  const surface = world.streets(() => coast.render());
  const coast = coastalScene(surface, front, surface.wake, vi.fn());
  mounted.push({ close() { coast.close(); } });
  coast.updateDistrict([departingLane(site)], [], front, new Map());
  coast.position({ path: 'hall', distance: 0, side: 0, facing: 1 }, 0, undefined, true);
  const x = site.x + 2.5;
  const at = new T.Vector3(x, site.y, site.lane + laneBend(x, site.lane));
  world.restore({ x, y: .9, z: site.lane, width: 32 });
  firstFrame();
  const p = at.clone().project(rendered.get(canvas)!.camera);
  canvas.setPointerCapture = vi.fn();
  const click = { button: 0, pointerId: 1, clientX: (1 + p.x) * 400, clientY: (1 - p.y) * 300 } as PointerEvent;
  canvas.onpointerdown!(click);
  canvas.onpointerup!(click);
  expect(world.viewpoint().x).toBeCloseTo(at.x, 4);
  expect(world.viewpoint().y).toBeCloseTo(at.y + .9, 4);
  expect(world.viewpoint().z).toBeCloseTo(at.z, 4);
});
