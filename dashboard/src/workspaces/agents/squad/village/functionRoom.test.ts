import * as T from 'three';
import { loadBuilding } from './loadBuilding.testHelper.ts';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { functionRoom, machinery, operationBench, operationNames, pickWorkshop } from './functionRoom.ts';
import { batch, dispose } from './models.ts';
import type { Block, Definition, Operation } from './program.ts';
import { sharedSurface } from './surfaces.ts';

const kinds: Operation['kind'][] = [
  'input', 'operation', 'branch', 'loop', 'call', 'read', 'write', 'await', 'return', 'throw', 'closure', 'unknown',
];
const branches: Block['exits'] = [{ to: 'occupied', kind: 'true' }, { to: 'available', kind: 'false' }];
const operation = (kind: Operation['kind'], index: number): Operation => ({
  id: 'step-' + index, line: index + 2, endLine: index + 2, text: 'step ' + index, kind,
});

function makeRoom(operations: Operation[], exits: Block['exits'] = [], observed?: Set<string>, selected?: number) {
  const definition: Definition = {
    id: 'reserve', name: 'reserveTable', owner: 'Bookings', kind: 'method', line: 1, endLine: 9000,
    exported: true, limitations: [], blocks: [
      { id: 'entry', operations, exits },
      { id: 'occupied', operations: [operation('return', 9100)], exits: [] },
      { id: 'available', operations: [], exits: [] },
    ],
  };
  const room = new T.Group();
  functionRoom(room, definition, 0, observed, selected);
  room.updateMatrixWorld(true);
  return room;
}

function meshes(root: T.Object3D) {
  const found: T.Mesh[] = [];
  root.traverse(part => { if (part instanceof T.Mesh) found.push(part); });
  return found;
}

function solidBounds(room: T.Group) {
  const raw = new T.Matrix4(), world = new T.Matrix4();
  const bounds: T.Box3[] = [];
  for (const mesh of meshes(room)) {
    const { geometry } = mesh;
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    const box = geometry.boundingBox!;
    if (!(mesh instanceof T.InstancedMesh)) {
      bounds.push(box.clone().applyMatrix4(mesh.matrixWorld));
      continue;
    }
    for (let index = 0; index < mesh.count; index++) {
      mesh.getMatrixAt(index, raw);
      bounds.push(box.clone().applyMatrix4(world.multiplyMatrices(mesh.matrixWorld, raw)));
    }
  }
  return bounds;
}

function cyanTokenCount(room: T.Group) {
  let count = 0;
  for (const mesh of meshes(room)) {
    if (!(mesh instanceof T.InstancedMesh) || !mesh.instanceColor) continue;
    const tint = new T.Color();
    for (let i = 0; i < mesh.count; i++) {
      mesh.getColorAt(i, tint);
      if (tint.getHexString() === '46f5fa') count++;
    }
  }
  return count;
}

function ray(x: number, y: number, z: number, direction: T.Vector3) {
  return new T.Raycaster(new T.Vector3(x, y, z), direction);
}

function meshSignature(station: T.Object3D) {
  return meshes(station).map(mesh => [mesh.geometry.uuid,
    mesh instanceof T.InstancedMesh ? mesh.count : 1]).sort().join();
}

function watchPlaques() {
  const fillText = vi.fn();
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => ({ fillText }) }) });
  onTestFinished(() => { vi.unstubAllGlobals(); });
  return () => fillText.mock.calls.map(([label]) => label);
}

describe('function workshop', () => {
  it('can mount each mechanism without a bench, source text, or recording decoration', () => {
    const labels = watchPlaques();
    for (const [index, kind] of kinds.entries()) {
      const mount = new T.Group();
      machinery(mount, kind, operation(kind, index));
      batch(mount);
      const bounds = new T.Box3().setFromObject(mount);
      expect(bounds.max.y).toBeGreaterThan(0.4);
      expect(bounds.max.y).toBeLessThan(0.85);
      expect(Math.max(-bounds.min.x, bounds.max.x)).toBeLessThan(0.57);
      expect(mount.getObjectByName('function-operation')).toBeUndefined();
      expect(cyanTokenCount(mount)).toBe(0);
      dispose(mount);
    }
    expect(labels()).toEqual([]);
  });

  it('picks the turned side benches, center mechanism and exit plaques through the mounted workshop', async () => {
    const shell = await loadBuilding('workshop');
    watchPlaques();
    const room = makeRoom([operation('branch', 7), operation('write', 16), operation('call', 9)], branches, undefined, 1);
    room.position.y = shell.position.y = 180;
    for (const [width, height] of [[1440, 1000], [460, 900]] as const) {
      const aspect = width / height;
      const camera = new T.PerspectiveCamera(aspect < .8 ? 78 : 54, aspect, .055, 145);
      camera.position.set(0, 181.76, 4.55);
      camera.lookAt(0, 181.05, -1.5);
      const stacked = width <= 750;
      camera.setViewOffset(width, height, stacked ? 0 : Math.min(width * .16, 204), stacked ? height * .18 : 0, width, height);
      camera.updateMatrixWorld();
      const click = (x: number, y: number, z: number) => {
        const point = new T.Vector3(x, room.position.y + y, z).project(camera);
        expect(Math.max(Math.abs(point.x), Math.abs(point.y))).toBeLessThan(1);
        const caster = new T.Raycaster();
        caster.setFromCamera(new T.Vector2(point.x, point.y), camera);
        return pickWorkshop(room, caster, shell);
      };
      expect(click(-1.56, .46, -1.29)).toEqual({ operationId: 'step-7' });
      expect(click(0, 1.32, -1.12)).toEqual({ operationId: 'step-16' });
      expect(click(1.56, .46, -1.29)).toEqual({ operationId: 'step-9' });
      for (const distance of [0, 1, 2, 3]) {
        camera.position.z = 5.55 - distance;
        camera.lookAt(0, 181.05, -1.5);
        camera.updateMatrixWorld();
        expect(click(-.715, 1.9, -2.955)).toEqual(branches[0]);
        expect(click(.715, 1.9, -2.955)).toEqual(branches[1]);
      }
    }
    dispose(room);
    dispose(shell);
  });

  it('stops at a connecting pipe in front of a gate and skips hidden geometry', () => {
    const room = makeRoom([operation('write', 0), operation('branch', 1)], branches);
    const throughPipe = ray(.715, .49, 3, new T.Vector3(0, 0, -1));
    expect(pickWorkshop(room, throughPipe)).toBeUndefined();
    const pipe = room.getObjectByName('function-sequence')!;
    pipe.visible = false;
    expect(pickWorkshop(room, throughPipe)).toEqual(branches[1]);
    const actor = new T.Mesh(new T.BoxGeometry(.5, 1, .5), new T.MeshBasicMaterial());
    actor.position.set(.715, .49, 1);
    actor.updateMatrixWorld();
    expect(pickWorkshop(room, throughPipe, actor)).toBeUndefined();
    actor.visible = false;
    expect(pickWorkshop(room, throughPipe, actor)).toEqual(branches[1]);
    actor.geometry.dispose();
    actor.material.dispose();
    room.visible = false;
    expect(pickWorkshop(room, throughPipe)).toBeUndefined();
    dispose(room);
  });

  it('keeps the overflow count, title and empty space inert even in blocks with no benches', () => {
    const room = makeRoom([], Array.from({ length: 5 }, (_, i) => ({ kind: 'next', to: 'block-' + i })));
    const cast = (x: number, y: number) => pickWorkshop(room, ray(x, y, 3, new T.Vector3(0, 0, -1)));
    expect(cast(-1.845, 1.9)).toEqual({ kind: 'next', to: 'block-0' });
    expect(cast(1.845, 1.9)).toBeUndefined();
    expect(cast(0, 2.66)).toBeUndefined();
    expect(cast(0, 3.6)).toBeUndefined();
    dispose(room);
  });

  it('paints the selected block, source names, line numbers and the real exit destinations', () => {
    const labels = watchPlaques();
    const room = makeRoom([
      { ...operation('input', 0), text: 'seat?: Chair' },
      { ...operation('read', 1), reference: 'local', text: 'seat' },
      { ...operation('branch', 2), text: 'seat.taken' },
    ], branches, undefined, 1);
    expect(labels()).toEqual([
      'reserveTable', 'Block 1', '2 / 3', 'True → 2', 'False → 3',
      '1', 'INPUT · L2', 'seat', '2', 'LOCAL READ · L3', 'seat', '3', 'BRANCH · L4', 'seat.taken',
    ]);
    dispose(room);
  });

  it('routes both branch sockets to the actual doors from a turned or centered terminal bench', () => {
    const steps = [operation('read', 0), operation('read', 1), operation('read', 2), operation('branch', 3)];
    for (const selected of [2, 3]) {
      const room = makeRoom(steps, branches, undefined, selected);
      const terminal = room.children.find(part => part.userData.operationId === 'step-3')!;
      const pipes = room.children.filter(part => part.name === 'function-exit-pipe');
      const doors = room.children.filter(part => part.name === 'function-exit');
      expect(pipes.map(pipe => pipe.userData)).toEqual(branches.map(exit => ({ from: 'step-3', ...exit })));
      for (const [index, pipe] of pipes.entries()) {
        const solids = solidBounds(pipe as T.Group);
        const socket = terminal.localToWorld(new T.Vector3(index ? 0.4 : -0.4, 1.364, -0.015));
        const landing = doors[index]!.localToWorld(new T.Vector3(0, 1.463, 0.19));
        expect(solids.some(box => box.containsPoint(socket))).toBe(true);
        expect(solids.some(box => box.containsPoint(landing))).toBe(true);
        expect(solids.some(box => box.containsPoint(doors[1 - index]!.localToWorld(new T.Vector3(0, 1.463, 0.19))))).toBe(false);
        expect(new T.Box3().setFromObject(pipe).max.y).toBeLessThan(1.73);
        const click = ray(doors[index]!.position.x, 1.9, 3, new T.Vector3(0, 0, -1));
        expect(pickWorkshop(room, click)).toEqual(branches[index]);
      }
      dispose(room);
    }
    const early = makeRoom(steps, branches, undefined, 1);
    expect(early.getObjectByName('function-exit-pipe')).toBeUndefined();
    expect(early.getObjectsByProperty('name', 'function-exit').length).toBe(2);
    dispose(early);
  });

  it('retains the source of dispatch, suspension and failure without lighting a recording token', () => {
    for (const [kind, exits] of [
      ['return', [{ kind: 'return', to: 'available' }]],
      ['await', [{ kind: 'resolve', to: 'occupied' }, { kind: 'reject', to: 'available' }]],
      ['throw', [{ kind: 'throw', to: 'occupied' }]],
      ['unknown', [{ kind: 'unknown', to: 'occupied' }]],
    ] as const) {
      const room = makeRoom([operation(kind, 17)], [...exits]);
      const routes = room.getObjectsByProperty('name', 'function-exit-pipe');
      expect(routes.map(route => route.userData)).toEqual(exits.map(exit => ({ from: 'step-17', ...exit })));
      for (const route of routes) {
        const fittings = solidBounds(route as T.Group);
        const mechanism = solidBounds(room.getObjectByName('function-operation') as T.Group)
          .filter(piece => piece.min.y > 0.884);
        expect(fittings.some(pipe => mechanism.some(piece => piece.intersectsBox(pipe)))).toBe(true);
      }
      expect(cyanTokenCount(room)).toBe(0);
      dispose(room);
    }
  });

  it('uses distinct call fittings for resolved, possible, external and missing targets', () => {
    const labels = watchPlaques();
    const call = { ...operation('call', 42), text: 'run(task)' };
    const designs = new Set<string>();
    for (const [coupling, facts] of [
      ['resolved', { binding: 'resolved', target: 'run' }],
      ['candidate', { binding: 'candidate', target: 'run' }],
      ['external', { binding: 'unresolved', externalModule: '@pkg/controller' }],
      ['unresolved', { binding: 'unresolved' }],
    ] as const) {
      const room = makeRoom([{ ...call, ...facts }]);
      expect(room.getObjectByName('call-valve')?.userData.coupling).toBe(coupling);
      expect(labels().slice(-3)).toEqual(['1', coupling.toUpperCase() + ' CALL · L44', 'run']);
      expect(pickWorkshop(room, ray(0.3, 1.329, 3, new T.Vector3(0, 0, -1)))).toEqual({ operationId: call.id });
      expect(room.getObjectByName('function-exit-pipe')).toBeUndefined();
      designs.add(meshSignature(room.getObjectByName('function-operation')!));
      dispose(room);
    }
    expect(designs.size).toBe(4);
    const incomplete = makeRoom([{ ...call, binding: 'resolved' }]);
    expect(incomplete.getObjectByName('call-valve')?.userData.coupling).toBe('unresolved');
    dispose(incomplete);
  });

  it('keeps arguments, defaults, literal contents and opaque expressions off the machinery', () => {
    const labels = watchPlaques();
    const label = (kind: Operation['kind'], text: string) => {
      const root = new T.Group();
      operationBench(root, { kind, id: 'bench', text });
      dispose(root);
      return labels().at(-1);
    };
    expect(label('input', 'customer: Account = "private"')).toBe('customer');
    expect(label('input', '...items: Item[]')).toBe('items');
    expect(label('call', 'api.find("private")')).toBe('api.find');
    expect(label('write', 'state.name = "private"')).toBe('state.name');
    expect(label('await', 'await load(id)')).toBe('load');
    expect(label('branch', '!seat.taken')).toBe('!seat.taken');
    expect(label('return', 'return 結果;')).toBe('結果');
    expect(label('throw', 'throw new Error("private");')).toBe('Error');
    expect(label('read', 'session.currentUserName')).toBe('session.c…Name');
    expect(label('operation', '"private"')).toBe(operationNames.operation);
    expect(label('read', 'config["private"]')).toBe(operationNames.read);
    expect(label('unknown', 'private')).toBe(operationNames.unknown);
    expect(label('return', 'return `private: ${token}`;')).toBe(operationNames.return);
    expect(label('input', 'x'.repeat(5000))).toBe(operationNames.input);
  });

  it('joins only adjacent visible benches, independent of observations or exits', () => {
    const steps = [operation('input', 8), operation('read', 3), operation('read', 2), operation('branch', 1)];
    const middle = makeRoom(steps, branches, new Set(['step-8', 'step-2']), 1);
    const links = middle.getObjectsByProperty('name', 'function-sequence');
    expect(links.map(link => link.userData)).toEqual([
      { from: 'step-8', to: 'step-3' }, { from: 'step-3', to: 'step-2' },
    ]);
    const benches = middle.getObjectsByProperty('name', 'function-operation');
    for (const [i, link] of links.entries()) {
      const bounds = new T.Box3().setFromObject(link);
      expect(bounds.intersectsBox(new T.Box3().setFromObject(benches[i]!))).toBe(true);
      expect(bounds.intersectsBox(new T.Box3().setFromObject(benches[i + 1]!))).toBe(true);
      expect(bounds.max.z).toBeLessThan(0);
    }
    const first = makeRoom(steps, branches);
    expect(first.getObjectsByProperty('name', 'function-sequence').map(link => link.userData))
      .toEqual([{ from: 'step-8', to: 'step-3' }]);
    const last = makeRoom(steps, branches, undefined, 3);
    expect(last.getObjectsByProperty('name', 'function-sequence').map(link => link.userData))
      .toEqual([{ from: 'step-2', to: 'step-1' }]);
    const single = makeRoom([steps[3]!], branches);
    expect(single.getObjectByName('function-sequence')).toBeUndefined();
    for (const room of [middle, first, last, single]) dispose(room);
  });

  it('builds a distinct 3D mechanism for every supported operation kind', () => {
    const signatures = kinds.map((kind, index) => {
      const room = makeRoom([operation(kind, index)]);
      const station = room.getObjectByName('function-operation')!;
      expect(station.userData).toEqual({ operationId: 'step-' + index, operationIndex: 0, kind });
      const bounds = new T.Box3().setFromObject(station);
      expect(bounds.max.y).toBeGreaterThan(1.35);
      expect(bounds.min.z).toBeLessThan(-1.5);
      expect(meshes(station).some(mesh => mesh instanceof T.InstancedMesh && mesh.count > 8)).toBe(true);
      const signature = meshSignature(station);
      dispose(room);
      return signature;
    });
    expect(new Set(signatures).size).toBe(kinds.length);
  });

  it('keeps the player’s approach clear, supported by the floor, and facing the selected mechanism', async () => {
    const room = makeRoom([operation('branch', 0), operation('write', 1), operation('call', 2)], branches, undefined, 1);
    const aisle = new T.Box3(new T.Vector3(-0.65, 0.005, 0), new T.Vector3(0.65, 1.04, 3));
    expect(solidBounds(room).filter(bounds => bounds.intersectsBox(aisle))).toEqual([]);
    const shell = await loadBuilding('workshop');
    room.add(shell);
    room.updateMatrixWorld(true);
    const surfaces = meshes(room);
    for (const z of [0, 0.5, 1.25, 2.5, 3]) {
      const floor = ray(0, 0.08, z, new T.Vector3(0, -1, 0)).intersectObjects(surfaces)[0];
      expect(floor).toBeDefined();
      expect(Math.abs(floor!.point.y)).toBeLessThan(.035);
    }
    const focus = new T.Vector3(0, 1.32, -1.12);
    for (const aspect of [4 / 3, 0.58]) {
      const camera = new T.PerspectiveCamera(50, aspect, 0.055, 145);
      for (const z of [4.3, 1.3]) {
        camera.position.set(0, 1.7, z);
        camera.lookAt(0, 1, 0);
        camera.updateMatrixWorld();
        expect(Math.abs(focus.clone().project(camera).y)).toBeLessThan(1);
        const hits = ray(0, 1.7, z, focus.clone().sub(camera.position).normalize()).intersectObjects(surfaces);
        expect(hits[0]?.object.parent?.userData.operationId).toBe('step-1');
      }
    }
    dispose(room);
  });

  it('derives exit geometry from the current block even when it contains no operations', () => {
    const exits: Block['exits'] = [...branches, { to: 'after-cleanup', kind: 'next' }];
    const room = makeRoom([], exits);
    expect(room.children.filter(part => part.name === 'function-exit').map(part => part.userData)).toEqual(exits);
    expect(room.getObjectByName('function-operation')).toBeUndefined();
    const other = makeRoom([operation('branch', 0)]);
    expect(other.getObjectByName('function-exit')).toBeUndefined();
    expect(other.getObjectByName('recessed-window')).toBeDefined();
    dispose(room);
    dispose(other);
  });

  it('adds a cyan token only for visible operations explicitly present in the recording', () => {
    const operations = [operation('call', 6), operation('await', 7), operation('branch', 8), operation('return', 9)];
    const plan = makeRoom(operations, branches, undefined, 1);
    const recording = makeRoom(operations, branches, new Set(['step-7', 'step-9', 'step-9100', 'available']), 1);
    const tokens = recording.getObjectsByProperty('name', 'function-observation');
    expect(tokens.map(token => token.userData.operationId)).toEqual(['step-7']);
    expect(cyanTokenCount(recording)).toBe(1);
    expect(cyanTokenCount(plan)).toBe(0);
    expect(plan.children.filter(part => part.name === 'function-exit').map(part => part.userData))
      .toEqual(recording.children.filter(part => part.name === 'function-exit').map(part => part.userData));
    dispose(plan);
    dispose(recording);
  });

  it('keeps the scene size fixed for long blocks and exposes the selected operation in the centered bay', () => {
    const operations = Array.from({ length: 8_000 }, (_, index) => operation('branch', index));
    const exits = Array.from({ length: 200 }, (_, index) => ({ to: 'branch ' + index, kind: 'true' } as const));
    const long = makeRoom(operations, exits, undefined, 473);
    const short = makeRoom(operations.slice(0, 3), exits.slice(0, 5), undefined, 1);
    expect(long.getObjectsByProperty('name', 'function-operation').map(part => part.userData.operationIndex))
      .toEqual([472, 473, 474]);
    expect(long.children.find(part => part.userData.operationIndex === 473)?.position.x).toBe(0);
    expect(long.getObjectByName('function-exit-overflow')?.userData.count).toBe(197);
    expect(meshes(long).length).toBe(meshes(short).length);
    const last = makeRoom(operations, [], new Set(['step-7999']), 9000);
    expect(last.children.find(part => part.name === 'function-operation' && part.position.x === 0)?.userData.operationIndex)
      .toBe(7999);
    expect(cyanTokenCount(last)).toBe(1);
    for (const room of [long, short, last]) dispose(room);
  });

  it('releases batch buffers and room materials while shared surfaces remain available', () => {
    const room = makeRoom([operation('await', 0)]);
    const parts = meshes(room);
    const batch = parts.find((part): part is T.InstancedMesh => part instanceof T.InstancedMesh)!;
    const glass = parts.find(part => !Array.isArray(part.material) && part.material.transparent)!.material as T.Material;
    const shared = parts.find(part => !Array.isArray(part.material) && sharedSurface(part.material))!.material as T.Material;
    const batchDisposal = vi.fn(), glassDisposal = vi.fn(), sharedDisposal = vi.fn();
    batch.addEventListener('dispose', batchDisposal);
    glass.addEventListener('dispose', glassDisposal);
    shared.addEventListener('dispose', sharedDisposal);
    const scene = new T.Scene();
    scene.add(room);
    dispose(room);
    shared.removeEventListener('dispose', sharedDisposal);
    expect(scene.children).toEqual([]);
    expect(batchDisposal).toHaveBeenCalledOnce();
    expect(glassDisposal).toHaveBeenCalledOnce();
    expect(sharedDisposal).not.toHaveBeenCalled();
  });
});
