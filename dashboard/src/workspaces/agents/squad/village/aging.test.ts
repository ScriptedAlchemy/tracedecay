import * as T from 'three';
import { describe, expect, it } from 'vitest';
import type { Actor, BranchTip, PullRequest } from '../model.ts';
import { stream } from './geography.ts';
import { journeys } from './journeys.ts';
import type { Resident } from './residents.ts';
import { boatState, destinations, failedCI, type Destination } from './work.ts';
import { boatWear, branchWear, tipLabel } from './wear.ts';

const observed = Date.parse('2026-12-12T00:00:00Z');
const syncedAt = '2026-12-12T00:00:00Z';

function pr(overrides: Partial<PullRequest['snapshot']> = {}): PullRequest {
  return {
    id: 'repo-1:7',
    scope: 'example/one',
    key: '#7',
    title: 'Change',
    kind: 'pr',
    snapshot: {
      state: 'open',
      draft: false,
      checks: null,
      review: null,
      syncedAt,
      ...overrides,
    },
  };
}

function resident(id: string, work: PullRequest[]): Resident {
  const actor: Actor = {
    id,
    name: id,
    parentId: null,
    link: 'root',
    status: null,
    provider: 'codex',
    startedAt: null,
    endedAt: null,
    work,
  };
  return { actor, active: [], requests: 0, place: 0 };
}

function actorFor(id: string): Actor {
  return {
    id,
    name: id,
    parentId: null,
    link: 'root',
    status: null,
    provider: 'codex',
    startedAt: null,
    endedAt: null,
  };
}

function makeHarbor() {
  const scene = new T.Group();
  return journeys(scene);
}

describe('observed aging evidence', () => {
  it('keeps stale and refreshed PR snapshots distinct and recovers only from newer work evidence', () => {
    const stale = pr({
      checks: 'failing',
      updatedAt: '2026-11-01T00:00:00Z',
      syncedAt: '2026-11-20T00:00:00Z',
    });
    const repaired = pr({
      checks: 'passing',
      updatedAt: '2026-12-11T00:00:00Z',
      syncedAt,
    });
    const failingButFresh = pr({
      checks: 'failing',
      updatedAt: '2026-12-11T00:00:00Z',
      syncedAt,
    });

    for (const streets of [
      [[resident('a', [stale]), resident('b', [repaired])]],
      [[resident('b', [repaired]), resident('a', [stale])]],
    ]) {
      const town = destinations(streets);
      const merged = town.get(stale.id)!;
      expect(merged.item).toBe(repaired);
      expect(boatWear(merged.item as PullRequest)).toEqual({ days: 1, level: 0 });
      expect(failedCI(merged.item)).toBe(false);
      expect(boatState(merged.item as PullRequest)).toBe('open');
    }

    const stillFailing = destinations([[resident('a', [failingButFresh])]]).get(failingButFresh.id)!;
    expect(boatWear(stillFailing.item as PullRequest)).toEqual({ days: 1, level: 0 });
    expect(failedCI(stillFailing.item)).toBe(true);
    expect(boatState(stillFailing.item as PullRequest)).toBe('repair');
  });

  it('rebuilds a weathered boat once when a refreshed snapshot changes its wear', () => {
    const old = pr({ checks: 'failing', updatedAt: '2026-10-20T00:00:00Z' });
    const fresh = pr({ checks: 'passing', updatedAt: '2026-12-11T00:00:00Z' });
    const oldTown = new Map<string, Destination>([[old.id, { item: old, residents: [actorFor('a')] }]]);
    const harbor = makeHarbor();
    const update = (town: ReadonlyMap<string, Destination>) =>
      harbor.update(town, null, null, new Map(), [new T.Vector3()], 0, true);
    const places = update(oldTown);
    const first = places.get(old.id)!;

    expect(first.wear).toBe(2);
    const sameRoot = first.root;
    const second = update(oldTown).get(old.id)!;
    expect(second.root).toBe(sameRoot);
    expect(second.base).toEqual(first.base);

    const freshTown = new Map<string, Destination>([[fresh.id, { item: fresh, residents: [actorFor('a')] }]]);
    const recovered = update(freshTown).get(fresh.id)!;
    expect(recovered.wear).toBe(0);
    expect(recovered.root).not.toBe(sameRoot);
    expect(sameRoot.parent).toBeNull();
  });

  it('holds occupied berths through reorder, overflow selection, removal and fresh arrivals', () => {
    const harbor = makeHarbor();
    const show = (ids: string[], selected: string | null = null) => {
      const town = new Map<string, Destination>();
      for (const id of ids) town.set(id, { item: { ...pr(), id, scope: id }, residents: [] });
      return harbor.update(town, selected, null, new Map(), [new T.Vector3()], 0, true);
    };
    const a = 'example/a', b = 'example/b', c = 'example/c';
    const initial = show([c, b]);
    const first = initial.get(b)!;
    const second = initial.get(c)!;
    const reordered = show([a, b, c]);
    expect(reordered.get(b)).toBe(first);
    expect(reordered.get(c)).toBe(second);
    expect(reordered.has(a)).toBe(false);
    const chosen = show([c, b, a], a);
    expect(chosen.size).toBe(2);
    expect(chosen.get(b)).toBe(first);
    const overflow = chosen.get(a)!;
    expect(overflow.base).toEqual(second.base);
    expect(second.root.parent).toBeNull();
    const replaced = show([c, a]);
    expect(replaced.get(a)).toBe(overflow);
    expect(replaced.get(c)!.base).toEqual(first.base);
    expect(first.root.parent).toBeNull();
  });

  it('places a residentless PR once in the boat slot instead of also treating it as wild', () => {
    const item = pr({ updatedAt: '2026-12-11T00:00:00Z' });

    const orphan = new Map<string, Destination>([[item.id, { item, residents: [] }]]);
    const places = makeHarbor().update(orphan, null, null, new Map(), [new T.Vector3()], 0, true);
    expect(places.size).toBe(1);
    expect(places.get(item.id)?.base.toArray()).toEqual([stream(7), 0.12, 7]);
  });

  it('labels detached and prunable producer tips without inventing age or distance', () => {
    const detached: BranchTip = {
      name: null,
      checkoutId: 'detached',
      worktree: 'hotfix',
      current: false,
      primary: false,
      prunable: false,
      at: null,
      ahead: null,
      behind: null,
    };

    expect(branchWear(detached, observed)).toBe(0);
    expect(tipLabel(detached, observed, null)).toBe('Detached checkout · Distance unknown');

    const prunable = { ...detached, prunable: true };
    expect(branchWear(prunable, observed)).toBe(3);
    expect(tipLabel(prunable, observed, null)).toBe(
      'In disrepair · Git marks this worktree prunable · Detached checkout · Distance unknown',
    );
  });

  it('keeps base-branch exemption separate from its real distance evidence', () => {
    const base: BranchTip = {
      name: 'main',
      checkoutId: 'main',
      worktree: null,
      current: true,
      primary: true,
      prunable: false,
      at: observed - 120 * 86_400_000,
      ahead: 0,
      behind: 100,
    };

    expect(branchWear(base, observed)).toBe(0);
    expect(tipLabel(base, observed, 'origin/main')).toContain('Base branch');
    expect(tipLabel(base, observed, 'origin/main')).toContain('100 behind origin/main');
  });

  it('omits an unknown baseline instead of rendering null after a concrete distance', () => {
    const tip: BranchTip = {
      name: 'topic',
      checkoutId: 'tree',
      worktree: 'topic',
      current: false,
      primary: false,
      prunable: false,
      at: observed,
      ahead: 2,
      behind: 5,
    };

    expect(tipLabel(tip, observed, null)).toBe(
      'Moss · Commit within a day · 2 ahead · 5 behind',
    );
    expect(tipLabel(tip, observed, 'origin/main')).toBe(
      'Moss · Commit within a day · 2 ahead · 5 behind origin/main',
    );
  });
});
