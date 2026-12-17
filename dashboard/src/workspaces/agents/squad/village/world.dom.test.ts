import * as T from 'three';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Operation } from '../model.ts';
import type * as paint from './paint.ts';
import type { Resident } from './residents.ts';
import { geometryBytes } from './loadBuilding.testHelper.ts';
import { departingLane, districtPlaces, districtRoute, laneBend, streetStyle, surveySize } from './coastalDistrict.ts';
import { coastalScene } from './coastalScene.ts';
import { coastalRoute } from './coastalRoutes.ts';
import { summit } from './springRoutes.ts';
import { group, dispose, walkableLayer } from './models.ts';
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
      get domElement() { return this.canvas; }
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
  now = 0;
  frames = [];
  hidden = false;
  rendered.clear();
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

function mount(size = { width: 800, height: 600 }) {
  const canvas = document.createElement('canvas');
  Object.defineProperty(canvas, 'clientWidth', { get: () => size.width });
  Object.defineProperty(canvas, 'clientHeight', { get: () => size.height });
  canvas.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
  const walk = vi.fn();
  const show = vi.fn();
  const scene = mountWorld(canvas, show, () => {}, () => {}, walk, 7);
  mounted.push(scene);
  return { canvas, scene, walk, show };
}

function world(row: Resident, options: Options = {}) {
  const { canvas, scene } = mount();
  const view = new T.Scene();
  const camera = new T.PerspectiveCamera(50, 4 / 3, .055, 145);
  const surface = scene.streets(() => {
    surface.map.frame(camera, 'library', now, false, new Map(), new Map());
    surface.renderer.render(view, camera);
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

it.each([undefined, 'ANGLE (Apple, ANGLE Metal Renderer)'])('keeps the full street view on %s', name => {
  adapter = name;
  const { scene } = mount();
  const redraw = vi.fn();
  const view = scene.streets(redraw);
  expect(view.singlePass).toBe(false);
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

it('leaves the software warmup paints free for input before the first shared frame', () => {
  adapter = 'SwiftShader';
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const subject = world(lead());
  step(2);
  expect(rendered.size).toBe(0);
  step();
  expect(subject.resident.userData.actorId).toBe('lead');
});

it('allows input between slow software frames and coalesces pending street draws', () => {
  adapter = 'ANGLE (Google, Vulkan 1.3 (SwiftShader Device (Subzero)))';
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  const { scene } = mount();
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
  coast.moor([{ id: 'pr-3', label: 'PR #3', state: 'open', scale: 1 }]);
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
    status: 'active' as const, requests: 0 };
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
