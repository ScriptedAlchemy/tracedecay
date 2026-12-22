import { region } from './region.ts';
import { boatWear, branchWear } from './wear.ts';
import { expect, it } from 'vitest';
import type { Actor, LinkedWork, PullRequest } from '../model.ts';
import { harborFleet } from './harbor.ts';
import { boatScales, boatState, destinations, failedCI, workStatus } from './work.ts';
import { assignDistricts, streets } from './residents.ts';

const pr: PullRequest = {
  id: 'repo-1:7',
  scope: 'example/one',
  key: '#7',
  title: 'Change',
  kind: 'pr',
  snapshot: { state: 'open', draft: true, checks: null, review: null, syncedAt: '2026-12-01T00:00:00Z' },
};
function row(id: string, work: LinkedWork[]) {
  const actor: Actor = {
    id,
    name: id,
    parentId: null,
    link: 'root',
    status: null,
    provider: 'codex',
    startedAt: null,
    endedAt: null,
    checkout: { id, name: 'same', branch: 'main' },
    work,
  };
  return { actor, active: [], requests: 0 };
}
function sized(id: string, linesChanged?: number, state: 'open' | 'closed' | 'merged' = 'open'): PullRequest {
  return { ...pr, id, key: '#' + id, snapshot: {
    ...pr.snapshot!, state, ...(linesChanged === undefined ? {} : { linesChanged }),
  } };
}

it('scales by open lines changed before limiting the fleet and treats missing or non-open sizes as neutral', () => {
  const links = [sized('small', 0), sized('medium', 50), sized('large', 100), sized('missing'),
    sized('closed', 999, 'closed'), sized('merged', 1000, 'merged'), sized('bad', -100)];
  const scale = boatScales(links.map(item => ({ item, residents: [] })));
  expect(scale('small')).toBeCloseTo(0.7);
  expect(scale('medium')).toBeCloseTo(0.92);
  expect(scale('large')).toBeCloseTo(1.14);
  for (const id of ['missing', 'closed', 'merged', 'bad']) expect(scale(id)).toBe(1);
  const same = ['a', 'b'].map(id => ({ item: sized(id, 25), residents: [] }));
  expect(boatScales(same)('a')).toBe(1);
  expect(boatScales(same.slice(1))('b')).toBe(1);
});

it('moors the visited PR first, deduplicates by ID and compares all known open PRs across checkouts', () => {
  function owner(id: string, work: PullRequest[]) {
    const person = row(id, work);
    return { ...person, place: 0, actor: { ...person.actor, threadId: id } };
  }
  const a = owner('a', [sized('1', 0), sized('1', 0), sized('2', 20), sized('3', 30), sized('4', 50)]);
  const b = owner('b', [sized('5', 100)]);
  const scope = { id: 'a', branch: 'main' };
  const fleet = harborFleet([a, b], scope, '4').boats;
  // PR 4 shares a pier with PR 1 and takes it only while visited.
  expect(fleet.map(b => b.id).sort()).toEqual(['2', '3', '4']);
  const visited = fleet.find(b => b.id === '4')!;
  expect(visited.scale).toBeCloseTo(0.92);
  expect(visited.label).toBe('PR #4');
  expect(harborFleet([b, a], scope, '4').boats).toEqual(fleet);
  expect(harborFleet([a], { ...scope, branch: 'other' }).boats).toEqual([]);
  expect(harborFleet([{ ...row('a', [pr]), place: 0 }], scope).boats).toEqual([]);
});

it('shows one boat for linked residents across checkouts and keeps equally numbered destinations distinct', () => {
  const merged: PullRequest = {
    ...pr,
    snapshot: { ...pr.snapshot!, state: 'merged', syncedAt: '2026-12-02T00:00:00Z' },
  };
  const a = row('a', [pr, pr, { ...pr, id: 'repo-2:7', scope: 'example/two' }]);
  const b = row('b', [merged, { id: 'issue:7', kind: 'issue', scope: pr.scope, key: '#7', title: 'Issue' }]);
  const areas = assignDistricts([a.actor, b.actor], new Map());
  const lanes = streets(
    [a, b],
    new Map([
      ['a', 0],
      ['b', 1],
    ]),
    areas,
  );
  expect(lanes).toHaveLength(2);
  for (const order of [lanes, lanes.slice().reverse()]) {
    const town = destinations(order);
    expect(town.size).toBe(3);
    expect(
      town
        .get(pr.id)!
        .residents.map((actor) => actor.id)
        .sort(),
    ).toEqual(['a', 'b']);
    expect(town.get(pr.id)!.item).toEqual(merged);
    expect(workStatus(town.get('issue:7')!.item)).toMatch(/status unavailable/);
  }
  expect(boatState(merged)).toBe('merged');
  expect(boatState({ ...pr, snapshot: null })).toBe('unknown');
  expect(boatState({ ...pr, snapshot: { ...pr.snapshot!, checks: 'failing' } })).toBe('repair');
});
it('keeps one home garden when an open issue is linked and leaves other open issues independent', () => {
  const issue = { kind: 'issue' as const, id: 'issue:1', scope: 'mill', key: '#1', title: 'Old title' };
  const current = { ...issue, title: 'New title', stateName: 'In progress' };
  const other = { ...current, id: 'garden:1', scope: 'garden' };
  const rows = streets(
    [row('a', [issue]), row('b', [issue])],
    new Map([
      ['a', 0],
      ['b', 1],
    ]),
  );
  const all = destinations(rows, [current, other, current]);
  expect(all.size).toBe(2);
  expect(all.get(issue.id)?.residents.map((a) => a.id)).toEqual(['a', 'b']);
  expect(all.get(other.id)?.residents).toEqual([]);
  expect(workStatus(all.get(issue.id)!.item)).toBe('Open · In progress');
  expect(workStatus(destinations(rows).get(issue.id)!.item)).toContain('status unavailable');
});

it('keeps review requests separate from CI failures and clears old flags on merge', () => {
  const pending = {
    ...pr,
    snapshot: { ...pr.snapshot!, checks: 'pending' as const, review: 'changes-requested' as const },
  };
  const failed = { ...pr, snapshot: { ...pr.snapshot!, checks: 'failing' as const } };
  expect(boatState(pending)).toBe('repair');
  expect(failedCI(pending)).toBe(false);
  expect(failedCI(failed)).toBe(true);
  expect(failedCI({ ...failed, snapshot: { ...failed.snapshot, state: 'merged' } })).toBe(false);
});

it('ages open work at its saved sync, keeping failed checks and missing observations independent', () => {
  const snapshot = { ...pr.snapshot!, checks: 'failing' as const };
  expect(boatWear({ ...pr, snapshot })).toEqual({ days: null, level: 0 });
  const seen = { ...snapshot, updatedAt: '2026-10-01T00:00:00Z' };
  expect(boatWear({ ...pr, snapshot: seen })).toEqual({ days: 61, level: 2 });
  expect(boatWear({ ...pr, snapshot: { ...seen, state: 'merged' } }).level).toBe(0);
  expect(boatWear({ ...pr, snapshot: { ...seen, state: 'closed' } }).level).toBe(0);
  expect(boatWear({ ...pr, snapshot: { ...seen, updatedAt: seen.syncedAt } }).level).toBe(0);
  expect(boatWear({ ...pr, snapshot: { ...seen, updatedAt: 'invalid' } }).days).toBeNull();
});
it('shows separate drift, age and missing-worktree evidence and recovers on refresh', () => {
  const tip = {
    name: 'topic',
    at: null,
    primary: false,
    prunable: false,
    current: true,
    checkoutId: 'tree',
    worktree: 'workspace',
    ahead: null,
    behind: null,
  };
  const observed = Date.parse('2026-12-11');
  expect(branchWear(tip, observed)).toBe(0);
  expect(branchWear({ ...tip, behind: 100 }, observed)).toBe(3);
  expect(branchWear({ ...tip, at: observed - 14 * 86400000 }, observed)).toBe(1);
  expect(branchWear({ ...tip, at: observed - 45 * 86400000 }, observed)).toBe(2);
  expect(branchWear({ ...tip, at: 0, primary: true }, observed)).toBe(0);
  expect(branchWear({ ...tip, prunable: true }, observed)).toBe(3);
  expect(branchWear({ ...tip, at: observed, behind: 0 }, observed)).toBe(0);
  expect(region(7)).toEqual(region(7));
  expect(new Set(Array.from({ length: 100 }, (_, i) => region(i).title)).size).toBeGreaterThan(10);
});
