import * as T from 'three';
import { describe, expect, it } from 'vitest';
import type { Actor, RepositoryEntry, RepositoryGraph, RepositorySurvey } from '../model.ts';
import type { BuildingProfile } from './buildingProfile.ts';
import { civicHouse } from './civicHouse.ts';
import { civicBuilding, civicPage, civicPlan, civicRoomLimit, type CivicAction, type CivicRoom } from './civicInterior.ts';
import { dispose } from './models.ts';
import type { Resident } from './residents.ts';
import { worldMap, type WorldRoute } from './worldmap.ts';

const checkout = { id: 'checkout-a', name: 'repo', branch: 'main' };
function resident(id: string, actor: Partial<Actor> = {}, extra: Partial<Resident> = {}): Resident {
  return {
    actor: { id, name: id, provider: 'codex', link: 'root', parentId: null, status: 'idle', startedAt: null, endedAt: null,
      threadId: 'thread-' + id, checkout, ...actor },
    active: [], requests: 0, place: 0, ...extra,
  };
}
const folder: RepositoryEntry = { path: 'src/core', folder: true, files: 40, changed: 3, extension: '' };
const survey: RepositorySurvey = {
  checkoutId: 'checkout-a', branch: 'main', head: 'abc123', baseline: null, shallow: false, count: 1, total: 1,
  partial: false, observedAt: 0, entries: [folder], largest: [], changes: [{ from: 'src/old.ts', to: 'src/core/new.ts' }],
  tips: [{ name: 'main', checkoutId: 'checkout-a', worktree: null, current: true, primary: true, prunable: false,
    at: null, ahead: 2, behind: null }],
};
const profile: BuildingProfile = { declarations: 12, functions: 5, classes: 1, methods: 4, types: 2, fields: 0,
  imports: 3, calls: 7, branches: 0, loops: 0, awaits: 0, writes: 0, exports: 0, shape: 1 };
const kinds = (rooms: readonly CivicRoom[]) => rooms.map(room => room.kind);
const actions = (list: readonly CivicAction[]) => list.map(action => action.kind);

describe('civic plan', () => {
  it('admits only buildings, never outdoor places or prototype names', () => {
    for (const key of ['hall', 'workshop', 'library', 'observatory', 'glasshouse', 'forge', 'mill', 'cottage'])
      expect(civicBuilding(key)).toBe(true);
    for (const key of ['falls', 'pier', 'dock', 'constructor', 'toString']) expect(civicBuilding(key)).toBe(false);
  });

  it('furnishes a folder archive only from its survey, residents, structure and verified links', () => {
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
    const route: WorldRoute = { id: 'r', from: 'src/core', to: 'src/util', edges: [], importers: new Set(),
      direct: 0, inferred: 0, traversals: 0, grade: 'rural' };
    const plan = civicPlan({ kind: 'folder', key: 'folder-key', entry: folder, survey, residents: [worker], routes: [route],
      sites: new Map([['src/util', 'util-key']]), warnings: 0, profile },
    { inspect: 'checkout-a', reachable: new Set(['folder-key', 'util-key']) });
    expect(plan.theme).toBe('archive');
    expect(kinds(plan.rooms)).toEqual(['ledger', 'structure', 'resident', 'change', 'link']);
    // A record outside the folder or from another checkout never furnishes the room.
    const change = plan.rooms.find(room => room.kind === 'change')!;
    expect(change.title).toBe('src/core/a.ts');
    expect(change).toMatchObject({ additions: 4, deletions: 1 });
    expect(change.actions).toEqual([{ kind: 'inspect', checkoutId: 'checkout-a', path: 'src/core/a.ts', label: 'Inspect src/core/a.ts' }]);
    expect(plan.rooms.find(room => room.kind === 'link')!.actions).toEqual([{ kind: 'walk-to', key: 'util-key', label: 'Walk to src/util' }]);
    expect(plan.rooms.find(room => room.kind === 'resident')).toMatchObject({ state: 'working' });
    expect(actions(plan.actions)).toEqual(['enter-folder']);
    expect(plan.facts).toContain('12 declarations');
    expect(plan.provenance.join(' ')).toContain('Revision abc123');
  });

  it.each([
    { reverseAuthority: 'heuristic_candidate', a: '1 verified edge · Incoming', z: '1 verified edge · Outgoing' },
    { reverseAuthority: 'name_resolved', a: '2 verified edges · Outgoing · Incoming', z: '2 verified edges · Outgoing · Incoming' },
  ])('labels folder links with a $reverseAuthority reverse edge', ({ reverseAuthority, a, z }) => {
    const entries = [{ ...folder, path: 'a' }, { ...folder, path: 'z' }];
    const graph: RepositoryGraph = {
      checkoutId: survey.checkoutId, head: survey.head, generation: 'sample', observedAt: 0, state: 'partial',
      nodes: [{ id: 'module-1', path: 'z/index.ts', kind: 'file' }, { id: 'module-2', path: 'a/index.ts', kind: 'file' }],
      edges: [
        { id: 'import', source: 'module-1', target: 'module-2', kind: 'imports', authority: 'module_resolved' },
        { id: 'call', source: 'module-2', target: 'module-1', kind: 'calls', authority: reverseAuthority },
      ],
      coverage: { filesListed: 2, filesIndexed: 2, unresolved: 0, truncated: false, limitations: [] },
    };
    const { routes } = worldMap(entries, survey, graph);
    const links = entries.map(entry => civicPlan({ kind: 'folder', key: entry.path, entry, survey, residents: [],
      routes, sites: new Map(), warnings: 0 }).rooms.find(room => room.kind === 'link'));
    expect(links).toMatchObject([{ title: 'z', detail: a }, { title: 'a', detail: z }]);
  });

  it('offers no action the walk cannot perform', () => {
    const waiting = resident('waiting', {
      files: [{ id: 'f', kind: 'file_change', path: 'src/core/a.ts', status: 'completed', at: '2026-01-02T00:00:00Z', checkoutId: 'checkout-a' }],
    }, { requests: 2 });
    const plan = civicPlan({ kind: 'folder', key: 'folder-key', entry: folder, survey, residents: [waiting], routes: [],
      sites: new Map(), warnings: 0 });
    expect(plan.actions).toEqual([]);
    const room = plan.rooms.find(room => room.kind === 'resident')!;
    expect(actions(room.actions)).toEqual(['visit-resident']);
    expect(plan.rooms.find(room => room.kind === 'change')!.actions).toEqual([]);
    expect(kinds(plan.rooms)).not.toContain('structure');
    const allowed = civicPlan({ kind: 'folder', key: 'folder-key', entry: folder, survey, residents: [waiting], routes: [],
      sites: new Map(), warnings: 0 }, { requests: true, openSource: true, selectedId: 'waiting' });
    expect(actions(allowed.rooms.find(room => room.kind === 'resident')!.actions))
      .toEqual(['visit-resident', 'requests', 'open-source']);
  });

  it('keeps an empty home empty and bounds a busy one without dropping the count', () => {
    const home = { id: 'home', label: 'Home · Ada', style: 'cottage' as const, slot: 0 };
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
    const plan = civicPlan({ kind: 'folder', key: 'k', entry: folder, survey, residents: [resident('a'), resident('b')],
      routes: [], sites: new Map(), warnings: 0, profile });
    const root = new T.Group();
    civicHouse(root, civicPage(plan, 0, 6), 'archive');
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
