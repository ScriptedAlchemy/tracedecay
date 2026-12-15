// @vitest-environment jsdom
import * as T from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RepositoryEntry } from '../model.ts';
import type { Plot } from './Repository.tsx';
import { estate } from './estate.ts';
import { fileStreet } from '../../../../../scripts/bramblewick-blender/streetPreview.ts';
import { FLOOR } from './folderComplex.ts';
import { dispose } from './models.ts';
import { sharedSurface } from './surfaces.ts';
import type * as paint from './paint.ts';
import { worldMap, worldSlots } from './worldmap.ts';
import type { WalkPose } from './walking.ts';

vi.mock('three', async (importOriginal) => ({
  ...(await importOriginal<typeof T>()),
  WebGLRenderer: vi.fn(class {
    domElement: HTMLCanvasElement;
    gl = {
      TIMEOUT_EXPIRED: 0x911b, ALREADY_SIGNALED: 0x911a, SYNC_GPU_COMMANDS_COMPLETE: 0x9117,
      clientWaitSync: vi.fn(() => 0x911a), fenceSync: vi.fn(() => ({})), deleteSync: vi.fn(),
    };
    getContext() { return this.gl; }
    size = new T.Vector2();
    pixelRatio = 1;
    constructor({ canvas }: { canvas: HTMLCanvasElement }) {
      this.domElement = canvas;
      this.size.set(canvas.width, canvas.height);
    }
    render = vi.fn<T.WebGLRenderer['render']>((scene, camera) => {
      scene.updateMatrixWorld();
      camera.updateMatrixWorld();
    });
    shadowMap = { enabled: false, autoUpdate: true, needsUpdate: false };
    getSize = (target: T.Vector2) => target.copy(this.size);
    getPixelRatio = () => this.pixelRatio;
    setPixelRatio = vi.fn<T.WebGLRenderer['setPixelRatio']>((ratio) => {
      this.pixelRatio = ratio;
      this.setSize(this.size.x, this.size.y, false);
    });
    setSize = vi.fn<T.WebGLRenderer['setSize']>((width, height) => {
      this.size.set(width, height);
      this.domElement.width = Math.floor(width * this.pixelRatio);
      this.domElement.height = Math.floor(height * this.pixelRatio);
    });
    setDrawingBufferSize = vi.fn<T.WebGLRenderer['setDrawingBufferSize']>((width, height, ratio) => {
      this.pixelRatio = ratio;
      this.setSize(width, height, false);
    });
    dispose = vi.fn();
    forceContextLoss = vi.fn();
  }),
}));

vi.mock('./paint.ts', async (importOriginal) => {
  const original = await importOriginal<typeof paint>();
  const gradient = () => ({ addColorStop() {} });
  return {
    ...original,
    paper: (_width: number, _height: number, seed: number) => {
      const texture = new T.Texture();
      return {
        c: {
          save() {}, restore() {}, setTransform() {}, resetTransform() {},
          rect() {}, strokeRect() {}, clip() {}, bezierCurveTo() {}, ellipse() {},
          fillRect() {}, translate() {}, scale() {}, stroke() {},
          beginPath() {}, moveTo() {}, lineTo() {}, quadraticCurveTo() {}, closePath() {}, fill() {},
          createLinearGradient: gradient, createRadialGradient: gradient,
          measureText(label: string) { return { width: label.length * 16 }; },
          fillText(label: string) { texture.name = label; },
        },
        dab() {},
        wash() { return '#ffffff'; },
        random: original.brush(seed),
        finish() { return texture; },
      };
    },
    leaves: () => new T.Texture(),
    skyline: () => new T.Texture(),
  };
});

const folder = (path: string, extension: string, files: number, changed = 0): RepositoryEntry => ({
  path, extension, files, changed, folder: true,
});

const districts = [
  folder('crates', '.rs', 4142),
  folder('dashboard', '.ts', 711),
  folder('mockups', '.png', 366),
  folder('benchmark_data', '.rs', 360),
  folder('tests', '.rs', 190),
  folder('plugin', '.js', 183),
];

function paintWorld(graphics: ReturnType<typeof estate>, plots: readonly Plot[], overview: boolean,
  address = '', restore?: WalkPose | null) {
  // Git land remains explorable without graph evidence; it has no invented roads.
  const entries = plots.flatMap(plot => plot.entry ? [plot.entry] : []);
  graphics.paint(plots, overview, address, restore, worldMap(entries, undefined, undefined));
}

function connectedWorld(plots: readonly Plot[]) {
  const entries = plots.flatMap(plot => plot.entry ? [plot.entry] : []);
  const snapshot = { checkoutId: 'fixture', head: null };
  return worldMap(entries, snapshot, { ...snapshot, state: 'partial', generation: 'fixture', observedAt: 1,
    nodes: entries.map(entry => ({ id: entry.path, path: entry.path, kind: 'file' })),
    edges: entries.slice(1).map((entry, index) => ({ id: 'fixture-edge-' + index, source: entries[index]!.path,
      target: entry.path, kind: 'imports', authority: 'module_resolved' })),
    coverage: { filesListed: entries.length, filesIndexed: entries.length, unresolved: 0, truncated: false, limitations: [] },
  });
}

function canvasEnvironment() {
  const disconnect = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect = disconnect; });
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.stubGlobal('Path2D', class { moveTo() {} lineTo() {} bezierCurveTo() {} quadraticCurveTo() {} closePath() {} });
  return disconnect;
}

function ownedTextures(root: T.Object3D) {
  const maps = new Set<T.Texture>();
  root.traverse((part) => {
    if (!(part instanceof T.Mesh) || Array.isArray(part.material) ||
      sharedSurface(part.material) || part.material.userData.shared === true) return;
    if (part.material.map instanceof T.Texture) maps.add(part.material.map);
  });
  return [...maps];
}

function geometry(root: T.Object3D) {
  const bounds = new T.Box3().setFromObject(root, true);
  return bounds.getSize(new T.Vector3()).toArray();
}

function onInstanceDisposal(root: T.Object3D) {
  const draws: ReturnType<typeof vi.fn>[] = [];
  root.traverse((part) => {
    if (!(part instanceof T.InstancedMesh)) return;
    const release = vi.fn();
    part.addEventListener('dispose', release);
    draws.push(release);
  });
  expect(draws.length).toBeGreaterThan(0);
  return draws;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('repository village geometry', () => {
  it('builds individually marked files and folders with stable geometry and changed flags', () => {
    canvasEnvironment();
    const workshop = {
      path: 'dashboard/src/workspaces/agents/squad/village/estate.ts',
      extension: '.ts', folder: false, files: 1, changed: 0,
    };
    const entries = [workshop, ...districts.slice(0, 3)];
    const town = new T.Group();
    const sites = fileStreet(town, entries, 42, 28, 42);
    const prior = new Map(sites.map(({ entry, slot }) => [entry.path, slot]));
    const retained = [...entries.slice(0, 3)].reverse();
    const next = new T.Group();
    const changed = { ...workshop, changed: 1 };
    const moved = fileStreet(next, [districts[4]!, ...retained], 42, 28, 42, prior);

    for (const entry of retained) {
      const a = sites.find((site) => site.entry.path === entry.path)!;
      const b = moved.find((site) => site.entry.path === entry.path)!;
      const before = town.getObjectByName(entry.path)!;
      const after = next.getObjectByName(entry.path)!;
      expect([b.x, b.z, b.size]).toEqual([a.x, a.z, a.size]);
      expect(after.position.toArray()).toEqual(before.position.toArray());
      expect(geometry(after)).toEqual(geometry(before));
    }

    const markers = ownedTextures(town).map((map) => map.name).filter(Boolean);
    expect(markers).toEqual(['TS', 'CODE', 'CODE', 'ART']);
    const edited = new T.Group();
    fileStreet(edited, [changed], 42, 28, 42, prior);
    expect(edited.getObjectByName(workshop.path)!.scale.toArray())
      .toEqual(town.getObjectByName(workshop.path)!.scale.toArray());
    let flags = 0;
    edited.getObjectByName(workshop.path)!.traverse((part) => { flags += Number(part.userData.tint === '#ffcd47'); });
    expect(flags).toBe(1);
    for (const street of [town, next, edited]) dispose(street);
  });

  it.each([false, true])('aligns selection and reclaims the rendered scene on repaint and close (overview %s)', (overview) => {
    const disconnect = canvasEnvironment();
    const map = document.createElement('div');
    const canvas = map.appendChild(document.createElement('canvas'));
    Object.defineProperties(canvas, { clientWidth: { value: 510 }, clientHeight: { value: 500 } });
    const graphics = estate(canvas, 42);
    const renderer = vi.mocked(T.WebGLRenderer).mock.results[0]!.value;
    const rendered = vi.mocked(renderer.render).mock;
    function paintEntries(entries: readonly RepositoryEntry[]) {
      const plots: Plot[] = entries.map((entry) => ({ key: entry.path, label: entry.path, entry, level: 0 }));
      map.replaceChildren(canvas, ...plots.map(({ key }, index) => {
        const button = document.createElement('button');
        button.dataset.plot = String(index);
        button.textContent = key;
        return button;
      }));
      paintWorld(graphics, plots, overview);
      const [scene, camera] = rendered.lastCall!;
      const positions = new Map([...map.querySelectorAll('button')].map((button) => {
        const path = button.textContent!;
        const site = scene.getObjectByName(path)!;
        const foundation = site.getWorldPosition(new T.Vector3());
        if (overview) expect(foundation.y).toBeGreaterThan(0);
        const { x, y } = foundation.project(camera);
        const sign = ['--plot-x', '--plot-y'].map((key) => parseFloat(button.style.getPropertyValue(key)));
        expect(sign[0]).toBeCloseTo((1 + x) * 50);
        expect(sign[1]).toBeCloseTo((1 - y) * 50);
        if (!overview) {
          for (const percent of sign) {
            expect(percent).toBeGreaterThanOrEqual(24);
            expect(percent).toBeLessThanOrEqual(76);
          }
        }
        return [path, sign] as const;
      }));
      return { scene, positions };
    }

    const entries = districts.slice(0, overview ? 6 : 4);
    const a = paintEntries(entries);
    const oldTown = a.scene.children.at(-1)!;
    const oldDraws = onInstanceDisposal(oldTown);
    const oldMaps = ownedTextures(oldTown).map((map) => {
      const released = vi.fn();
      map.addEventListener('dispose', released);
      return released;
    });
    expect(oldMaps.length).toBeGreaterThanOrEqual(entries.length + 1);
    const retained = entries.slice(1).reverse();
    const b = paintEntries([folder('docs', '.md', 147), ...retained]);
    expect(oldTown.parent).toBeNull();
    expect(oldMaps.every((release) => release.mock.calls.length === 1)).toBe(true);
    expect(oldDraws.every((release) => release.mock.calls.length === 1)).toBe(true);
    for (const { path } of retained) expect(b.positions.get(path)).toEqual(a.positions.get(path));

    const target = retained[0]!.path;
    expect(renderer.shadowMap.needsUpdate).toBe(true);
    renderer.shadowMap.needsUpdate = false;
    graphics.focus(target);
    expect(renderer.shadowMap.autoUpdate).toBe(false);
    expect(renderer.shadowMap.needsUpdate).toBe(false);
    const [scene, camera] = rendered.lastCall!;
    const spot = scene.getObjectByName(target)!.getWorldPosition(new T.Vector3()).project(camera);
    expect(spot.x).toBeCloseTo(0);
    expect(Math.abs(spot.y)).toBeLessThan(0.4);
    const beforeTurn = camera.position.clone();
    const lot = scene.getObjectByName(target)!;
    graphics.turn(1);
    expect(camera.position.distanceTo(beforeTurn)).toBeGreaterThan(1);
    expect(lot.getWorldPosition(new T.Vector3()).project(camera).x).toBeCloseTo(0);
    graphics.turn(-1);
    expect(camera.position.distanceTo(beforeTurn)).toBeLessThan(1e-6);
    expect(renderer.shadowMap.needsUpdate).toBe(false);
    const newDraws = onInstanceDisposal(b.scene.children.at(-1)!);
    graphics.close();
    expect(newDraws.every((release) => release.mock.calls.length === 1)).toBe(true);
    expect(disconnect).toHaveBeenCalledOnce();
    expect(renderer.dispose).toHaveBeenCalledOnce();
    graphics.close();
    expect(renderer.dispose).toHaveBeenCalledOnce();
    expect(renderer.forceContextLoss).toHaveBeenCalledOnce();
  });

  it('preserves the framebuffer on unchanged paint and updates it once per resize or pixel ratio change', () => {
    canvasEnvironment();
    let resized = () => {};
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resized = callback; }
      observe() {} disconnect() {}
    });
    vi.stubGlobal('devicePixelRatio', 2);
    let width = 640, height = 480;
    const canvas = document.createElement('canvas');
    Object.defineProperties(canvas, {
      clientWidth: { get: () => width }, clientHeight: { get: () => height },
    });
    const resetWidth = vi.spyOn(canvas, 'width', 'set');
    const resetHeight = vi.spyOn(canvas, 'height', 'set');
    const graphics = estate(canvas, 42);
    const renderer: T.WebGLRenderer = vi.mocked(T.WebGLRenderer).mock.results[0]!.value;
    const rendered = vi.mocked(renderer.render).mock;
    const entry: RepositoryEntry = { path: 'src/estate.ts', extension: '.ts', files: 1, changed: 0, folder: false };
    const plots: Plot[] = [{ key: entry.path, label: entry.path, entry, level: 0 }];

    paintWorld(graphics, plots, true);
    expect([canvas.width, canvas.height]).toEqual([1280, 960]);
    expect(resetWidth).toHaveBeenCalledOnce();
    expect(resetHeight).toHaveBeenCalledOnce();
    const [scene, camera] = rendered.lastCall!;
    const originalTown = scene.children.at(-1);
    const originalRenders = rendered.calls.length;

    paintWorld(graphics, plots, true);
    resized();
    expect(scene.children.at(-1)).not.toBe(originalTown);
    expect(rendered.calls.length).toBeGreaterThan(originalRenders);
    expect([canvas.width, canvas.height]).toEqual([1280, 960]);
    expect(resetWidth).toHaveBeenCalledOnce();
    expect(resetHeight).toHaveBeenCalledOnce();

    width = 800;
    height = 500;
    resized();
    expect([canvas.width, canvas.height]).toEqual([1600, 1000]);
    expect(resetWidth).toHaveBeenCalledTimes(2);
    expect(resetHeight).toHaveBeenCalledTimes(2);
    expect(camera).toBeInstanceOf(T.OrthographicCamera);
    const frame = camera as T.OrthographicCamera;
    expect((frame.right - frame.left) / (frame.top - frame.bottom)).toBeCloseTo(width / height);

    vi.stubGlobal('devicePixelRatio', 1.25);
    resized();
    expect([canvas.width, canvas.height]).toEqual([1000, 625]);
    expect(resetWidth).toHaveBeenCalledTimes(3);
    expect(resetHeight).toHaveBeenCalledTimes(3);
    expect(canvas.style.width).toBe('');
    expect(canvas.style.height).toBe('');
    graphics.close();
  });

  it('retains a grounded camera across resize and source return, and renders only while input is held', () => {
    canvasEnvironment();
    let resized = () => {}, visible = (_shown: boolean) => {};
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resized = callback; }
      observe() {} disconnect() {}
    });
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: IntersectionObserverCallback) {
        visible = (shown: boolean) => callback([{ isIntersecting: shown } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      }
      observe() {} disconnect() {}
    });
    let now = 0, frame = 0, width = 920;
    const frames = new Map<number, FrameRequestCallback>();
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++frame, callback); return frame; });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    function tick() {
      now += 50;
      const scheduled = [...frames.values()];
      frames.clear();
      for (const callback of scheduled) callback(now);
    }
    const canvas = document.createElement('canvas');
    Object.defineProperties(canvas, { clientWidth: { get: () => width }, clientHeight: { value: 600 } });
    const graphics = estate(canvas, 42);
    const renderer = vi.mocked(T.WebGLRenderer).mock.results[0]!.value;
    const plots: Plot[] = districts.map(entry => ({ key: entry.path, label: entry.path, entry, level: 0 }));
    paintWorld(graphics, plots, true, 'project-a/root');
    expect(graphics.roam(true)).toBe(true);
    const gate = graphics.save()!;
    expect(vi.mocked(renderer.render).mock.lastCall![1]).toBeInstanceOf(T.PerspectiveCamera);
    expect(frames.size).toBe(0);
    graphics.nudge('turn-right');
    expect(frames.size).toBe(0);
    expect(graphics.save()!.bearing).toBeGreaterThan(gate.bearing);
    graphics.reset();
    graphics.control('right', true);
    for (let i = 0; i < 3; i++) tick();
    graphics.control('right', false);
    graphics.look(40, -20);
    const origin = graphics.save()!;
    expect(origin.x).not.toBe(gate.x);
    expect(origin.bearing).not.toBe(gate.bearing);
    expect(frames.size).toBe(0);
    const rendered = vi.mocked(renderer.render).mock.calls.length;
    tick();
    expect(renderer.render).toHaveBeenCalledTimes(rendered);
    const scene = vi.mocked(renderer.render).mock.lastCall![0];
    const building = scene.getObjectByName('crates')!;
    const address = building.getWorldPosition(new T.Vector3());
    width = 390;
    resized();
    expect(graphics.save()).toEqual(origin);
    expect(scene.getObjectByName('crates')).toBe(building);
    expect(building.getWorldPosition(new T.Vector3())).toEqual(address);
    paintWorld(graphics, plots.map(p => ({ ...p, entry: { ...p.entry!, changed: 1 } })), true, 'project-a/root');
    expect(graphics.save()).toEqual(origin);
    graphics.roam(false);
    paintWorld(graphics, plots.slice(0, 4), false, 'project-a/crates');
    graphics.roam(true);
    graphics.roam(false);
    paintWorld(graphics, plots, true, 'project-a/root', origin);
    graphics.roam(true);
    expect(graphics.save()).toEqual(origin);
    graphics.control('forward', true);
    expect(frames.size).toBe(1);
    window.dispatchEvent(new Event('blur'));
    expect(frames.size).toBe(0);
    tick();
    expect(graphics.save()).toEqual(origin);
    graphics.control('forward', true);
    visible(false);
    expect(frames.size).toBe(0);
    visible(true);
    tick();
    expect(graphics.save()).toEqual(origin);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    graphics.control('forward', true);
    expect(frames.size).toBe(0);
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(frames.size).toBe(0);
    graphics.control('forward', true);
    graphics.close();
    expect(frames.size).toBe(0);
    expect(renderer.dispose).toHaveBeenCalledOnce();
    expect(canvas.dataset.rendered).toBeUndefined();
  });

  it('keeps held movement responsive without drawing stationary collision or opposing input', () => {
    canvasEnvironment();
    let now = 0, frame = 0;
    const frames = new Map<number, FrameRequestCallback>();
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++frame, callback); return frame; });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    function tick() {
      now += 50;
      const scheduled = [...frames.values()];
      frames.clear();
      for (const callback of scheduled) callback(now);
    }
    const canvas = document.createElement('canvas');
    Object.defineProperties(canvas, { clientWidth: { value: 920 }, clientHeight: { value: 600 } });
    const graphics = estate(canvas, 42);
    const renderer: T.WebGLRenderer = vi.mocked(T.WebGLRenderer).mock.results[0]!.value;
    const entry: RepositoryEntry = { path: 'src/estate.ts', extension: '.ts', files: 1, changed: 0, folder: false };
    const plots: Plot[] = [{ key: entry.path, label: entry.path, entry, level: 0 }];
    paintWorld(graphics, plots, true, 'project-a/root');
    expect(graphics.roam(true)).toBe(true);
    // Walk from the real gate straight toward its facade, without a diagonal slide.
    paintWorld(graphics, plots, true, 'project-a/root', { ...graphics.save()!, bearing: 0, tilt: 0 });
    const gate = graphics.save()!;
    const initialDraws = vi.mocked(renderer.render).mock.calls.length;
    graphics.control('forward', true);
    graphics.control('back', true);
    tick();
    expect(graphics.save()).toEqual(gate);
    expect(renderer.render).toHaveBeenCalledTimes(initialDraws);
    expect(frames.size).toBe(1);
    graphics.control('back', false);

    let collided = false;
    for (let i = 0; i < 120; i++) {
      const before = graphics.save()!;
      const draws = vi.mocked(renderer.render).mock.calls.length;
      tick();
      const after = graphics.save()!;
      if (after.x === before.x && after.y === before.y && after.z === before.z) {
        expect(renderer.render).toHaveBeenCalledTimes(draws);
        collided = true;
        break;
      }
    }
    expect(collided).toBe(true);
    const stopped = graphics.save()!;
    expect(stopped.z).toBeLessThan(gate.z);
    const draws = vi.mocked(renderer.render).mock.calls.length;
    for (let i = 0; i < 4; i++) tick();
    expect(graphics.save()).toEqual(stopped);
    expect(renderer.render).toHaveBeenCalledTimes(draws);
    expect(frames.size).toBe(1);

    graphics.control('turn-right', true);
    tick();
    expect(graphics.save()!.bearing).toBeGreaterThan(stopped.bearing);
    expect(renderer.render).toHaveBeenCalledTimes(draws + 1);
    graphics.control('turn-right', false);
    graphics.control('forward', false);
    expect(frames.size).toBe(0);
    tick();
    expect(renderer.render).toHaveBeenCalledTimes(draws + 1);
    graphics.close();
  });

  it.each([[390, 900], [1100, 680]])('centers the street entrance on arrival and direct travel at %i × %i', (width, height) => {
    canvasEnvironment();
    const canvas = document.createElement('canvas');
    Object.defineProperties(canvas, { clientWidth: { value: width }, clientHeight: { value: height } });
    const graphics = estate(canvas, 42);
    const renderer: T.WebGLRenderer = vi.mocked(T.WebGLRenderer).mock.results[0]!.value;
    const places = [districts[0]!, districts[1]!, { path: 'src/rotated.ts', extension: '.ts', folder: false, files: 1, changed: 0 }];
    const plots: Plot[] = places.map(entry => ({ key: entry.path, label: entry.path, entry, level: 0 }));
    try {
      paintWorld(graphics, plots, true);
      vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 25, width, height));
      const [town, overview] = vi.mocked(renderer.render).mock.lastCall!;
      for (const plot of plots) {
        const door = town.getObjectByName(plot.key)!.getObjectByName('threshold')!;
        const point = door.localToWorld(new T.Vector3(0, 1, 0)).project(overview);
        expect(graphics.pick(10 + (point.x + 1) * width / 2, 25 + (1 - point.y) * height / 2)).toBe(plot.key);
      }
      graphics.focus('crates');
      expect(graphics.roam(true)).toBe(true);
      for (const plot of plots) {
        if (plot.key !== 'crates') graphics.reset(plot.key);
        const [scene, camera] = vi.mocked(renderer.render).mock.lastCall!;
        const lot = scene.getObjectByName(plot.key)!;
        if (plot.entry!.folder) {
          const podium = lot.getObjectByName('podium')!;
          const ray = new T.Raycaster();
          ray.setFromCamera(new T.Vector2(), camera);
          const hit = podium.worldToLocal(ray.intersectObject(scene, true)[0]!.point);
          expect(hit.x).toBeCloseTo(0);
          expect(hit.y).toBeCloseTo(FLOOR * 0.34);
        } else {
          const door = lot.getObjectByName('threshold')!;
          const eye = door.localToWorld(new T.Vector3(0, 1.3, 0)).project(camera);
          expect(eye.x).toBeCloseTo(0);
          expect(eye.y).toBeCloseTo(0);
        }
        expect(graphics.location()?.path).toBe(plot.key);
      }
    } finally { graphics.close(); }
  });

  it.each(['threshold', 'plaque', 'street-entrance'])('keeps the actual door and plaque for a folder named %s', path => {
    canvasEnvironment();
    const map = document.createElement('div'), canvas = map.appendChild(document.createElement('canvas'));
    Object.defineProperties(canvas, { clientWidth: { value: 920 }, clientHeight: { value: 680 } });
    const sign = map.appendChild(document.createElement('button'));
    sign.dataset.plot = '0';
    const graphics = estate(canvas, 42);
    const renderer: T.WebGLRenderer = vi.mocked(T.WebGLRenderer).mock.results[0]!.value;
    try {
      paintWorld(graphics, [{ key: path, label: path, entry: folder(path, '.ts', 10), level: 0 }], true);
      expect(graphics.roam(true)).toBe(true);
      const [scene, camera] = vi.mocked(renderer.render).mock.lastCall!;
      const lot = scene.getObjectByName(path)!;
      const door = lot.getObjectByName('centre')!.getObjectByName('threshold')!;
      const eye = door.localToWorld(new T.Vector3(0, 1.3, 0)).project(camera);
      expect(eye.x).toBeCloseTo(0);
      expect(eye.y).toBeCloseTo(0);
      const plaque = lot.children.find(child => child.name === 'plaque')!.getWorldPosition(new T.Vector3());
      plaque.y += lot.scale.y * 0.45;
      expect(sign.dataset.offscreen).toBe('false');
      expect(parseFloat(sign.style.getPropertyValue('--plot-y'))).toBeCloseTo((1 - plaque.project(camera).y) * 50);
    } finally { graphics.close(); }
  });

  it.each([920, 460])('shows the nearby gate without projecting distant names through its facade at width %s', (width) => {
    canvasEnvironment();
    const map = document.createElement('div'), canvas = map.appendChild(document.createElement('canvas'));
    Object.defineProperties(canvas, { clientWidth: { value: width }, clientHeight: { value: 680 } });
    const plots: Plot[] = districts.map(entry => ({ key: entry.path, label: entry.path, entry, level: 0 }));
    const signs = plots.map((plot, index) => {
      const button = map.appendChild(document.createElement('button'));
      button.dataset.plot = String(index);
      button.textContent = plot.key;
      return button;
    });
    const graphics = estate(canvas, 42);
    paintWorld(graphics, plots, true, 'project-a/root');
    expect(graphics.roam(true)).toBe(true);
    expect(signs[0]!.dataset.offscreen).toBe('false');
    const visible = signs.filter(sign => sign.dataset.offscreen === 'false');
    expect(visible.length).toBeGreaterThan(0);
    expect(visible.length).toBeLessThanOrEqual(3);
    expect(visible.length).toBeLessThan(signs.length);
    const renderer = vi.mocked(T.WebGLRenderer).mock.results[0]!.value;
    const [scene, camera] = vi.mocked(renderer.render).mock.lastCall!;
    const building = scene.getObjectByName('crates')!;
    const center = building.getWorldPosition(new T.Vector3());
    expect(camera.position.distanceTo(center)).toBeGreaterThan(building.scale.x * 4);
    graphics.look(Math.PI / 0.004, 0);
    expect(signs[0]!.dataset.offscreen).toBe('true');
    graphics.close();
  });

  it('coalesces guided steps behind an unfinished frame and paints the final pose after movement stops', () => {
    canvasEnvironment();
    const frames = new Map<number, FrameRequestCallback>();
    let serial = 0;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.set(++serial, callback);
      return serial;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    function tick() {
      const due = [...frames.values()];
      frames.clear();
      for (const callback of due) callback(performance.now());
    }
    const canvas = document.createElement('canvas');
    Object.defineProperties(canvas, { clientWidth: { value: 920 }, clientHeight: { value: 600 } });
    const graphics = estate(canvas, 42);
    const renderer: T.WebGLRenderer = vi.mocked(T.WebGLRenderer).mock.results[0]!.value;
    const gl = renderer.getContext() as WebGL2RenderingContext;
    const plots: Plot[] = districts.slice(0, 2).map(entry => ({ key: entry.path, label: entry.path, entry, level: 0 }));
    const map = connectedWorld(plots);
    const [road] = graphics.walk(plots, worldSlots(map, 6), map);
    const step = (distance: number) => graphics.step({ path: road!.path, distance, side: 0, facing: 1 }, 0);
    const rendered = vi.mocked(renderer.render);
    const framesDrawn: T.Vector3[] = [];
    rendered.mockImplementation((_scene, camera) => framesDrawn.push(camera.position.clone()));
    step(0);
    expect(rendered).toHaveBeenCalledOnce();
    vi.mocked(gl.clientWaitSync).mockReturnValue(gl.TIMEOUT_EXPIRED);
    step(.1);
    step(.2);
    step(road!.length);
    expect(frames.size).toBe(1);
    tick();
    expect(rendered).toHaveBeenCalledOnce();
    expect(frames.size).toBe(1);
    vi.mocked(gl.clientWaitSync).mockReturnValue(gl.ALREADY_SIGNALED);
    tick();
    expect(rendered).toHaveBeenCalledTimes(2);
    expect(framesDrawn[1]!.distanceTo(framesDrawn[0]!)).toBeGreaterThan(1);
    expect(gl.deleteSync).toHaveBeenCalledOnce();
    expect(frames.size).toBe(0);
    step(road!.length);
    expect(framesDrawn[2]).toEqual(framesDrawn[1]);
    vi.mocked(gl.clientWaitSync).mockReturnValue(gl.TIMEOUT_EXPIRED);
    step(.3);
    expect(frames.size).toBe(1);
    graphics.close();
    expect(gl.deleteSync).toHaveBeenCalledTimes(3);
    expect(frames.size).toBe(0);
    tick();
    expect(rendered).toHaveBeenCalledTimes(3);
  });

  it('hands the renderer between guided Walk and Free roam', () => {
    canvasEnvironment();
    let resized = () => {};
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resized = callback; }
      observe() {} disconnect() {}
    });
    const schedule = vi.fn(() => 42), cancel = vi.fn();
    vi.stubGlobal('requestAnimationFrame', schedule);
    vi.stubGlobal('cancelAnimationFrame', cancel);
    const canvas = document.createElement('canvas');
    Object.defineProperties(canvas, { clientWidth: { value: 920 }, clientHeight: { value: 600 } });
    const graphics = estate(canvas, 42);
    const renderer: T.WebGLRenderer = vi.mocked(T.WebGLRenderer).mock.results[0]!.value;
    const rendered = vi.mocked(renderer.render).mock;
    const plots: Plot[] = districts.slice(0, 4).map(entry => ({ key: entry.path, label: entry.path, entry, level: 0 }));
    paintWorld(graphics, plots, true, 'project-a/root');
    const estateScene = rendered.lastCall![0];
    expect(graphics.roam(true)).toBe(true);
    graphics.control('forward', true);
    expect(schedule).toHaveBeenCalledOnce();
    const connected = connectedWorld(plots);
    const roads = graphics.walk(plots, worldSlots(connected, 6), connected);
    expect(cancel).toHaveBeenCalledWith(42);
    expect(graphics.save()).toBeNull();
    const angle = graphics.step({ path: roads[0]!.path, distance: 0.1, side: 0, facing: 1 }, 0, { yaw: 0.3, pitch: 0.1 });
    expect(Number.isFinite(angle)).toBe(true);
    const [guidedScene, guidedCamera] = rendered.lastCall!;
    const rotation = guidedCamera.quaternion.clone();
    expect(guidedScene).not.toBe(estateScene);
    const count = rendered.calls.length;
    // Child layout starts Walk before these parent passive effects run.
    expect(graphics.roam(false)).toBe(false);
    paintWorld(graphics, plots, false, 'project-a/street');
    graphics.focus(plots[0]!.key);
    expect(rendered.calls.length).toBe(count);
    resized();
    expect(rendered.lastCall![0]).toBe(guidedScene);
    expect(rendered.lastCall![1].quaternion.equals(rotation)).toBe(true);
    graphics.cast([{ role: 'traveller', actorId: 'scout', threadId: 'thread-scout', name: 'Scout', active: true, requests: 0 }]);
    expect(rendered.lastCall![0]).toBe(guidedScene);
    expect(rendered.lastCall![1].quaternion.equals(rotation)).toBe(true);
    const threads = () => {
      const ids: string[] = [];
      guidedScene.traverse(({ userData }) => {
        if (typeof userData.threadId === 'string') ids.push(userData.threadId);
      });
      return ids;
    };
    expect(threads()).toEqual(['thread-scout']);
    graphics.cast([]);
    expect(threads()).toEqual([]);
    graphics.overview();
    expect(rendered.lastCall![0]).toBe(estateScene);
    expect(graphics.roam(true)).toBe(true);
    const freeCamera = rendered.lastCall![1];
    graphics.overview();
    expect(rendered.lastCall![1]).toBe(freeCamera);
    expect(graphics.save()).not.toBeNull();
    graphics.close();
    const closedCount = rendered.calls.length;
    graphics.overview();
    graphics.roam(false);
    expect(rendered.calls.length).toBe(closedCount);
    expect(renderer.dispose).toHaveBeenCalledOnce();
  });
});
