import * as T from 'three';
import { expect, it } from 'vitest';
import type { Actor, PullRequest } from '../model.ts';
import { harbor, harborFleet, harborManifest, type Berth } from './harbor.ts';
import { dispose } from './models.ts';
import type { Resident } from './residents.ts';

const checkout = { id: 'main-checkout', name: 'main', branch: 'main' };
const berths: Berth[] = [-5, 0, 5].map(x => ({ position: new T.Vector3(x, -1, 9), yaw: -Math.PI / 2, scale: 1 }));

function pr(id: string, linesChanged = 10, state: 'open' | 'merged' = 'open'): PullRequest {
  return { id, scope: 'example/one', key: '#' + id, title: id, kind: 'pr',
    snapshot: { state, draft: false, checks: null, review: null, syncedAt: '2026-12-01T00:00:00Z', linesChanged } };
}
function resident(id: string, work: PullRequest[], thread = true, branch = checkout.branch): Resident {
  const actor: Actor = { id, name: id, parentId: null, link: 'root', status: null, provider: 'codex',
    startedAt: null, endedAt: null, checkout: { ...checkout, branch }, work, ...(thread ? { threadId: id } : {}) };
  return { actor, active: [], requests: 0, place: 0 };
}

function moored(root: T.Group) {
  const at: Record<string, number> = {};
  root.traverse(part => { if (typeof part.userData.workId === 'string') at[part.userData.workId] = part.position.x; });
  return at;
}

function dock() {
  const root = new T.Group(), moor = harbor(root, berths);
  return { root, show(people: Resident[], visiting?: string) {
    moor(harborFleet(people, checkout, visiting).boats);
    return moored(root);
  } };
}

it('keeps established vessels in their berths when the fleet reorders or changes state', () => {
  const { root, show } = dock();
  const first = show([resident('a', [pr('b'), pr('c')]), resident('z', [pr('d')])]);
  expect(Object.keys(first).sort()).toEqual(['b', 'c', 'd']);
  expect(show([resident('z', [pr('d')]), resident('a', [pr('c'), pr('b')])])).toEqual(first);
  const changed = show([resident('a', [pr('b', 10, 'merged'), pr('c')]), resident('z', [pr('d')])]);
  expect(changed).toEqual(first);
  dispose(root);
});

it('keeps established vessels in place when a lower-ranked neighbor arrives or a neighbor leaves', () => {
  const { root, show } = dock();
  const before = show([resident('a', [pr('b'), pr('c')])]);
  const inserted = show([resident('a', [pr('a'), pr('b'), pr('c')])]);
  expect(inserted.b).toBe(before.b);
  expect(inserted.c).toBe(before.c);
  expect(Object.values(inserted).sort()).toEqual([-5, 0, 5]);
  const removed = show([resident('a', [pr('b'), pr('c')])]);
  expect(removed).toEqual({ b: inserted.b, c: inserted.c });
  const gone = show([resident('a', [pr('c')])]);
  expect(gone).toEqual({ c: inserted.c });
  dispose(root);
});

it('lists all eligible choices and distinguishes same-number PRs from different repositories', () => {
  const people = [resident('a', [pr('1'), pr('2'), pr('3'), { ...pr('4'), key: '#1', scope: 'example/two' }])];
  expect(harborManifest(people, checkout).map(item => item.label)).toEqual([
    'PR #1 · example/one', 'PR #2', 'PR #3', 'PR #1 · example/two',
  ]);
  expect(harborFleet(people, checkout, '4').boats.map(item => item.id)).toEqual(['4', '1', '2']);
});

it('brings a visited overflow PR into only the berth it displaces', () => {
  const { root, show } = dock();
  const work = [pr('a'), pr('b'), pr('c'), pr('d')];
  const before = show([resident('a', work)]);
  expect(Object.keys(before).sort()).toEqual(['a', 'b', 'c']);
  const visited = show([resident('a', work)], 'd');
  expect(Object.keys(visited).sort()).toEqual(['a', 'b', 'd']);
  expect(visited.a).toBe(before.a);
  expect(visited.b).toBe(before.b);
  expect(visited.d).toBe(before.c);
  expect(show([resident('a', work)])).toEqual(before);
  dispose(root);
});

it('sizes vessels against every open PR the overview compares, including residents without a thread', () => {
  const people = [
    resident('a', [pr('small', 0), pr('mid', 50)]),
    resident('other', [pr('far', 100)], true, 'feature'),
    resident('observer', [pr('huge', 1000)], false),
  ];
  const fleet = harborFleet(people, checkout).boats;
  expect(fleet.map(v => v.id).sort()).toEqual(['mid', 'small']);
  expect(fleet.find(v => v.id === 'mid')?.scale).toBeCloseTo(0.722);
  expect(fleet.find(v => v.id === 'small')?.scale).toBeCloseTo(0.7);
});
