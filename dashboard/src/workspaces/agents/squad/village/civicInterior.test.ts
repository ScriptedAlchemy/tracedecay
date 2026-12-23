import * as T from 'three';
import { describe, expect, it } from 'vitest';
import type { Actor, RepositoryEntry, RepositorySurvey } from '../model.ts';
import { civicHouse } from './civicHouse.ts';
import { civicBuilding, civicPage, civicPlan, civicRoomLimit, type CivicAction, type CivicRoom } from './civicInterior.ts';
import { dispose } from './models.ts';
import type { Resident } from './residents.ts';

const checkout = { id: 'checkout-a', name: 'repo', branch: 'main' };
function resident(id: string, actor: Partial<Actor> = {}, extra: Partial<Resident> = {}): Resident {
  return {
    actor: { id, name: id, provider: 'codex', link: 'root', parentId: null, status: 'idle', startedAt: null, endedAt: null,
      threadId: 'thread-' + id, checkout, ...actor },
    active: [], requests: 0, place: 0, ...extra,
  };
}
const folder: RepositoryEntry = { path: 'src/core', folder: true, files: 40, changed: 3, extension: '' };
const home = { id: 'home', label: 'Home · Ada', style: 'cottage' as const, slot: 0 };
const survey: RepositorySurvey = {
  checkoutId: 'checkout-a', branch: 'main', head: 'abc123', baseline: null, shallow: false, count: 1, total: 1,
  partial: false, observedAt: 0, entries: [folder], largest: [], changes: [{ from: 'src/old.ts', to: 'src/core/new.ts' }],
  tips: [{ name: 'main', checkoutId: 'checkout-a', worktree: null, current: true, primary: true, prunable: false,
    at: null, ahead: 2, behind: null }],
};
const kinds = (rooms: readonly CivicRoom[]) => rooms.map(room => room.kind);
const actions = (list: readonly CivicAction[]) => list.map(action => action.kind);

describe('civic plan', () => {
  it('admits only buildings, never outdoor places or prototype names', () => {
    for (const key of ['hall', 'workshop', 'library', 'observatory', 'glasshouse', 'forge', 'mill', 'cottage'])
      expect(civicBuilding(key)).toBe(true);
    for (const key of ['falls', 'pier', 'dock', 'constructor', 'toString']) expect(civicBuilding(key)).toBe(false);
  });

  it('furnishes a home only from its own checkout’s records', () => {
    const worker = resident('worker', {
      status: 'running',
      files: [
        { id: 'f1', kind: 'file_change', path: 'src/core/a.ts', status: 'completed', at: '2026-01-02T00:00:00Z',
          checkoutId: 'checkout-a', additions: 4, deletions: 1 },
        { id: 'f2', kind: 'file_change', path: 'src/other/b.ts', status: 'completed', at: '2026-01-03T00:00:00Z',
          checkoutId: 'checkout-a' },
        { id: 'f3', kind: 'file_change', path: 'src/core/c.ts', status: 'completed', at: '2026-01-04T00:00:00Z',
          checkoutId: 'other-checkout' },
      ],
    });
    const plan = civicPlan({ kind: 'home', key: 'home', home, residents: [worker] }, { inspect: 'checkout-a' });
    expect(plan.theme).toBe('home');
    // A record from another checkout never furnishes the room. The latest comes first.
    expect(kinds(plan.rooms)).toEqual(['resident', 'change', 'change']);
    expect(plan.rooms.slice(1).map(room => room.title)).toEqual(['src/other/b.ts', 'src/core/a.ts']);
    expect(plan.rooms[2]).toMatchObject({ additions: 4, deletions: 1 });
    expect(plan.rooms[2]!.actions).toEqual([{ kind: 'inspect', checkoutId: 'checkout-a', path: 'src/core/a.ts', label: 'Inspect src/core/a.ts' }]);
    expect(plan.rooms[0]).toMatchObject({ state: 'working' });
  });

  it('offers no action the walk cannot perform', () => {
    const waiting = resident('waiting', {
      files: [{ id: 'f', kind: 'file_change', path: 'src/core/a.ts', status: 'completed', at: '2026-01-02T00:00:00Z', checkoutId: 'checkout-a' }],
    }, { requests: 2 });
    const plan = civicPlan({ kind: 'home', key: 'home', home, residents: [waiting] });
    expect(plan.actions).toEqual([]);
    const room = plan.rooms.find(room => room.kind === 'resident')!;
    expect(actions(room.actions)).toEqual(['visit-resident']);
    expect(plan.rooms.find(room => room.kind === 'change')!.actions).toEqual([]);
    const allowed = civicPlan({ kind: 'home', key: 'home', home, residents: [waiting] }, { requests: true, openSource: true, selectedId: 'waiting' });
    expect(actions(allowed.rooms.find(room => room.kind === 'resident')!.actions))
      .toEqual(['visit-resident', 'requests', 'open-source']);
  });

  it('keeps an empty home empty and bounds a busy one without dropping the count', () => {
    const empty = civicPlan({ kind: 'home', key: 'home', home, residents: [] });
    expect(empty.rooms).toEqual([]);
    expect(empty.empty).toBe('Nobody lives here now.');
    const tools = Array.from({ length: 40 }, (_, i) => ({ id: 't' + i, kind: 'test' as const, status: 'failed' as const,
      at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), checkoutId: 'checkout-a', exitCode: 1 }));
    const busy = civicPlan({ kind: 'home', key: 'home', home, residents: [resident('ada', { tools })] });
    expect(busy.rooms).toHaveLength(civicRoomLimit);
    expect(busy.omitted).toBe(41 - civicRoomLimit);
    // Newest records come first.
    expect(busy.rooms[1]).toMatchObject({ kind: 'tool', outcome: 'failed', test: true, id: 'tool:t39' });
  });

  it('lists the hall survey records, branch tips and moves, and project gatehouses', () => {
    const hall = civicPlan({ kind: 'civic', key: 'hall', label: 'Guild hall', residents: [], survey, directory: 'src', parent: true,
      projects: [{ key: 'p-key', place: { id: 'p2', label: 'Other', group: 'Work' }, current: false }] },
    { reachable: new Set(['p-key']) });
    expect(kinds(hall.rooms)).toEqual(['ledger', 'branch', 'move', 'street']);
    expect(hall.rooms[1]).toMatchObject({ title: 'main', current: true, ahead: 2, behind: null });
    expect(actions(hall.actions)).toEqual(['parent-folder']);
    const gate = civicPlan({ kind: 'project', key: 'p-key', project: { id: 'p2', label: 'Other', group: 'Work' }, current: false,
      streets: [] }, { regionTravel: true, projectVisit: true });
    expect(actions(gate.actions)).toEqual(['enter-region', 'visit-project']);
    expect(civicPlan({ kind: 'project', key: 'p-key', project: { id: 'p2', label: 'Other', group: 'Work' }, current: true,
      streets: [] }, { regionTravel: true, projectVisit: true }).actions).toEqual([]);
  });
});

describe('civic house', () => {
  it('draws one pickable room per bay and keeps an empty building furnished', () => {
    const plan = civicPlan({ kind: 'home', key: 'k', home, residents: [resident('a'), resident('b')] });
    const root = new T.Group();
    civicHouse(root, civicPage(plan, 0, 6), 'library');
    const rooms: string[] = [];
    root.traverse(part => { if (typeof part.userData.civicRoom === 'string') rooms.push(part.userData.civicRoom); });
    expect(rooms).toEqual(plan.rooms.map(room => room.id));
    const facts = root.getObjectByName('civic-facts')!;
    expect(new T.Box3().setFromObject(facts, true).min.y).toBeGreaterThan(4.5);
    dispose(root);
    const vacant = new T.Group();
    civicHouse(vacant, civicPage(civicPlan({ kind: 'home', key: 'h', home: { id: 'h', label: 'Home', style: 'mill', slot: 0 },
      residents: [] }), 0, 6), 'home');
    let meshes = 0, picks = 0;
    vacant.traverse(part => {
      if (part instanceof T.Mesh) meshes++;
      if (part.userData.civicRoom) picks++;
    });
    expect(meshes).toBeGreaterThan(0);
    expect(picks).toBe(0);
    expect(vacant.getObjectByName('civic-vacant')!.position.y).toBeGreaterThan(1.6);
    dispose(vacant);
  });
});
