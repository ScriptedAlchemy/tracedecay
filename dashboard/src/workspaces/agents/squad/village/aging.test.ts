import * as T from 'three';
import { describe, expect, it } from 'vitest';
import type { Actor, BranchTip, PullRequest } from '../model.ts';
import { harbor, harborFleet } from './harbor.ts';
import { dispose } from './models.ts';
import type { Resident } from './residents.ts';
import { boatState, destinations, failedCI } from './work.ts';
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
    const checkout = { id: 'main-checkout', name: 'main', branch: 'main' };
    const root = new T.Group();
    const moor = harbor(root, [{ position: new T.Vector3(), yaw: 0, scale: 1 }]);
    const show = (item: PullRequest) => {
      const row = resident('a', [item]);
      const { boats } = harborFleet([{ ...row, actor: { ...row.actor, checkout, threadId: 'a' } }], checkout);
      return { wear: boats[0]!.wear, rebuilt: moor(boats), fleet: root.children[0]! };
    };
    const first = show(old);
    expect(first).toMatchObject({ wear: 2, rebuilt: true });
    expect(show(old)).toEqual({ ...first, rebuilt: false });
    const recovered = show(fresh);
    expect(recovered).toMatchObject({ wear: 0, rebuilt: true });
    expect(recovered.fleet).not.toBe(first.fleet);
    expect(first.fleet.parent).toBeNull();
    dispose(root);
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
