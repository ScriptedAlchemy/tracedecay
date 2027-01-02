import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DENSE_LANE_THRESHOLD,
  RULER_HEIGHT,
  fittedWindowFor,
  layoutTemporalScene,
  timeToX,
  xToTime,
} from './layout.ts';
import type {
  JourneyEvent,
  JourneyExtent,
  JourneyLane,
  JourneyProjection,
  JourneyRelation,
  LayoutOptions,
  SceneViewport,
  TemporalSceneModel,
} from './types.ts';

/**
 * The layout runs in the plain `node` project: pixels are decided from the
 * projection and the options alone, so every placement rule is checked here
 * without a renderer.
 */

const T0 = 1_784_700_000;

function lane(over: Partial<JourneyLane> & { id: string }): JourneyLane {
  return {
    sessionId: over.id,
    provider: 'cursor',
    label: over.id,
    agent: null,
    start: T0,
    end: null,
    endSource: null,
    parentId: null,
    depth: 0,
    isSubagent: false,
    messages: 10,
    editedFilesRecorded: false,
    editedFileCount: 0,
    models: [],
    ...over,
  };
}

function event(over: Partial<JourneyEvent> & { id: string; laneId: string }): JourneyEvent {
  return {
    kind: 'session_start',
    time: T0,
    sequence: 0,
    grade: 'exact',
    source: 'session',
    label: 'start',
    detail: null,
    ref: over.id,
    ...over,
  };
}

/** Start/end events for a lane, plus any extra recorded events, sequenced
 * the way the projection does: time then id. */
function laneEvents(l: JourneyLane, extra: JourneyEvent[] = []): JourneyEvent[] {
  const events: JourneyEvent[] = [
    event({ id: `start:${l.id}`, laneId: l.id, kind: 'session_start', time: l.start }),
    ...extra,
  ];
  if (l.end !== null) {
    events.push(
      event({
        id: `end:${l.id}`,
        laneId: l.id,
        kind: 'session_end',
        time: l.end,
        label: 'end',
        grade: l.endSource === 'session_end' ? 'exact' : 'inferred',
      }),
    );
  }
  return events
    .sort((a, b) => (a.time ?? 0) - (b.time ?? 0) || (a.id < b.id ? -1 : 1))
    .map((e, sequence) => ({ ...e, sequence }));
}

function spawn(parent: JourneyLane, child: JourneyLane): JourneyRelation {
  return {
    id: `rel:spawn:${child.id}`,
    kind: 'spawn',
    fromLaneId: parent.id,
    toLaneId: child.id,
    time: child.start,
    grade: 'exact',
    basis: 'parent_session_id · parent_tool_use_id toolu_01',
  };
}

function spawnEvent(parent: JourneyLane, child: JourneyLane): JourneyEvent {
  return event({
    id: `spawn:${child.id}`,
    laneId: parent.id,
    kind: 'spawn',
    time: child.start,
    source: 'parentage',
    label: child.label,
    ref: child.id,
  });
}

function projection(parts: {
  lanes: JourneyLane[];
  events?: JourneyEvent[];
  relations?: JourneyRelation[];
}): JourneyProjection {
  const lanes = parts.lanes;
  const events = parts.events ?? lanes.flatMap((l) => laneEvents(l));
  let extent: JourneyExtent | null = null;
  if (lanes.length > 0) {
    let start = Infinity;
    let end = -Infinity;
    for (const l of lanes) {
      start = Math.min(start, l.start);
      end = Math.max(end, l.start, l.end ?? l.start);
    }
    for (const e of events) if (e.time !== null) end = Math.max(end, e.time);
    if (end - start < 3600) end = start + 3600;
    extent = { start, end };
  }
  const providers = new Map<string, { id: string; lanes: number; messages: number }>();
  for (const l of lanes) {
    const entry = providers.get(l.provider) ?? { id: l.provider, lanes: 0, messages: 0 };
    entry.lanes += 1;
    entry.messages += l.messages;
    providers.set(l.provider, entry);
  }
  return {
    lanes,
    events,
    relations: parts.relations ?? [],
    extent,
    stats: {
      lanes: lanes.length,
      roots: lanes.filter((l) => l.parentId === null).length,
      subagents: lanes.filter((l) => l.isSubagent).length,
      messages: lanes.reduce((sum, l) => sum + l.messages, 0),
      openEnded: lanes.filter((l) => l.end === null).length,
      hollow: lanes.filter((l) => l.messages === 0).length,
      undated: 0,
      providers: [...providers.values()],
    },
  };
}

function viewportFor(extent: JourneyExtent | null, window = fittedWindowFor(extent)): SceneViewport {
  return { width: 1000, left: 200, right: 20, window };
}

function optionsFor(
  proj: JourneyProjection,
  over: Partial<LayoutOptions> = {},
): LayoutOptions {
  return {
    viewport: viewportFor(proj.extent),
    branches: { collapsed: new Set(), expanded: new Set() },
    selectedLaneId: null,
    selectedEventId: null,
    reveal: null,
    denseLaneThreshold: DEFAULT_DENSE_LANE_THRESHOLD,
    ...over,
  };
}

/* A small delegation tree: A spawns B, B spawns C; D is a codex root. */
const A = lane({ id: 'A', start: T0, end: T0 + 3000, endSource: 'session_end', messages: 100 });
const B = lane({
  id: 'B',
  parentId: 'A',
  depth: 1,
  start: T0 + 600,
  end: T0 + 1200,
  endSource: 'last_message',
  isSubagent: true,
  messages: 20,
});
const C = lane({ id: 'C', parentId: 'B', depth: 2, start: T0 + 700, isSubagent: true, messages: 0 });
const D = lane({ id: 'D', provider: 'codex', start: T0 + 100, end: T0 + 2000, endSource: 'session_end' });

const COMMIT_B = event({
  id: 'commit:B:abc',
  laneId: 'B',
  kind: 'commit',
  time: T0 + 900,
  source: 'commit',
  label: 'abcdef1',
  ref: 'abcdef1234',
});

function treeProjection(): JourneyProjection {
  return projection({
    lanes: [A, B, C, D],
    events: [
      ...laneEvents(A, [spawnEvent(A, B)]),
      ...laneEvents(B, [spawnEvent(B, C), COMMIT_B]),
      ...laneEvents(C),
      ...laneEvents(D),
    ],
    relations: [spawn(A, B), spawn(B, C)],
  });
}

function sceneLane(model: TemporalSceneModel, id: string) {
  const found = model.lanes.find((l) => l.id === id);
  if (!found) throw new Error(`lane ${id} not in scene`);
  return found;
}

describe('time mapping', () => {
  const viewport = viewportFor({ start: T0, end: T0 + 3600 });

  it('maps time to x strictly increasing and inverts exactly', () => {
    const times = [T0 - 60, T0, T0 + 900, T0 + 1800, T0 + 3660];
    const xs = times.map((t) => timeToX(viewport, t));
    for (let i = 1; i < xs.length; i += 1) expect(xs[i]).toBeGreaterThan(xs[i - 1] ?? Infinity);
    expect(timeToX(viewport, viewport.window.start)).toBe(200);
    expect(timeToX(viewport, viewport.window.end)).toBe(980);
    for (const t of times) expect(xToTime(viewport, timeToX(viewport, t))).toBeCloseTo(t, 6);
  });

  it('fits an hour when there is no extent', () => {
    expect(fittedWindowFor(null)).toEqual({ start: 0, end: 3600 });
    expect(fittedWindowFor({ start: T0, end: T0 + 3600 })).toEqual({ start: T0 - 72, end: T0 + 3672 });
  });
});

describe('layoutTemporalScene', () => {
  it('is deterministic for the same projection and options', () => {
    const proj = treeProjection();
    const options = optionsFor(proj, { selectedLaneId: 'B' });
    expect(layoutTemporalScene(proj, options)).toEqual(layoutTemporalScene(proj, options));
  });

  it('stacks rows top to bottom under the ruler with a gap between providers', () => {
    const model = layoutTemporalScene(treeProjection(), optionsFor(treeProjection()));
    expect(model.lanes.map((l) => l.id)).toEqual(['A', 'B', 'C', 'D']);
    for (let i = 1; i < model.lanes.length; i += 1) {
      expect(model.lanes[i]?.y).toBeGreaterThan(model.lanes[i - 1]?.y ?? Infinity);
      expect(model.lanes[i]?.row).toBe(i);
    }
    expect(model.lanes[0]?.y).toBe(RULER_HEIGHT + 11);
    // A, B, C are 22px each; the codex rail starts 10px below them.
    expect(sceneLane(model, 'D').y).toBe(RULER_HEIGHT + 66 + 10 + 11);
    expect(model.height).toBe(RULER_HEIGHT + 88 + 10 + 16);
    expect(model.lanes.every((l) => l.kind === 'session' && !l.expanded)).toBe(true);
    expect(model.counts).toMatchObject({ lanesTotal: 4, lanesVisible: 4, lanesCollapsed: 0 });
  });

  it('places lane extents on the time axis and gives an open lane a short tail', () => {
    const proj = treeProjection();
    const options = optionsFor(proj);
    const model = layoutTemporalScene(proj, options);
    const a = sceneLane(model, 'A');
    expect(a.x0).toBeCloseTo(timeToX(options.viewport, T0), 6);
    expect(a.x1).toBeCloseTo(timeToX(options.viewport, T0 + 3000), 6);
    const c = sceneLane(model, 'C');
    expect(c.x1 - c.x0).toBeCloseTo(18, 6);
    expect(c.endSource).toBeNull();
    const lanePaths = model.paths.filter((p) => p.kind === 'lane');
    expect(lanePaths.map((p) => p.grade)).toEqual(['exact', 'inferred', 'unavailable', 'exact']);
    expect(lanePaths[0]?.weight).toBe(1);
    expect(lanePaths[2]?.weight).toBe(0);
    expect(lanePaths[0]?.controls).toEqual([a.x0, a.y, a.x1, a.y]);
  });

  it('collapses an ancestor into a bundle whose cluster counts reconcile', () => {
    const proj = treeProjection();
    const model = layoutTemporalScene(
      proj,
      optionsFor(proj, { branches: { collapsed: new Set(['A']), expanded: new Set() } }),
    );
    expect(model.lanes.map((l) => l.id)).toEqual(['A', 'D']);
    const a = sceneLane(model, 'A');
    expect(a.kind).toBe('bundle');
    expect(a.collapsedDescendants).toBe(2);
    expect(model.clusters).toHaveLength(1);
    const cluster = model.clusters[0];
    expect(cluster?.memberLaneIds).toEqual(['B', 'C']);
    expect(cluster?.counts).toEqual({
      sessions: cluster?.memberLaneIds.length,
      subagents: 2,
      messages: 20,
      commits: 1,
      openEnded: 1,
    });
    expect(cluster?.grades).toEqual({ inferred: 1, unavailable: 1, exact: 2 });
    expect(cluster?.laneId).toBe('A');
    // Nothing from the hidden lanes is drawn. The bundle draws its own
    // session's marks, but its spawn marks fold into the cluster count.
    expect(model.nodes.every((n) => n.laneId === 'D' || n.laneId === 'A')).toBe(true);
    expect(model.nodes.some((n) => n.laneId === 'A')).toBe(true);
    expect(model.nodes.some((n) => n.laneId === 'A' && n.kind === 'spawn')).toBe(false);
    expect(model.counts.eventsFolded).toBeGreaterThan(0);
    expect(model.counts.lanesCollapsed).toBe(1);
    // The spawn into the bundle is not a self-loop; the spawn B→C is inside it.
    expect(model.paths.filter((p) => p.kind === 'spawn')).toHaveLength(0);
    expect(model.counts.relationsDrawn).toBe(0);
  });

  it('starts roots collapsed on a dense page and lets one be re-opened', () => {
    const lanes: JourneyLane[] = [];
    for (let i = 0; i < 6; i += 1) {
      const root = lane({ id: `r${i}`, start: T0 + i * 10, end: T0 + 500, endSource: 'session_end' });
      lanes.push(root, lane({ id: `c${i}`, parentId: root.id, depth: 1, start: T0 + i * 10 + 5 }));
    }
    const proj = projection({ lanes });
    const dense = layoutTemporalScene(proj, optionsFor(proj, { denseLaneThreshold: 10 }));
    expect(dense.denseDepth).toBe(0);
    expect(dense.lanes.map((l) => l.id)).toEqual(['r0', 'r1', 'r2', 'r3', 'r4', 'r5']);
    expect(dense.lanes.every((l) => l.kind === 'bundle')).toBe(true);
    expect(dense.counts.lanesCollapsed).toBe(6);

    const reopened = layoutTemporalScene(
      proj,
      optionsFor(proj, {
        denseLaneThreshold: 10,
        branches: { collapsed: new Set(), expanded: new Set(['r2']) },
      }),
    );
    expect(reopened.lanes.map((l) => l.id)).toEqual(['r0', 'r1', 'r2', 'c2', 'r3', 'r4', 'r5']);
    expect(sceneLane(reopened, 'r2').kind).toBe('session');
    expect(reopened.counts.lanesCollapsed).toBe(5);

    const sparse = layoutTemporalScene(proj, optionsFor(proj, { denseLaneThreshold: 12 }));
    expect(sparse.denseDepth).toBeNull();
    expect(sparse.lanes).toHaveLength(12);
  });

  it('bundles a lone orchestrator at its workstream leads, not into one bundle', () => {
    const lanes: JourneyLane[] = [lane({ id: 'orch', start: T0, end: T0 + 900, endSource: 'session_end' })];
    for (let l = 0; l < 3; l += 1) {
      lanes.push(lane({ id: `lead${l}`, parentId: 'orch', depth: 1, start: T0 + 10 + l }));
      for (let w = 0; w < 4; w += 1) {
        lanes.push(lane({ id: `w${l}.${w}`, parentId: `lead${l}`, depth: 2, start: T0 + 20 + l * 10 + w }));
      }
    }
    const proj = projection({ lanes });
    // 16 lanes over a threshold of 10: depth 1 keeps 4 visible, depth 2 would keep 16.
    const dense = layoutTemporalScene(proj, optionsFor(proj, { denseLaneThreshold: 10 }));
    expect(dense.denseDepth).toBe(1);
    expect(dense.lanes.map((l) => [l.id, l.kind])).toEqual([
      ['orch', 'session'],
      ['lead0', 'bundle'],
      ['lead1', 'bundle'],
      ['lead2', 'bundle'],
    ]);
    expect(dense.clusters.map((c) => c.counts.sessions)).toEqual([4, 4, 4]);
  });

  it('withholds records after the reveal boundary and cuts the active lane by sequence', () => {
    const proj = treeProjection();
    const withTranscript: JourneyProjection = {
      ...proj,
      events: [
        ...proj.events,
        event({ id: 'msg:A:1', laneId: 'A', kind: 'message_user', source: 'transcript', time: T0 + 100, sequence: 0, label: 'user' }),
        event({ id: 'msg:A:2', laneId: 'A', kind: 'message_assistant', source: 'transcript', time: T0 + 200, sequence: 1, label: 'assistant' }),
        event({ id: 'msg:A:3', laneId: 'A', kind: 'tool_call', source: 'transcript', time: T0 + 300, sequence: 2, label: 'Read' }),
      ],
    };
    const model = layoutTemporalScene(
      withTranscript,
      optionsFor(withTranscript, {
        selectedLaneId: 'A',
        reveal: { time: T0 + 650, laneId: 'A', sequence: 1 },
      }),
    );
    const drawn = new Set(model.nodes.map((n) => n.id));
    // Dated records after the boundary on every lane are withheld.
    expect(drawn.has('end:A')).toBe(false);
    expect(drawn.has('commit:B:abc')).toBe(false);
    expect(drawn.has('start:C')).toBe(false);
    expect(drawn.has('end:D')).toBe(false);
    // Records at or before it stay.
    expect(drawn.has('start:A')).toBe(true);
    expect(drawn.has('spawn:B')).toBe(true);
    expect(drawn.has('start:B')).toBe(true);
    // The active lane's transcript is cut by sequence even though msg 3 is dated before the boundary.
    expect(drawn.has('msg:A:1')).toBe(true);
    expect(drawn.has('msg:A:2')).toBe(true);
    expect(drawn.has('msg:A:3')).toBe(false);
    expect(model.counts.eventsWithheld).toBe(
      withTranscript.events.length - model.counts.eventsDrawn - model.counts.eventsFolded,
    );
    // Relation B→C at T0+700 is after the boundary; A→B at T0+600 is drawn.
    expect(model.paths.filter((p) => p.kind === 'spawn').map((p) => p.toId)).toEqual(['B']);
    expect(model.counts).toMatchObject({ relationsTotal: 2, relationsDrawn: 1, relationsWithheld: 1 });
    expect(model.cursor).toEqual({
      x: timeToX(model.viewport, T0 + 650),
      laneId: 'A',
      xBasis: 'time',
    });
  });

  it('draws nothing past a dated cursor: threads clip, later lanes stay unrevealed', () => {
    const proj = treeProjection();
    const model = layoutTemporalScene(
      proj,
      optionsFor(proj, { reveal: { time: T0 + 650, laneId: 'A', sequence: 1 } }),
    );
    const cursorX = timeToX(model.viewport, T0 + 650);
    // C starts at T0+700: its row keeps its place but nothing of it is drawn.
    const c = sceneLane(model, 'C');
    expect(c.revealed).toBe(false);
    expect(model.paths.some((p) => p.kind === 'lane' && p.fromId === 'C')).toBe(false);
    // A, B and D are revealed but their threads end at the cursor, not at their recorded ends.
    for (const id of ['A', 'B', 'D']) {
      const scene = sceneLane(model, id);
      expect(scene.revealed).toBe(true);
      expect(scene.x1).toBeCloseTo(cursorX, 6);
      const path = model.paths.find((p) => p.kind === 'lane' && p.fromId === id);
      expect(path?.controls[2]).toBeCloseTo(cursorX, 6);
    }
    // A bundle whose body reaches past the cursor is clipped too.
    const bundled = layoutTemporalScene(
      proj,
      optionsFor(proj, {
        branches: { collapsed: new Set(['A']), expanded: new Set() },
        reveal: { time: T0 + 650, laneId: 'D', sequence: 0 },
      }),
    );
    expect(bundled.clusters[0]?.x1).toBeCloseTo(cursorX, 6);
    // Without a dated cursor every lane is revealed and nothing is clipped.
    const open = layoutTemporalScene(proj, optionsFor(proj));
    expect(open.lanes.every((l) => l.revealed)).toBe(true);
    expect(sceneLane(open, 'A').x1).toBeCloseTo(timeToX(open.viewport, T0 + 3000), 6);
  });

  it('does not let an undated cursor cut other lanes', () => {
    const proj = treeProjection();
    const model = layoutTemporalScene(
      proj,
      optionsFor(proj, { reveal: { time: null, laneId: 'A', sequence: 0 } }),
    );
    expect(model.counts.eventsWithheld).toBe(0);
    expect(model.counts.relationsWithheld).toBe(0);
    expect(model.nodes.some((n) => n.id === 'end:D')).toBe(true);
  });

  it('culls dated records outside the window and counts them', () => {
    const proj = treeProjection();
    const window = { start: T0 + 550, end: T0 + 1000 };
    const model = layoutTemporalScene(
      proj,
      optionsFor(proj, { viewport: viewportFor(proj.extent, window) }),
    );
    const drawn = model.nodes.map((n) => n.id).sort();
    expect(drawn).toEqual(['commit:B:abc', 'spawn:B', 'spawn:C', 'start:B', 'start:C'].sort());
    expect(model.counts.eventsCulled).toBe(proj.events.length - drawn.length);
    for (const node of model.nodes) {
      expect(node.x).toBeGreaterThanOrEqual(model.viewport.left);
      expect(node.x).toBeLessThanOrEqual(model.viewport.width - model.viewport.right);
    }
    // Lane extents are clamped to the window; A's start lies left of it.
    expect(sceneLane(model, 'A').x0).toBe(200);
    expect(sceneLane(model, 'A').x1).toBe(980);
    expect(sceneLane(model, 'A').offscreen).toBe(false);
  });

  it('marks a lane offscreen when its whole recorded extent is outside the window', () => {
    const proj = treeProjection();
    const model = layoutTemporalScene(
      proj,
      optionsFor(proj, { viewport: viewportFor(proj.extent, { start: T0 + 1500, end: T0 + 1600 }) }),
    );
    expect(sceneLane(model, 'B').offscreen).toBe(true);
    expect(sceneLane(model, 'A').offscreen).toBe(false);
  });

  it('lays undated turns across a sequence gutter joined by recorded-order paths', () => {
    const proj = treeProjection();
    const withTranscript: JourneyProjection = {
      ...proj,
      events: [
        ...proj.events,
        event({ id: 'msg:A:1', laneId: 'A', kind: 'message_user', source: 'transcript', time: null, sequence: 0, label: 'user' }),
        event({ id: 'msg:A:2', laneId: 'A', kind: 'tool_call', source: 'transcript', time: null, sequence: 1, label: 'Read' }),
        event({ id: 'msg:A:3', laneId: 'A', kind: 'message_assistant', source: 'transcript', time: T0 + 1500, sequence: 2, label: 'assistant' }),
        event({ id: 'msg:A:4', laneId: 'A', kind: 'message_other', source: 'transcript', time: null, sequence: 3, label: 'system' }),
      ],
    };
    const model = layoutTemporalScene(
      withTranscript,
      optionsFor(withTranscript, { selectedLaneId: 'A' }),
    );
    const a = sceneLane(model, 'A');
    expect(a.expanded).toBe(true);
    expect(a.height).toBe(112 + 22);
    expect(model.lanes.filter((l) => l.id !== 'A').every((l) => l.height === 22)).toBe(true);

    const undated = model.nodes.filter((n) => n.xBasis === 'sequence');
    expect(undated.map((n) => n.id)).toEqual(['msg:A:1', 'msg:A:2', 'msg:A:4']);
    for (let i = 1; i < undated.length; i += 1) {
      expect(undated[i]?.x).toBeGreaterThan(undated[i - 1]?.x ?? Infinity);
    }
    const gutterY = a.y + a.height / 2 - 14;
    expect(undated.every((n) => n.y === gutterY)).toBe(true);
    expect(undated[0]?.x).toBeCloseTo(a.x0 + (1 / 4) * (a.x1 - a.x0), 6);

    const dated = model.nodes.find((n) => n.id === 'msg:A:3');
    expect(dated).toMatchObject({ xBasis: 'time', y: a.y });
    expect(dated?.x).toBeCloseTo(timeToX(model.viewport, T0 + 1500), 6);

    const sequencePaths = model.paths.filter((p) => p.kind === 'sequence');
    expect(sequencePaths.map((p) => [p.fromId, p.toId])).toEqual([
      ['msg:A:1', 'msg:A:2'],
      ['msg:A:2', 'msg:A:4'],
    ]);
    expect(sequencePaths[0]).toMatchObject({ grade: 'exact', basis: 'recorded order' });
    expect(sequencePaths[0]?.controls).toEqual([
      undated[0]?.x,
      gutterY,
      undated[1]?.x,
      gutterY,
    ]);
    expect(model.counts.eventsFolded).toBe(0);

    // The same transcript is folded, not drawn, when the lane is not selected.
    const folded = layoutTemporalScene(withTranscript, optionsFor(withTranscript));
    expect(folded.counts.eventsFolded).toBe(4);
    expect(folded.nodes.some((n) => n.source === 'transcript')).toBe(false);
    expect(sceneLane(folded, 'A').expanded).toBe(false);

    // A sequence-based cursor sits on the emitted node.
    const cursor = layoutTemporalScene(
      withTranscript,
      optionsFor(withTranscript, {
        selectedLaneId: 'A',
        reveal: { time: null, laneId: 'A', sequence: 1 },
      }),
    );
    const second = cursor.nodes.find((n) => n.id === 'msg:A:2');
    expect(cursor.cursor).toEqual({ x: second?.x, laneId: 'A', xBasis: 'sequence' });
    expect(cursor.nodes.some((n) => n.id === 'msg:A:4')).toBe(false);
    expect(cursor.nodes.some((n) => n.id === 'msg:A:3')).toBe(false);
  });

  it('keeps hit regions from overlapping on a dense lane', () => {
    const proj = treeProjection();
    const model = layoutTemporalScene(proj, optionsFor(proj));
    const a = model.nodes.filter((n) => n.laneId === 'A').sort((l, r) => l.x - r.x);
    expect(a.map((n) => n.id)).toEqual(['start:A', 'spawn:B', 'end:A']);
    const gap = (a[1]?.x ?? 0) - (a[0]?.x ?? 0);
    expect(a[0]?.halfHit).toBeCloseTo(Math.min(22, gap / 2), 6);
    expect(model.nodes.find((n) => n.laneId === 'C')?.halfHit).toBe(22);
  });

  it.each([0, 1])('fits same-row hit regions into a %i-second gap at subpixel scale', (seconds) => {
    const proj = projection({
      lanes: [A],
      events: [
        event({ id: 'first', laneId: 'A', kind: 'message_user', time: T0 + 20, source: 'transcript' }),
        event({ id: 'second', laneId: 'A', kind: 'message_user', time: T0 + 20 + seconds, source: 'transcript', sequence: 1 }),
      ],
    });
    const model = layoutTemporalScene(proj, optionsFor(proj, {
      viewport: { width: 70, left: 10, right: 10, window: { start: T0, end: T0 + 100 } },
      selectedLaneId: 'A',
    }));
    const [first, second] = model.nodes;
    expect(first).toMatchObject({ id: 'first', x: 20 });
    expect(second).toMatchObject({ id: 'second', x: 20 + seconds / 2, y: first!.y });
    expect(model.nodes.map((node) => node.halfHit)).toEqual([seconds / 4, seconds / 4]);
  });

  it('applies focus-plus-context around the selected lane', () => {
    const proj = treeProjection();
    const model = layoutTemporalScene(proj, optionsFor(proj, { selectedLaneId: 'C' }));
    expect(model.lanes.map((l) => [l.id, l.focus])).toEqual([
      ['A', 'path'],
      ['B', 'path'],
      ['C', 'selected'],
      ['D', 'context'],
    ]);
    expect(model.nodes.find((n) => n.laneId === 'C')?.focus).toBe('selected');
    expect(model.nodes.find((n) => n.laneId === 'D')?.focus).toBe('context');
    const spawns = model.paths.filter((p) => p.kind === 'spawn');
    expect(spawns.map((p) => [p.toId, p.focus])).toEqual([
      ['B', 'path'],
      ['C', 'selected'],
    ]);
    // Collapsing B still marks the bundle standing for the selected lane's ancestor.
    const bundled = layoutTemporalScene(
      proj,
      optionsFor(proj, { selectedLaneId: 'C', branches: { collapsed: new Set(['B']), expanded: new Set() } }),
    );
    expect(sceneLane(bundled, 'B')).toMatchObject({ kind: 'bundle', focus: 'path' });
    expect(bundled.clusters[0]?.focus).toBe('path');

    const neutral = layoutTemporalScene(proj, optionsFor(proj));
    expect(neutral.lanes.every((l) => l.focus === 'neutral')).toBe(true);
    expect(neutral.paths.every((p) => p.focus === 'neutral')).toBe(true);
  });

  it('draws spawn relations as S-curves between the parent and child rows', () => {
    const proj = treeProjection();
    const model = layoutTemporalScene(proj, optionsFor(proj));
    const path = model.paths.find((p) => p.kind === 'spawn' && p.toId === 'B');
    const a = sceneLane(model, 'A');
    const b = sceneLane(model, 'B');
    const x = timeToX(model.viewport, T0 + 600);
    const k = Math.min(28, Math.max(8, Math.abs(b.y - a.y) * 0.35));
    expect(path?.controls).toEqual([x - k, a.y, x + k * 0.2, a.y, x - k * 0.2, b.y, x + k, b.y]);
    expect(path).toMatchObject({ fromId: 'A', grade: 'exact', basis: spawn(A, B).basis, weight: null });
  });

  it('leaves a fork from its spawning tool-call glyph and links a same-second edit to it', () => {
    const task = event({ id: 'msg:A:task', laneId: 'A', kind: 'tool_call', time: T0 + 540, source: 'transcript', label: 'Task' });
    const undatedTask = event({ id: 'msg:A:undated', laneId: 'A', kind: 'tool_call', time: null, sequence: 1, source: 'transcript', label: 'Task' });
    const edit = event({ id: 'edit:A:src/a.ts', laneId: 'A', kind: 'file_edit', time: T0 + 540.25, source: 'file_rollup', label: 'a.ts', linkedEventId: 'msg:A:task' });
    const proj = projection({
      lanes: [A, B, C],
      events: [...laneEvents(A, [edit]), task, undatedTask, ...laneEvents(B), ...laneEvents(C)],
      relations: [
        { ...spawn(A, B), time: T0 + 540, fromEventId: 'msg:A:task' },
        { ...spawn(A, C), time: null, fromEventId: 'msg:A:undated' },
      ],
    });
    const expanded = layoutTemporalScene(proj, optionsFor(proj, { selectedLaneId: 'A' }));
    const glyph = expanded.nodes.find((n) => n.id === 'msg:A:task');
    const undatedGlyph = expanded.nodes.find((n) => n.id === 'msg:A:undated');
    const b = sceneLane(expanded, 'B');
    const c = sceneLane(expanded, 'C');
    expect(glyph).toMatchObject({ x: timeToX(expanded.viewport, T0 + 540), xBasis: 'time' });
    const forks = new Map(expanded.paths.filter((p) => p.kind === 'spawn').map((p) => [p.toId, p.controls]));
    const kOf = (y0: number, y1: number) => Math.min(28, Math.max(8, Math.abs(y1 - y0) * 0.35));
    const kb = kOf(glyph!.y, b.y);
    expect(forks.get('B')).toEqual([glyph!.x - kb, glyph!.y, glyph!.x + kb * 0.2, glyph!.y, glyph!.x - kb * 0.2, b.y, glyph!.x + kb, b.y]);
    // An undated tool call still anchors the fork, in the recorded-order gutter.
    expect(undatedGlyph?.xBasis).toBe('sequence');
    expect(forks.get('C')?.slice(0, 2)).toEqual([undatedGlyph!.x - kOf(undatedGlyph!.y, c.y), undatedGlyph!.y]);
    const editNode = expanded.nodes.find((n) => n.id === 'edit:A:src/a.ts');
    expect(expanded.paths.find((p) => p.kind === 'edit_link')).toMatchObject({
      fromId: 'edit:A:src/a.ts',
      toId: 'msg:A:task',
      grade: 'exact',
      controls: [editNode!.x, editNode!.y, glyph!.x, glyph!.y],
    });

    // Folded transcript: the dated fork falls back to its recorded time on the
    // parent row, the undated one has no x at all, and the edit links nothing.
    const folded = layoutTemporalScene(proj, optionsFor(proj));
    const a = sceneLane(folded, 'A');
    const x = timeToX(folded.viewport, T0 + 540);
    expect(folded.paths.filter((p) => p.kind === 'spawn').map((p) => [p.toId, p.controls[0], p.controls[1]])).toEqual([
      ['B', x - kOf(a.y, sceneLane(folded, 'B').y), a.y],
    ]);
    expect(folded.paths.some((p) => p.kind === 'edit_link')).toBe(false);
  });

  it('has no cursor without a reveal boundary', () => {
    const proj = treeProjection();
    expect(layoutTemporalScene(proj, optionsFor(proj)).cursor).toBeNull();
    const absent = layoutTemporalScene(
      proj,
      optionsFor(proj, { reveal: { time: T0 + 10, laneId: 'A', sequence: 99 } }),
    );
    expect(absent.cursor).toBeNull();
  });

  it('lays out an empty projection without throwing', () => {
    const proj = projection({ lanes: [] });
    const model = layoutTemporalScene(proj, optionsFor(proj));
    expect(model.lanes).toEqual([]);
    expect(model.height).toBe(RULER_HEIGHT + 16);
    expect(model.counts.lanesTotal).toBe(0);
  });
});
