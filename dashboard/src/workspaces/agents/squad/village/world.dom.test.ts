import * as T from 'three';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Operation } from '../model.ts';
import type * as paint from './paint.ts';
import type { Resident } from './residents.ts';
import { geometryBytes } from './loadBuilding.testHelper.ts';
import { addressOf, lots } from './geography.ts';
import * as terrain from './landscape.ts';
import { mountWorld } from './world.ts';

const rendered = vi.hoisted(() => new Map<HTMLCanvasElement, { scene: T.Scene; camera: T.Camera }>());
let adapter: string | undefined;

vi.mock('three', async (importOriginal) => {
  const three = await importOriginal<typeof T>();
  return {
    ...three,
    WebGLRenderer: vi.fn(class {
      shadowMap = { enabled: false, autoUpdate: true, needsUpdate: false, type: 0 };
      toneMapping = 0;
      toneMappingExposure = 1;
      canvas: HTMLCanvasElement;
      constructor({ canvas }: { canvas: HTMLCanvasElement }) {
        this.canvas = canvas;
      }
      getContext = () => ({
        getExtension: () => adapter ? { UNMASKED_RENDERER_WEBGL: 0x9246 } : null,
        getParameter: () => adapter,
        fenceSync: () => ({}), clientWaitSync: () => 0x911a, deleteSync() {},
      });
      setPixelRatio() {}
      setSize() {}
      render(scene: T.Scene, camera: T.Camera) {
        rendered.set(this.canvas, { scene, camera });
        scene.updateMatrixWorld();
      }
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
        save() {}, restore() {}, setTransform() {}, resetTransform() {}, rect() {}, strokeRect() {}, clip() {},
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
  now = 0;
  frames = [];
  hidden = false;
  rendered.clear();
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

function mount() {
  const canvas = document.createElement('canvas');
  Object.defineProperty(canvas, 'clientWidth', { value: 800 });
  Object.defineProperty(canvas, 'clientHeight', { value: 600 });
  canvas.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
  const walk = vi.fn();
  const show = vi.fn();
  const scene = mountWorld(canvas, show, () => {}, () => {}, walk, 7);
  mounted.push(scene);
  return { canvas, scene, walk, show };
}

function world(row: Resident, options: Options = {}) {
  vi.spyOn(terrain, 'landscape').mockImplementation(() => new T.Group());
  const { canvas, scene } = mount();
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

it('builds only the current overview when a street returns the canvas', () => {
  const terrainFor = vi.spyOn(terrain, 'landscape').mockImplementation(() => new T.Group());
  const { scene } = mount();
  const show = (lot: number) =>
    scene.update([[{ ...lead(), lot }]], null, false, true, false, new Map(), null);
  show(0);
  const street = scene.streets(vi.fn());
  show(2);
  step();
  expect(terrainFor).not.toHaveBeenCalled();
  street.release();
  step(2);
  expect(terrainFor).toHaveBeenCalledOnce();
  expect(terrainFor.mock.calls[0]![0]).toHaveLength(3);
  const first = terrainFor.mock.results[0]!.value as T.Group;
  expect(first.parent).not.toBeNull();
  show(2);
  step();
  expect(terrainFor).toHaveBeenCalledOnce();
  show(3);
  show(4);
  step(2);
  expect(first.parent).toBeNull();
  expect(terrainFor).toHaveBeenCalledTimes(2);
  expect(terrainFor.mock.calls[1]![0]).toHaveLength(5);
});

it('leaves room for input after a slow draw and resumes with the latest activity', () => {
  const subject = world(lead('file_search'));
  step();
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

it.each([undefined, 'ANGLE (Apple, ANGLE Metal Renderer)'])('keeps the full street view on %s', name => {
  adapter = name;
  const { scene } = world(lead());
  const redraw = vi.fn();
  const view = scene.streets(redraw);
  expect(view.singlePass).toBe(false);
  expect(view.renderer.shadowMap.enabled).toBe(true);
  view.wake();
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
  step();
  expect(first.neutralFrame).toBe(false);
  first.release(true);
  const replay = scene.streets(vi.fn());
  expect(replay.neutralFrame).toBe(true);
  replay.release(true);
  const draw = vi.fn();
  const admitted = scene.streets(draw);
  expect(admitted.neutralFrame).toBe(true);
  step();
  expect(draw).toHaveBeenCalledOnce();
  expect(admitted.neutralFrame).toBe(false);
  admitted.release();
  canvas.remove();
});

it('projects resident controls before building terrain on a software renderer', () => {
  adapter = 'SwiftShader';
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const landscape = vi.spyOn(terrain, 'landscape').mockImplementation(() => new T.Group());
  const { scene, show, canvas } = mount();
  scene.update([[lead()]], null, false, true, false, new Map(), null);
  step(2);
  expect(show).toHaveBeenCalledWith(expect.objectContaining({
    tags: expect.arrayContaining([expect.objectContaining({ key: 'lead' })]),
  }));
  expect(landscape).not.toHaveBeenCalled();
  expect(rendered.has(canvas)).toBe(false);
  expect(canvas.dataset.level).toBeUndefined();
  step();
  expect(landscape).toHaveBeenCalledOnce();
  expect(rendered.has(canvas)).toBe(true);
  expect(canvas.dataset.level).toBe('home');
});

it('allows input between slow software frames and coalesces pending street draws', () => {
  adapter = 'ANGLE (Google, Vulkan 1.3 (SwiftShader Device (Subzero)))';
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  const { scene } = world(lead());
  const redraw = vi.fn();
  const view = scene.streets(redraw);
  expect(view.singlePass).toBe(true);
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
  step();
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
  step();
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
  step();
  subject.update(lead('file_change'));
  step(3);
  const frozen = subject.position;
  subject.update(lead('file_change'), { paused: true });
  testing.update(lead('test'), { paused: true });
  expect(trace(subject, 10).every((p) => p.distanceTo(frozen) === 0)).toBe(true);

  const station = world(lead('test'), { paused: true });
  subject.update(lead('test'), { paused: true });
  step();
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
  step();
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
  step();
  subject.update(lead('work', 'subagent'));
  alongside(subject, travelling, 10);
});

it('walks a travelling resident back to the yard when it is selected', () => {
  const subject = world(lead('subagent'));
  step();
  const gate = subject.position;
  untilAway(subject, gate, 3);
  const before = subject.position;
  subject.update(lead('subagent'), { id: 'lead' });
  expect(largestStride([before, ...trace(subject, 40)])).toBeLessThan(walkingStride);
});

it('uses the shipped street geometry for nearby residents and retains it through a change of work', async () => {
  const bytes = await geometryBytes('streets');
  const fetchAsset = vi.fn(async () => new Response(bytes));
  vi.stubGlobal('fetch', fetchAsset);
  const subject = world(lead('file_search'));
  step();
  expect(fetchAsset).toHaveBeenCalledOnce();
  const buildingMeshes = () => {
    const meshes = new Set<T.BufferGeometry>();
    subject.view.traverse(part => {
      if (part instanceof T.Mesh && part.geometry.getAttribute('color') && part.geometry.userData.shared)
        meshes.add(part.geometry);
    });
    return meshes;
  };
  await vi.waitFor(() => {
    step();
    expect(buildingMeshes().size).toBeGreaterThanOrEqual(7);
  });
  const before = buildingMeshes();
  const released = vi.fn();
  for (const geometry of before) geometry.addEventListener('dispose', released);
  subject.update(lead('test'));
  step();
  expect(buildingMeshes()).toEqual(before);
  expect(released).not.toHaveBeenCalled();
  expect(fetchAsset).toHaveBeenCalledOnce();
  mounted.pop()!.close();
  expect(released).toHaveBeenCalledTimes(before.size);
});

it('frames a sparse street around the occupied doorstep when paging to the current thread', () => {
  const row = lead('test');
  const other = { ...row, actor: { ...row.actor, id: 'other', threadId: 'other-thread' } };
  const subject = world(other);
  subject.scene.update([[other], [row]], null, false, false, false, new Map(), null);
  subject.scene.visit(1);
  step(8);
  const { x, z, width } = subject.scene.viewpoint();
  const { house, at } = addressOf(row, lots(2)[1]!);
  expect(x).toBeCloseTo((house.x + at.x) / 2);
  expect(z).toBeCloseTo((house.z + at.z) / 2);
  expect(width).toBeLessThan(20);
});

it('keeps district and street picks on occupied lots across the same resident landscape', () => {
  vi.stubGlobal('Path2D', class { lineTo() {} });
  const { canvas, scene, walk } = mount();
  canvas.setPointerCapture = () => {};
  walk.mockImplementation(scene.visit);
  const row = lead();
  const street = (lot: number, district: string, requests = 0) => [{
    ...row, lot, district, requests,
    actor: { ...row.actor, id: 'resident-' + lot, threadId: 'thread-' + lot },
  }];
  // The two central streets share a district across the river. Only the second has a request.
  const streets = [street(30, 'north'), street(1, 'center'), street(0, 'center', 1), street(42, 'south')];
  scene.update(streets, null, false, true, false, new Map(), null);
  scene.reset();
  step();
  const { scene: view, camera } = rendered.get(canvas)!;
  const garden = view.getObjectByName('agent-hub-garden')!;
  const centers = lots(43);
  function pickRequest(lot: number) {
    expect(garden.parent).toBe(view);
    expect(garden.visible).toBe(true);
    expect(canvas.dataset.detail).toBe('0');
    const lanterns: T.Object3D[] = [];
    view.traverseVisible(part => {
      if (part.name === 'request-lantern') lanterns.push(part);
    });
    expect(lanterns).toHaveLength(1);
    const lantern = lanterns[0]!;
    expect(lantern.parent!.getWorldPosition(new T.Vector3())).toEqual(centers[lot]);
    const point = lantern.getWorldPosition(new T.Vector3()).project(camera);
    const tap = { pointerId: 1, button: 0, clientX: (1 + point.x) * 400, clientY: (1 - point.y) * 300 };
    const calls = walk.mock.calls.length;
    canvas.dispatchEvent(new PointerEvent('pointerdown', { ...tap, clientX: tap.clientX + 30 }));
    canvas.dispatchEvent(new PointerEvent('pointerup', tap));
    expect(walk).toHaveBeenCalledTimes(calls);
    canvas.dispatchEvent(new PointerEvent('pointerdown', tap));
    canvas.dispatchEvent(new PointerEvent('pointerup', tap));
  }
  expect(canvas.dataset.level).toBe('district');
  for (const [resident] of streets) {
    const edge = centers[resident!.lot]!.clone().project(camera);
    expect(Math.max(Math.abs(edge.x), Math.abs(edge.y))).toBeLessThan(1);
  }
  pickRequest(1);
  expect(walk).toHaveBeenLastCalledWith(1, true);
  step();
  expect(canvas.dataset.level).toBe('street');
  pickRequest(0);
  expect(walk).toHaveBeenLastCalledWith(2, false);
  step();
  expect(canvas.dataset.level).toBe('home');
  expect(garden.visible).toBe(true);
  const { house, at } = addressOf(streets[2]![0]!, centers[0]!);
  expect(scene.viewpoint().x).toBeCloseTo((house.x + at.x) / 2);
  expect(scene.viewpoint().z).toBeCloseTo((house.z + at.z) / 2);
  scene.reset();
  step();
  pickRequest(1);
  expect(walk).toHaveBeenCalledTimes(3);
});
