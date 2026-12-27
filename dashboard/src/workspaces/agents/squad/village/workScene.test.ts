import { type Box3, Frustum, Group, InstancedMesh, Matrix4, Mesh, PerspectiveCamera, Scene, Sphere, type Vector3 } from 'three';
import { expect, it } from 'vitest';
import type { Operation } from '../model.ts';
import { districtPlaces, districtRoute } from './coastalDistrict.ts';
import { stations } from './activity.ts';
import { beat, coastalResidents } from './coastalResidents.ts';
import { creature } from './creatures.ts';
import { dispose, group, v } from './models.ts';
import { residentPosts } from './residentTravel.ts';
import type { Resident } from './residents.ts';
import { springTraveller } from './springCast.ts';
import { walkCharacters } from './walkCharacters.ts';
import { walkPeople } from './walkPeople.ts';
import { workHold, workScene } from './workScene.ts';
import { workLabels, type WorkKind } from './workState.ts';

const kinds = Object.keys(workLabels) as WorkKind[];
function meshes(root: Group) {
  let count = 0;
  root.traverse(part => { if (part instanceof Mesh) count++; });
  return count;
}

it('gives every activity a pose or a prop of its own', () => {
  const looks = new Map<string, WorkKind>();
  for (const kind of kinds) {
    const { root, pose } = creature(0, 0), work = workScene(root);
    work.follow(kind, 0, { still: true });
    pose(0, true, false, kind === 'failed' ? 'failed' : kind === 'asking', false, kind === 'working');
    work.pose(0);
    const part = (name: string) => root.children.find(child => child.name === name)!;
    const look = JSON.stringify([root.children.filter(child => child.visible).map(child => child.name),
      part('head').rotation.toArray(), part('paws').rotation.toArray()]);
    expect(looks.get(look), kind).toBeUndefined();
    looks.set(look, kind);
    dispose(root);
  }
  expect(looks.size).toBe(kinds.length);
});

it('holds each shown activity through a burst, then shows the newest, and leaves nothing behind', () => {
  const { root } = creature(1, 3), bare = meshes(root), work = workScene(root);
  expect(work.follow('testing', 1000)).toBe(false);
  const shown = new Set<string | undefined>();
  const burst: WorkKind[] = ['command', 'reading', 'editing', 'searching'];
  for (let i = 0; i < 40; i++) {
    expect(work.follow(burst[i % 4], 1000 + i * 20)).toBe(true);
    shown.add(work.kind);
  }
  expect([...shown]).toEqual(['testing']);
  expect(work.follow('editing', 1000 + workHold)).toBe(false);
  expect(work.kind).toBe('editing');
  // Reduced motion and a paused view draw no later frame, so they take the present state at once.
  expect(work.follow('failed', 1000 + workHold + 1, { still: true })).toBe(false);
  expect(work.kind).toBe('failed');
  work.follow(undefined, 1e6);
  expect(meshes(root)).toBe(bare);
  dispose(root);
});

const paths = ['src/start.ts', 'src/end.ts'];
const survey = { checkoutId: 'work', head: 'tip', branch: 'main', total: 2, observedAt: 1, count: 2, shallow: false, baseline: null,
  partial: false, changes: [], tips: [], largest: [],
  entries: paths.map((path, ordinal) => ({ path, folder: false, ordinal, extension: '.ts', changed: 1, files: 1 })) };
const sites = districtPlaces([], survey, 0);
const roads = new Map(sites.map(site => [site.key, districtRoute(site)]));
function worker(id: string, active: Operation[] = [], path = paths[0]!, at = '2026-12-14T00:00:01Z'): Resident {
  return { place: 0, requests: 0, active, actor: { id, name: id, threadId: 't-' + id, provider: 'test', status: 'running', parentId: null,
    link: 'root', startedAt: null, endedAt: null, checkout: { name: 'test', id: 'work', branch: 'main' },
    files: [{ id: 'edit-' + id, path, checkoutId: 'work', kind: 'file_change', status: 'completed', revision: 'tip', at }] } };
}
const tests: Operation = { id: 'run', actorId: 'a', kind: 'test', label: 'Running tests', status: 'running' };
function view(from: Vector3, to: { x: number; y: number; z: number }, fov = 50) {
  const camera = new PerspectiveCamera(fov, 1.6, .1, 500);
  camera.position.copy(from);
  camera.lookAt(to.x, to.y, to.z);
  camera.updateMatrixWorld();
  return new Frustum().setFromProjectionMatrix(camera.projectionMatrix.clone().multiply(camera.matrixWorldInverse));
}
const people = (...rows: Resident[]) => walkPeople(undefined, [], [], undefined, residentPosts(rows, sites, survey, 'project'));

it('runs tests where the thread was last seen, says that no file is recorded, and puts the bench away to walk', () => {
  const scene = new Scene(), cast = walkCharacters(scene, springTraveller(group(scene)), .32);
  const row = worker('a', [tests]), eye = v(sites[0]!.x, 2, sites[0]!.z + 6);
  expect(people(row)[0]).toMatchObject({ work: 'testing', doing: ['Running tests'], placed: false, visit: { path: paths[0], reason: 'Last edit' } });
  cast.update(people(row));
  const facing = view(eye, sites[0]!), away = view(eye, { x: 2 * eye.x - sites[0]!.x, y: 2, z: eye.z + 10 });
  // Work at one spot keeps the slow pace of the water. It never asks for the next frame at once.
  expect(cast.advance(roads, 0, false, undefined, eye)).toBe(false);
  expect(cast.busy(facing)).toBe(true);
  // Nobody sees the same work behind the camera.
  expect(cast.busy(away)).toBe(false);
  expect(scene.getObjectByName('work-testing')).toBeDefined();
  // The same work far from the camera, or with reduced motion, needs no more frames.
  for (const [still, from] of [[false, v(500, 0, 500)], [true, eye]] as const) {
    expect(cast.advance(roads, 10, still, undefined, from)).toBe(false);
    expect(cast.busy(facing)).toBe(false);
  }
  expect(scene.getObjectByName('work-testing')).toBeDefined();
  cast.update(people(worker('a', [], paths[1], '2026-12-14T00:00:09Z')));
  expect(cast.advance(roads, 2000, false, undefined, eye)).toBe(true);
  expect(scene.getObjectByName('work-testing')).toBeUndefined();
  // Work that continues at the next file stays packed for the walk and comes out on arrival.
  cast.advance(roads, 15000, false, undefined, eye);
  cast.update(people(worker('a', [tests], paths[0], '2026-12-14T00:00:19Z')));
  expect(cast.advance(roads, 20000, false, undefined, eye)).toBe(true);
  cast.advance(roads, 21000, false, undefined, eye);
  expect(scene.getObjectByName('work-testing')).toBeUndefined();
  cast.advance(roads, 60000, false, undefined, eye);
  cast.advance(roads, 60010, false, undefined, eye);
  expect(scene.getObjectByName('work-testing')).toBeDefined();
  // Only the thread with the proof may stand inside.
  const { key } = people(worker('a'))[0]!.visit!;
  cast.update(people(worker('a', [tests], paths[0], '2026-12-14T00:00:19Z')).map(person => ({ ...person, role: 'gate' as const })));
  cast.advance(roads, 60020, false, undefined, eye);
  expect(cast.enter(key, ['a'])[0]).toBe(cast.gate);
  expect(cast.enter(key, ['b'])).toEqual([]);
  cast.update([]);
  dispose(scene);
});

it('stands several threads apart at one file, counts the rest, and keeps each in its place', () => {
  const rows = ['d', 'b', 'a', 'c', 'e'].map(id => worker(id));
  const cast = people(...rows);
  expect(cast.map(({ visit }) => visit?.rank ?? 0).sort()).toEqual([0, 1, 2]);
  expect(cast.map(({ others }) => others)).toEqual([2, undefined, undefined]);
  const scene = new Scene(), figures = walkCharacters(scene, springTraveller(group(scene)), .32);
  figures.update(cast);
  figures.advance(roads, 0, false);
  const at = figures.positions, bodies = [...at.values()];
  for (const [i, a] of bodies.entries()) for (const b of bodies.slice(i + 1)) expect(a.distanceTo(b)).toBeGreaterThan(.8);
  const before = new Map([...at].map(([id, point]) => [id, point.clone()]));
  // One of them now needs attention. Nobody trades places.
  const drawn = rows.filter(row => at.has(row.actor.id));
  figures.update(people({ ...drawn[2]!, requests: 1 }, drawn[0]!, drawn[1]!));
  figures.advance(roads, 5000, false);
  for (const [id, point] of figures.positions) expect(point.distanceTo(before.get(id)!)).toBeLessThan(1e-6);
  dispose(scene);
});

it('shows work without a file at home, without a second bench, and stays out of a replay', () => {
  const parent = new Group(), residents = coastalResidents(parent);
  const gates = new Map([['a', { at: v(), facing: 0 }]]);
  const draw = (row: Resident) => {
    residents.update([row], new Map(), null, false, false);
    residents.draw([row], gates, new Map(), null, new Set(), 10, false);
    return residents.draw([row], gates, new Map(), null, new Set(), 10, false);
  };
  const home = (active: Operation[], actor: Partial<Resident['actor']> = {}) => {
    const row = worker('a', active);
    return { ...row, actor: { ...row.actor, files: [], ...actor } };
  };
  draw(home([{ ...tests, kind: 'thinking', label: 'Thinking' }]));
  expect(parent.getObjectByName('work-thinking')).toBeDefined();
  draw(home([tests]));
  expect(parent.getObjectByName('work-thinking')).toBeUndefined();
  expect(parent.getObjectByName('work-testing')).toBeUndefined();
  draw(home([], { status: null, lastRun: { status: 'interrupted', at: '2026-12-14T00:00:01Z' } }));
  expect(parent.getObjectByName('work-interrupted')).toBeDefined();
  // Only waiting that moves asks for more frames. A settled thread sleeps, whatever its last status.
  expect(draw(home([], { status: 'waiting' }))).toBe(true);
  expect(draw(home([], { status: 'completed' }))).toBe(false);
  expect(parent.getObjectByName('work-finished')).toBeDefined();
  draw(home([], { status: 'completed', settled: true }));
  expect(parent.getObjectByName('work-finished')).toBeUndefined();
  draw(home([], { status: 'interrupted' }));
  draw({ ...home([]), recorded: ['test'] });
  expect(parent.getObjectByName('work-interrupted')).toBeUndefined();
  dispose(parent);
});

it('asks for frames at home only while they can show somebody move', () => {
  const parent = new Group(), residents = coastalResidents(parent);
  const gates = new Map(['a', 'b'].map((id, i) => [id, { at: v(i * 30, 0, 0), facing: 0 }] as const));
  const none = new Map<string, Vector3>();
  const at = worker('a', [tests]), other = worker('b');
  const quiet = { ...other, actor: { ...other.actor, status: null, quiet: true } };
  const asleep = { ...other, actor: { ...other.actor, status: null, settled: true } };
  const show = (rows: Resident[], lens: Frustum, dt = 5) => {
    residents.update(rows, none, null, false, false);
    return residents.draw(rows, gates, none, null, new Set(), dt, false, lens);
  };
  const here = view(v(0, 3, -9), v()), there = view(v(30, 3, -9), v(30, 0, 0)), away = view(v(0, 3, -9), v(0, 3, -99));
  show([at, quiet], here);
  expect(show([at, quiet], here)).toBe(true);
  expect(show([at, quiet], away)).toBe(false);
  // The quiet neighbor sways while the other one works, in view or not.
  expect(show([at, quiet], there)).toBe(true);
  show([at, asleep], there);
  expect(show([at, asleep], there)).toBe(false);
  // The canal shows a body that stands above the frame.
  const water = view(v(-1.08, .5, -10), v(-1.08, -2.9, -.6), 10);
  expect(water.intersectsSphere(new Sphere(v(-1.08, .48, -.57), beat.radius * .32))).toBe(false);
  expect(show([at, asleep], water)).toBe(true);
  // A walk to the next bench finishes out of view, and the pose goes on from there.
  const typing = worker('a', [{ ...tests, kind: 'command' }]);
  expect(show([typing, asleep], away, .1)).toBe(true);
  expect(show([typing, asleep], away)).toBe(false);
  const before = residents.standing('a')!;
  expect(show([typing, asleep], here, .1)).toBe(true);
  expect(residents.standing('a')!.distanceTo(before)).toBeLessThan(.05);
  dispose(parent);
});

it('keeps every prop, gesture and round trip at home inside the space that counts as in view', () => {
  const gates = new Map([['a', { at: v(), facing: 0 }]]), corner = v(), at = new Matrix4();
  for (const kind of [...Object.keys(stations), 'subagent', 'thinking', 'reading', 'waiting', 'failed', 'interrupted', 'completed']) {
    const parent = new Group(), residents = coastalResidents(parent), row = worker('a', [{ ...tests, kind }]);
    if (['waiting', 'failed', 'interrupted', 'completed'].includes(kind)) Object.assign(row, { active: [], actor: { ...row.actor, status: kind } });
    residents.update([row], new Map(), null, false, false);
    let reach = 0;
    // A round trip takes 13 seconds.
    for (let i = 0; i < 30; i++) {
      residents.draw([row], gates, new Map(), null, new Set(), .5, false);
      const body = parent.getObjectByName('body')!.parent!, yard = body.parent!;
      yard.updateMatrixWorld(true);
      const local = yard.matrixWorld.clone().invert();
      body.traverseVisible(part => {
        if (!(part instanceof Mesh)) return;
        part.geometry.computeBoundingBox();
        const { min, max } = part.geometry.boundingBox as Box3;
        for (let n = 0; n < (part instanceof InstancedMesh ? part.count : 1); n++) {
          if (part instanceof InstancedMesh) part.getMatrixAt(n, at);
          else at.identity();
          at.premultiply(part.matrixWorld).premultiply(local);
          for (let c = 0; c < 8; c++) {
            corner.set(c & 1 ? min.x : max.x, c & 2 ? min.y : max.y, c & 4 ? min.z : max.z).applyMatrix4(at);
            reach = Math.max(reach, corner.distanceTo(beat.center));
          }
        }
      });
    }
    expect(reach, kind).toBeGreaterThan(1);
    expect(reach, kind).toBeLessThan(beat.radius);
    dispose(parent);
  }
});
