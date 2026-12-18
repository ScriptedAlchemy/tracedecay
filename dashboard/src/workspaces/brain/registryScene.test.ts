import { describe, expect, it } from 'vitest';
import type { ProjectRegistryEntry, ProjectRepoGroup } from '../../contracts/generated.ts';
import type { LiveActivityPulse } from '../../data/sse/connect.ts';
import { arrangeAtlas, frameSeats, orderedBodies } from './opticalLayout';
import { composeRegistryField } from './field.ts';
import { buildGraphScene, buildRegistryScene, strikeFor, traversalOrder } from './registryScene.ts';

const NOW = 1_800_000_000;
const DAY = 86_400;

function project(
  id: string,
  ageDays: number,
  stores: number,
  artifacts: number,
  branch: string | null = 'main',
  head: string | null = branch,
): ProjectRegistryEntry {
  return {
    project_id: id,
    label: id,
    project_root: `/repos/${id}`,
    canonical_root: `/repos/${id}`,
    kind: 'primary',
    default_branch: branch,
    head_branch: head,
    branches: head ? [head] : [],
    store_count: stores,
    artifact_count: artifacts,
    alias_count: 1,
    last_seen_at: NOW - ageDays * DAY,
  };
}

const GROUPS: ProjectRepoGroup[] = [
  {
    label: 'core',
    git_common_dir: '/repos/core/.git',
    project_count: 2,
    branches: ['main'],
    projects: [project('core', 0.1, 3, 7), project('core-wt', 3, 1, 4, 'main', 'served-head')],
  },
  { label: 'notes', git_common_dir: null, project_count: 1, branches: [], projects: [project('notes', 40, 1, 1, null)] },
];

function scene() {
  return buildRegistryScene(composeRegistryField(GROUPS, NOW), GROUPS, NOW);
}

function pulse(projectId: string | null, family = 'tool_call_activity'): LiveActivityPulse {
  return { eventId: 'e1', observationTime: '1', projectId, family, streamId: 'tool_call', at: 0, detail: null };
}

describe('buildRegistryScene', () => {
  it('draws one body per project and one massless hub per shared repository', () => {
    const built = scene();
    expect(built.bodies.map((body) => [body.id, body.role, body.mass])).toEqual([
      ['core', 'body', 10],
      ['core-wt', 'body', 5],
      ['notes', 'body', 2],
      ['repo:/repos/core/.git', 'hub', null],
    ]);
    expect(built.bodies.find((body) => body.role === 'hub')?.radius).toBe(0.07);
    expect(built.paths).toEqual([
      { source: 'repo:/repos/core/.git', target: 'core', relation: 'checkout', grade: 'EXACT' },
      { source: 'repo:/repos/core/.git', target: 'core-wt', relation: 'checkout', grade: 'EXACT' },
    ]);
  });

  it('turns a crowded cell into a counted cluster that resolves at a stated zoom', () => {
    const crowd: ProjectRepoGroup[] = [
      {
        label: 'crowd',
        git_common_dir: '/repos/crowd/.git',
        project_count: 12,
        branches: ['main'],
        projects: Array.from({ length: 12 }, (_, index) => project(`c${String(index).padStart(2, '0')}`, 0.2, 1, 1)),
      },
    ];
    const built = buildRegistryScene(composeRegistryField(crowd, NOW), crowd, NOW);
    expect(built.clusters.map((cluster) => [cluster.id, cluster.members.length, cluster.mass, Number(cluster.resolveZoom.toFixed(2))])).toEqual([
      ['cell:0:0', 12, 24, 6.72],
    ]);
    expect(built.bodies.filter((body) => body.cluster === 'cell:0:0')).toHaveLength(12);
  });

  it('prints absent readings instead of blanking them', () => {
    const notes = scene().bodies.find((body) => body.id === 'notes');
    expect(notes?.detail).toEqual([
      'stores 1',
      'artifacts 1',
      'mass 2',
      'seen 1mo ago',
      'head absent',
      'default absent',
      'repository absent',
    ]);
    expect(notes?.group).toBeNull();
  });

  it('names the checkout HEAD and the repository default as separate readings', () => {
    const worktree = scene().bodies.find((body) => body.id === 'core-wt');
    expect(worktree?.detail).toEqual([
      'stores 1',
      'artifacts 4',
      'mass 5',
      'seen 3d ago',
      'head served-head',
      'default main',
      'repo core',
    ]);
  });
});

describe('strikeFor', () => {
  it('lights the touched checkout and its repository hub, never the sibling', () => {
    expect(strikeFor(pulse('core'), scene())).toEqual({
      touched: 'core',
      hop: ['repo:/repos/core/.git'],
      energy: 0.7,
      label: 'tool call',
    });
  });

  it('has no hop for a project without a drawn relation', () => {
    expect(strikeFor(pulse('notes'), scene())).toEqual({ touched: 'notes', hop: [], energy: 0.7, label: 'tool call' });
  });

  it('never treats liveness, unscoped events, hubs or undrawn projects as activity', () => {
    const built = scene();
    expect(strikeFor(pulse('core'), built)?.touched).toBe('core');
    expect(strikeFor(pulse('core', 'heartbeat'), built)).toBeNull();
    expect(strikeFor(pulse(null), built)).toBeNull();
    expect(strikeFor(pulse('repo:/repos/core/.git'), built)).toBeNull();
    expect(strikeFor(pulse('elsewhere'), built)).toBeNull();
  });
});

describe('traversalOrder', () => {
  it('walks recency columns left to right, heavier first, hubs skipped', () => {
    expect(traversalOrder(scene())).toEqual(['core', 'core-wt', 'notes']);
  });
});

describe('buildGraphScene', () => {
  it('keeps an absent connectedness absent and drops relations to undrawn symbols', () => {
    const built = buildGraphScene(
      [
        { id: 'a', label: 'a', kind: 'function', degree: 4, x: 0, y: 0 },
        { id: 'b', label: 'b', kind: 'struct', x: 1, y: 1 },
      ],
      [
        { source: 'a', target: 'b', kind: 'calls' },
        { source: 'a', target: 'ghost', kind: 'calls' },
      ],
    );
    expect(built.bodies.map((body) => body.detail)).toEqual([
      ['function', 'connectedness 4'],
      ['struct', 'connectedness absent'],
    ]);
    expect(built.paths).toEqual([{ source: 'a', target: 'b', relation: 'calls', grade: 'EXACT' }]);
    expect(built.columns).toBeNull();
  });
});

describe('Optical checkout placement', () => {
  it('frames a lone project at a readable size on narrow and wide surfaces', () => {
    const groups = GROUPS.slice(1);
    const built = buildRegistryScene(composeRegistryField(groups, NOW), groups, NOW);
    for (const [width, height] of [[320, 449], [1366, 680]] as const) {
      const atlas = arrangeAtlas(built, orderedBodies(built), width, height);
      const seat = atlas.seats.get('notes')!;
      expect(seat.x).toBe(atlas.opening.x);
      expect(seat.y).toBe(atlas.opening.y);
      expect(seat.radius * atlas.opening.scale).toBeGreaterThan(Math.min(width, height) / 3);
    }
  });

  it('focuses the evidenced pair without repacking or admitting unrelated projects', () => {
    const built = scene();
    const atlas = arrangeAtlas(built, orderedBodies(built), 1200, 600);
    const socket = 'repo:/repos/core/.git';
    const members = new Set(built.neighbors.get(socket));
    const focus = frameSeats(atlas, members, 1200, 600);
    expect(atlas.seats.get(socket)?.body.role).toBe('hub');
    expect(focus.scale).toBeGreaterThan(atlas.fit);
    expect(Math.abs(atlas.seats.get('notes')!.x - focus.x) * focus.scale).toBeGreaterThan(600);
    expect(frameSeats(atlas, null, 1200, 600)).toEqual(atlas.opening);
  });
});

it('frames every returned symbol with a distinct target and a stable centre', () => {
  const nodes = Array.from({ length: 80 }, (_, i) => ({
    id: String(i), label: 'same', x: 0, y: 0, kind: 'function', degree: i === 0 ? 79 : 1,
  }));
  const scene = buildGraphScene(nodes, nodes.slice(1).map(({ id }) => ({ source: '0', target: id })));
  for (const [width, height] of [[320, 408], [1366, 664]] as const) {
    const { seats, opening } = arrangeAtlas(scene, orderedBodies(scene), width, height);
    expect(seats.get('0')).toMatchObject({ x: opening.x, y: opening.y });
    expect(new Set([...seats.values()].map(p => [p.x, p.y].join(','))).size).toBe(nodes.length);
    for (const p of seats.values()) {
      expect((Math.abs(p.x - opening.x) + p.radius) * opening.scale).toBeLessThan(width / 2);
      expect((Math.abs(p.y - opening.y) + p.radius) * opening.scale).toBeLessThan(height / 2);
    }
  }
});
