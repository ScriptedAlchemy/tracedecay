import * as T from 'three';
import { expect, it } from 'vitest';
import type { Actor, PullRequest } from '../model.ts';
import { capacity, harbor, harborFleet, harborManifest, pierOf, type Berth } from './harbor.ts';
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
    const { boats } = harborFleet(people, checkout, visiting);
    moor(berths.map((_, pier) => boats.find(boat => boat.berth === pier)));
    return moored(root);
  } };
}

it('gives a PR the same pier on every fresh mount, whatever joins, leaves, closes or reorders', () => {
  function mount(work: PullRequest[], visiting?: string) {
    const { root, show } = dock();
    const at = show([resident('a', work)], visiting);
    dispose(root);
    return at;
  }
  const work = ['20', '21', '22'].map(id => pr(id));
  const before = mount(work);
  expect(Object.values(before).sort()).toEqual([-5, 0, 5]);
  expect(mount([...work].reverse())).toEqual(before);
  // A newer PR waits for its pier. It never displaces an older one.
  expect(mount([pr('23'), ...work, pr('24')])).toEqual(before);
  expect(mount(work.slice(1))).toEqual({ 21: before[21], 22: before[22] });
  expect(mount([work[0]!, pr('21', 10, 'merged'), work[2]!])).toEqual(before);
  const visited = mount([...work, pr('23')], '23');
  expect(visited).toEqual({ 23: before[20], 21: before[21], 22: before[22] });
});

it('derives a pier from the repository and number, not from the display case or the saved snapshot', () => {
  const item = pr('7');
  expect(pierOf({ ...item, scope: 'Example/One', snapshot: null, title: null })).toBe(pierOf(item));
  expect(new Set(['7', '8', '9'].map(id => pierOf(pr(id))))).toHaveLength(capacity);
});

it('lists all eligible choices and distinguishes same-number PRs from different repositories', () => {
  const people = [resident('a', [pr('1'), pr('2'), pr('3'), { ...pr('4'), key: '#1', scope: 'example/two' }])];
  const { manifest, boats } = harborFleet(people, checkout, '4');
  expect(harborManifest(people, checkout)).toEqual(manifest);
  expect(manifest.map(item => item.label).sort()).toEqual([
    'PR #1 · example/one', 'PR #1 · example/two', 'PR #2', 'PR #3',
  ]);
  expect(boats.map(item => item.id)).toContain('4');
  expect(new Set(boats.map(item => item.berth))).toHaveLength(boats.length);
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
