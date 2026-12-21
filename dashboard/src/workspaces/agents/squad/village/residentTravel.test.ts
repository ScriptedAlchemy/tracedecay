import { Scene } from 'three';
import { expect, it } from 'vitest';
import type { RepositorySurvey } from '../model.ts';
import { districtPlaces, districtRoute } from './coastalDistrict.ts';
import { dispose, group } from './models.ts';
import { residentPosts, residentTravel } from './residentTravel.ts';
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
  expect(posts(person({ retained: true }), person({ historyIncomplete: true }), { ...reader, recorded: [] },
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
  expect(cast.enter(a!.path)).toBeUndefined();
  expect(cast.enter(b!.path)).toBe(rig);
  expect(cast.enter()).toBeUndefined();
  cast.update([]);
  expect(cast.positions.size).toBe(0);
  expect(rig.parent).toBeNull();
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

it('avoids stacking aliases and gives requests priority among several visitors to the same landing', () => {
  const pending = { ...person({ id: 'second', threadId: 'second' }), requests: 1 };
  const guest = person({ id: 'third', threadId: 'third', tools: [read] });
  const alias = person({ id: 'fourth', threadId: 'third' });
  const roster = walkPeople(undefined, [worker], [], undefined, posts(worker, pending, guest, alias));
  expect(roster.map(row => row.actorId)).toEqual(['second', 'third']);
  expect(roster[0]!.status).toBe('request');
  expect(new Set(roster.map(row => row.visit!.key))).toHaveLength(2);
});
