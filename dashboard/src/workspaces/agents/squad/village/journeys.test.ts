import { Box3, Group } from 'three';
import { expect, it } from 'vitest';
import type { PullRequest } from '../model.ts';
import { lots } from './geography.ts';
import { journeys } from './journeys.ts';
import { dispose } from './models.ts';

function pr(repo: string, linesChanged: number): PullRequest {
  const scope = 'example/' + repo;
  return {
    kind: 'pr', id: scope + ':7', scope, key: '#7', title: null,
    snapshot: { state: 'open', draft: false, checks: null, review: null, syncedAt: '2026-12-01T00:00:00Z', linesChanged },
  };
}

function fleet(items: PullRequest[]) {
  return new Map(items.map(item => [item.id, { item, residents: [] }]));
}

it('uses the vacated berth for an operator visit before admitting another arrival', () => {
  const scene = new Group();
  const harbor = journeys(scene);
  const a = pr('a', 10), b = pr('b', 10), c = pr('c', 10), d = pr('d', 10);
  const initial = harbor.update(fleet([b, c, d]), null, null, new Map(), lots(1), 0, true);
  const leaving = initial.get(b.id)!;
  const staying = initial.get(c.id)!.root;
  expect(initial.has(d.id)).toBe(false);

  const next = harbor.update(fleet([d, c, a]), null, null, new Map(), lots(1), 1, true, d.id);
  expect(next.get(d.id)?.base).toEqual(leaving.base);
  expect(next.get(c.id)?.root).toBe(staying);
  expect(next.has(a.id)).toBe(false);
  dispose(scene);
});

it('keeps the selected boat at its pier as its stack changes and a hidden PR sets the size range', () => {
  const scene = new Group();
  const harbor = journeys(scene);
  const small = pr('a', 0), large = pr('b', 100), chosen = pr('c', 50);
  const visit = (item: PullRequest) =>
    harbor.update(fleet([small, large, item]), chosen.id, null, new Map(), lots(1), 0, true);
  const before = visit(chosen);
  expect(before.has(large.id)).toBe(false);
  const boat = before.get(chosen.id)!;
  expect(boat.root.scale.x).toBeCloseTo(0.92);
  const top = new Box3().setFromObject(boat.root, true).max.y;

  const layers = [{ id: 'example/c:5', position: 1 }, { id: chosen.id, position: 3 }];
  const stacked = visit({ ...chosen, stack: { base: 'main', partial: true, layers } }).get(chosen.id)!;
  expect(stacked.layer).toBe(3);
  expect(stacked.base).toEqual(boat.base);
  expect(stacked.root.name).toBe(boat.root.name);
  expect(new Box3().setFromObject(stacked.root, true).max.y).toBeGreaterThan(top);
  expect(boat.root.parent).toBeNull();
  const cleared = visit(chosen).get(chosen.id)!;
  expect(cleared.layer).toBeUndefined();
  expect(cleared.base).toEqual(boat.base);
  expect(new Box3().setFromObject(cleared.root, true).max.y).toBeCloseTo(top);
  expect(stacked.root.parent).toBeNull();
  dispose(scene);
});
