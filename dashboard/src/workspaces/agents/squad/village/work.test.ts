import { region } from './region.ts';
import { boatWear, branchWear } from './wear.ts';
import { expect, it } from 'vitest';
import type { Actor, LinkedWork, PullRequest } from '../model.ts';
import { boatState, destinations, failedCI, workStatus } from './work.ts';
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
