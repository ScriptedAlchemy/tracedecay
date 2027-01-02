import { Box3, PerspectiveCamera, Scene, Vector3 } from 'three';
import { expect, it } from 'vitest';
import type { RepositorySurvey } from '../model.ts';
import { districtPlaces, districtRoute } from './coastalDistrict.ts';
import { coastalRoute } from './coastalRoutes.ts';
import { frameRoute } from './coastalScene.ts';
import { dispose, group } from './models.ts';
import { placedAt, residentPosts, residentTravel } from './residentTravel.ts';
import type { Resident } from './residents.ts';
import { springTraveller } from './springCast.ts';
import { walkCharacters } from './walkCharacters.ts';
import { walkPeople } from './walkPeople.ts';

const paths = ['src/start.ts', 'src/end.ts', 'src/other.ts'];
const survey: RepositorySurvey = {
  checkoutId: 'work', head: 'tip', branch: 'main', total: 3, observedAt: 1, count: 3, shallow: false, baseline: null,
  partial: false, changes: [], tips: [], largest: [],
  entries: paths.map((path, ordinal) => ({ path, folder: false, ordinal, extension: '.ts', changed: 1, files: 1 })),
};
const sites = districtPlaces([], survey, 0);
const [a, b, c] = sites.map(districtRoute);
const roads = new Map(sites.map(site => [site.key, districtRoute(site)]));
const edit = { id: 'edit', path: paths[0]!, checkoutId: 'work', kind: 'file_change', status: 'completed',
  revision: 'tip', at: '2026-12-14T00:00:01Z' } as const;
const read = { id: 'read', kind: 'command', status: 'completed', at: '2026-12-14T00:00:02Z', checkoutId: 'work',
  fileAccess: { kind: 'read', paths: [paths[1]!] } } as const;
const worker: Resident = { place: 0, requests: 0, active: [], actor: {
  id: 'one', name: 'Agent', threadId: 'thread', provider: 'test', status: 'running', parentId: null, link: 'root',
  startedAt: null, endedAt: null, checkout: { name: 'test', id: 'work', branch: 'main' }, files: [edit],
} };
function person(patch: Partial<Resident['actor']>): Resident {
  return { ...worker, actor: { ...worker.actor, ...patch } };
}
const reader = person({ tools: [read] });
const posts = (...rows: Resident[]) => residentPosts(rows, sites, survey, 'project');
const first = posts(worker)[0]!.visit;
const second = posts(reader)[0]!.visit;

it('admits only unambiguous, authorized observations in the live checkout and on the loaded street', () => {
  expect(first).toMatchObject({ reason: 'Last edit', key: a!.path });
  expect(second).toMatchObject({ reason: 'Last read', key: b!.path });
  expect(posts(person({ retained: true }), person({ historyIncomplete: true, editsIncomplete: true }), { ...reader, recorded: [] },
    person({ threadId: '' }), person({ checkout: { id: 'work', branch: 'other', name: 'test' } }),
    person({ checkout: { id: 'not-work', branch: 'main', name: 'test' } }),
    person({ files: [{ ...edit, action: 'delete' }] }), person({ files: [{ ...edit, revision: 'old' }] }),
    person({ files: [{ ...edit, status: 'failed' }] }), person({ files: [{ ...edit, path: 'missing.ts' }] }),
    person({ tools: [{ ...read, at: edit.at }] }))).toEqual([]);
  expect(residentPosts([worker], sites.concat(sites), survey, 'project')).toEqual([]);
  expect(residentPosts([worker], sites, undefined, 'project')).toEqual([]);
  expect(residentPosts([worker], sites, { ...survey, source: 'workspace' }, 'project')).toEqual([]);
  expect(residentPosts([worker], sites, { ...survey, source: 'indexed', projectId: 'project', generation: 'cut' },
    'project')).toEqual([]);
});

it('checks the revision of the chosen observation without treating checkpoints as file visits', () => {
  const checkpoint = { ...edit, id: 'checkpoint', kind: 'checkpoint', revision: 'old' } as const;
  expect(posts(person({ files: [edit, checkpoint] }))[0]?.visit.path).toBe(edit.path);
  expect(posts(person({ files: [{ ...edit, revision: 'old' }], tools: [read] }))[0]?.visit.path).toBe(paths[1]);
  expect(posts(person({ files: [{ ...edit, revision: 'old', path: paths[1]! }],
    tools: [{ ...read, at: edit.at }] }))).toEqual([]);
});

it('keeps one rig on the actual graded road through evidence and camera selection changes', () => {
  const scene = new Scene();
  const cast = walkCharacters(scene, springTraveller(group(scene)), .32, group(scene));
  const update = (row: Resident, gate: boolean) =>
    cast.update(walkPeople(undefined, [row], gate ? [row] : [], undefined, posts(row)));
  update(worker, true);
  expect(cast.advance(roads, 0, false)).toBe(false);
  const rig = cast.gate!;
  const start = rig.position.clone();
  expect(Math.abs(start.x - a!.site.x)).toBeCloseTo(.84);
  update(worker, false);
  expect(cast.advance(roads, 5, false)).toBe(false);
  expect(rig.position.equals(start)).toBe(true);
  update(reader, false);
  expect(cast.advance(roads, 10, false)).toBe(true);
  expect(rig.position.distanceTo(start)).toBeLessThan(.01);
  let last = start;
  let furthest = 0;
  const left = rig.getObjectByName('left-foot')!;
  let stride = 0;
  for (let ms = 20; ms < 11000; ms += 10) {
    if (ms === 150) update(reader, true);
    cast.advance(roads, ms, false);
    const current = rig.position.clone();
    furthest = Math.max(furthest, Math.abs(current.z - start.z));
    stride = Math.max(stride, Math.abs(left.position.z - .103));
    expect(current.distanceTo(last)).toBeLessThan(.17);
    last = current;
  }
  expect(stride).toBeGreaterThan(.17);
  expect(furthest).toBeGreaterThan(1);
  expect(cast.gate).toBe(rig);
  expect(cast.positions.size).toBe(1);
  expect(Math.abs(last.x - b!.site.x)).toBeCloseTo(.84);
  expect(last.z).toBeCloseTo(b!.site.z);
  expect(cast.enter(a!.path)).toEqual([]);
  expect(cast.enter(b!.path)[0]).toBe(rig);
  expect(cast.enter()).toEqual([]);
  cast.update([]);
  expect(cast.positions.size).toBe(0);
  expect(rig.parent).toBeNull();
  dispose(scene);
});

it('walks to the door of an open room, enters on arrival, and keeps still there when the line changes', () => {
  const scene = new Scene();
  const cast = walkCharacters(scene, springTraveller(group(scene)), .32);
  const people = (row: Resident, rank?: number) => walkPeople(undefined, [], [], undefined, posts(row))
    .map(person => rank === undefined ? person : { ...person, visit: { ...person.visit!, rank } });
  const door = b!.path, frame = (ms: number) => cast.advance(roads, ms, false, undefined, undefined, door);
  cast.update(people(worker));
  frame(0);
  expect(cast.expects(door, ['one'])).toBe(false);
  cast.update(people(reader));
  frame(10);
  expect(cast.expects(door, ['one'])).toBe(true);
  // Another room, and a thread without a proof, need no frames for this walk.
  expect(cast.expects(a!.path, ['one'])).toBe(false);
  expect(cast.expects(door, ['two'])).toBe(false);
  expect(cast.enter(door, ['one'])).toEqual([]);
  frame(12000);
  expect(cast.expects(door, ['one'])).toBe(false);
  expect(cast.enter(door, ['one'])).toHaveLength(1);
  cast.update(people(reader, 2));
  frame(12010);
  expect(cast.expects(door, ['one'])).toBe(false);
  expect(cast.enter(door, ['one'])).toHaveLength(1);
  dispose(scene);
});

it('redirects from the drawn pose and cancels on stale roads, changed authority or reduced motion', () => {
  const move = residentTravel();
  move(first, roads, 0, false);
  move(second, roads, 1, false);
  const here = move(second, roads, 420, false)!;
  const third = { ...second, path: paths[2]!, key: c!.path, at: second.at + 1 };
  const redirected = move(third, roads, 421, false)!;
  expect(redirected.walking).toBe(true);
  expect(redirected.at.distanceTo(here.at)).toBeLessThan(.01);
  expect(move(third, new Map([[c!.path, c!]]), 451, false)?.walking).toBe(false);
  expect(move(first, roads, 500, false)?.walking).toBe(false);
  expect(move(second, roads, 600, true)?.at.z).toBeCloseTo(b!.site.z);
  expect(move(second, roads, 620, false)?.walking).toBe(false);
  expect(move({ ...third, scope: 'new' }, roads, 700, false)?.walking).toBe(false);
  expect(move(third, new Map(), 800, false)).toBeUndefined();
});

it('walks to its new place in the line at one door', () => {
  const move = residentTravel();
  const behind = move({ ...first, rank: 1 }, roads, 0, false)!.at.clone(), ahead = residentTravel()(first, roads, 0, false)!.at;
  expect(ahead.distanceTo(behind)).toBeGreaterThan(.8);
  const leaving = move(first, roads, 10, false)!;
  expect(leaving.walking).toBe(true);
  expect(leaving.at.distanceTo(behind)).toBeLessThan(.05);
  expect(move(first, roads, 9000, false)).toMatchObject({ walking: false, at: ahead });
});

it('keeps the bench beside the body and nearer the camera at doors on both sides of a street', () => {
  const doors = [sites.find(({ side }) => side > 0)!, sites.find(({ side }) => side < 0)!];
  for (const site of doors) for (const aspect of [1.6, .51]) {
    const scene = new Scene(), cast = walkCharacters(scene, springTraveller(group(scene)), .32);
    cast.update([{ role: 'gate', name: 'Agent', actorId: 'one', threadId: 'thread', active: true, status: 'active', word: 'Working', requests: 0,
      work: 'testing', visit: { ...first, key: site.key, path: site.entry!.path } }]);
    cast.advance(roads, 0, false);
    const road = roads.get(site.key)!, camera = new PerspectiveCamera(50, aspect, .055, 145);
    frameRoute(camera, road, { path: road.path, distance: road.length, side: 0, facing: 1 });
    camera.updateMatrixWorld();
    scene.updateMatrixWorld(true);
    const bench = new Box3().setFromObject(cast.gate!.getObjectByName('work-testing')!).getCenter(new Vector3());
    const body = cast.gate!.position.clone().add(new Vector3(0, .4, 0));
    expect(bench.distanceTo(camera.position)).toBeLessThan(body.distanceTo(camera.position));
    expect(bench.project(camera).x - body.project(camera).x).toBeGreaterThan(.05);
    dispose(scene);
  }
});

it('avoids stacking aliases and gives requests priority among several visitors to the same landing', () => {
  const pending = { ...person({ id: 'second', threadId: 'second' }), requests: 1 };
  const guest = person({ id: 'third', threadId: 'third', tools: [read] });
  const alias = person({ id: 'fourth', threadId: 'third' });
  const roster = walkPeople(undefined, [worker], [], undefined, posts(worker, pending, guest, alias));
  expect(roster.map(row => row.actorId)).toEqual(['second', 'third', 'one']);
  expect(roster[0]!.status).toBe('request');
  expect(new Set(roster.map(row => row.visit!.key))).toHaveLength(2);
});

it('stands a thread at the one file its running call names and lists concurrent calls without placing them', () => {
  const target = { path: paths[2]!, checkoutId: 'work', at: '2026-12-14T00:00:03Z' };
  const call = { id: 'call', actorId: 'one', kind: 'file_change', label: 'Editing files', status: 'running', target };
  const test = { id: 'test', actorId: 'one', kind: 'test', label: 'Running tests', status: 'running' };
  const busy: Resident = { ...reader, active: [test, call] };
  expect(posts(busy)[0]?.visit).toMatchObject({ key: c!.path, reason: 'Editing now' });
  expect(walkPeople(undefined, [], [], undefined, posts(busy))[0]?.doing).toEqual(['Running tests', 'Editing other.ts']);
  // A test names no file, so the thread stays at its last located work.
  expect(posts({ ...reader, active: [test] })[0]?.visit).toEqual(second);
  expect(posts({ ...worker, active: [call, { ...call, id: 'both', target: { ...target, path: paths[1]! } }] })).toEqual([]);
  expect(posts({ ...worker, active: [{ ...call, target: { ...target, checkoutId: 'other' } }] })[0]?.visit).toEqual(first);
});

it('follows a search only when every match is in one file', () => {
  const search = (matches: string[], exitCode = 0) => person({ tools: [{ ...read, kind: 'file_search', exitCode,
    fileAccess: { kind: 'search', paths: matches } }] });
  expect(posts(search([paths[1]!]))[0]?.visit).toMatchObject({ key: b!.path, reason: 'Last search match' });
  expect(posts(search([paths[1]!, paths[2]!]))[0]?.visit).toEqual(first);
  expect(posts(search([paths[1]!], 1))[0]?.visit).toEqual(first);
});

it('meets a message recipient where that thread is, and never guesses for an unknown one', () => {
  const friend = person({ id: 'two', threadId: 'two', files: [] });
  const sender: Resident = { ...worker, message: { to: 'two', at: first.at + 5 } };
  const homes = new Map([['two', 'forge']]);
  const meet = (...rows: Resident[]) => residentPosts(rows, sites, survey, 'project', homes)
    .find(({ row }) => row.actor.id === 'one')?.visit;
  expect(meet(sender, friend)).toEqual({ key: 'forge', at: first.at + 5, reason: 'Last message', scope: first.scope });
  expect(meet(sender, { ...friend, actor: { ...reader.actor, id: 'two', threadId: 'two' } })?.key).toBe(b!.path);
  expect(meet(sender)).toBeUndefined();
  expect(meet({ ...sender, message: { to: 'two', at: first.at - 5 } }, friend)).toEqual(first);
  expect(placedAt(sender)).toBe(first.at + 5);
});

it('walks from the yard where it was last drawn, once per new observation, and stands still under reduced motion', () => {
  const home = coastalRoute('forge');
  type Streets = Parameters<ReturnType<typeof residentTravel>>[1];
  const streets: Streets = new Map<string, NonNullable<typeof a> | typeof home>([...roads, ['forge', home]]);
  const door = home.position({ path: 'forge', distance: home.length, side: 0, facing: 1 }).at;
  const yard = door.clone();
  yard.x += .8;
  const visit = { ...first, home: 'forge' };
  const move = residentTravel();
  const start = move(visit, streets, 0, false, yard)!;
  expect(start.walking).toBe(true);
  expect(start.at.distanceTo(yard)).toBeLessThan(.01);
  let last = start.at;
  for (let ms = 10; ms < 11000; ms += 10) {
    const { at } = move(visit, streets, ms, false)!;
    expect(at.distanceTo(last)).toBeLessThan(.6);
    last = at;
  }
  expect(last.z).toBeCloseTo(a!.site.z);
  // A repeated edit of the same file is new evidence at the same door.
  expect(move({ ...first, at: first.at + 50 }, streets, 12000, false)).toMatchObject({ walking: false, at: last });
  expect(residentTravel()(visit, streets, 0, true, yard)?.walking).toBe(false);
  expect(residentTravel()(first, streets, 0, false, yard)?.walking).toBe(false);
  expect(residentTravel()(visit, streets, 0, false)?.walking).toBe(false);
});

it('walks on to a place in the line that changes on the way, without a jump, and ends apart from the thread in front', () => {
  const scene = new Scene(), cast = walkCharacters(scene, springTraveller(group(scene)), .32);
  const zed = (tools: Resident['actor']['tools']) => person({ id: 'zed', threadId: 'thread-z', ...(tools && { tools }) });
  const show = (...rows: Resident[]) => cast.update(walkPeople(undefined, [], [], undefined, posts(...rows)));
  const body = (id: string) => scene.children.find(part => part.userData.actorId === id)!.position;
  show(zed(undefined));
  cast.advance(roads, 0, false);
  show(zed([read]));
  cast.advance(roads, 10, false);
  expect(cast.advance(roads, 400, false)).toBe(true);
  const before = body('zed').clone();
  // The second thread sorts first, so it takes the place at the door that the first one is walking to.
  show(zed([read]), reader);
  let last = before;
  for (let ms = 401; ms < 30000; ms += 10) {
    cast.advance(roads, ms, false);
    expect(body('zed').distanceTo(last)).toBeLessThan(.6);
    last = body('zed').clone();
  }
  const [front, next] = [{}, { rank: 1 }].map(place => residentTravel()({ ...second, ...place }, roads, 0, false)!.at);
  expect(body('one').distanceTo(front!)).toBeLessThan(.01);
  expect(body('zed').distanceTo(next!)).toBeLessThan(.01);
  expect(front!.distanceTo(next!)).toBeGreaterThan(.8);
  dispose(scene);
});

it('keeps its spot in the yard when its place in the line changes as it sets out', () => {
  const home = coastalRoute('forge');
  const streets: Parameters<ReturnType<typeof residentTravel>>[1] = new Map<string, NonNullable<typeof a> | typeof home>([...roads, ['forge', home]]);
  const yard = home.position({ path: 'forge', distance: home.length, side: 0, facing: 1 }).at;
  yard.x += .8;
  const visit = { ...first, home: 'forge' }, move = residentTravel();
  move(visit, streets, 0, false, yard);
  const { at } = move(visit, streets, 10, false)!;
  expect(move({ ...visit, rank: 1 }, streets, 11, false)!.at.distanceTo(at)).toBeLessThan(.05);
});
