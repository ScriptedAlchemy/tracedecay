import { Group, Mesh, Scene, Vector3 } from 'three';
import { expect, it } from 'vitest';
import type { Actor, FileObservation, ToolObservation } from '../model.ts';
import { occupations, stations, type RecordedActivity } from './activity.ts';
import { parcels } from './parcels.ts';
import { pauseReplay, playReplay, reconstruct, replayFrame, retained, timeline } from './playback.ts';
import { replayAddress } from './replayAddresses.testHelper.ts';
import { replayMotion } from './replayMotion.ts';
import type { Resident } from './residents.ts';
import { yard } from './workshops.ts';

const at = '2026-12-08T11:00:00Z';
const later = '2026-12-08T11:01:00Z';
const edit: FileObservation = {
  id: 'edit', kind: 'file_change', at, checkoutId: 'before', path: 'ui/screen.tsx', status: 'completed',
};
const result: ToolObservation = {
  id: 'check', kind: 'test', at, checkoutId: 'before', status: 'completed', exitCode: 0,
};

function resident(id: string, evidence: Pick<Actor, 'files' | 'tools' | 'threadId'>): Resident {
  return {
    actor: {
      id, name: id, provider: 'codex', parentId: 'lead', link: 'linked',
      status: 'running', startedAt: null, endedAt: null,
      checkout: { id: 'after', name: 'Current checkout', branch: 'current-only' },
      work: [{ kind: 'issue', id: 'issue', scope: 'repository', key: '#7', title: 'Live issue' }],
      ...evidence,
    },
    place: 0,
    active: [{ id: 'live', actorId: id, kind: 'command', label: 'Live command', status: 'running' }],
    requests: 1,
  };
}

it('never dispatches an existing delegate again when a playing replay returns to live', () => {
  const lead = resident('lead', { files: [edit] });
  const worker = resident('worker', { tools: [{ ...result, at: later }] });
  const live = [lead, worker];
  const recorded = reconstruct([live], timeline(live), 0).flat();
  const positions = new Map([['lead', new Vector3()], ['worker', new Vector3(8, 0, 0)]]);
  const scene = new Scene();
  const post = parcels(scene);
  post.update(live, positions, 0, false);
  post.update(recorded, positions, 1, true);
  post.update(recorded, positions, 1, false);
  expect(post.update(live, positions, 2, false)).toBe(false);
  expect(scene.children).toHaveLength(0);
  post.update([lead], positions, 3, false);
  expect(post.update(live, positions, 4, false)).toBe(true);
  expect(scene.children).toHaveLength(1);
  post.update(recorded, positions, 4, true);
  expect(scene.children).toHaveLength(0);
});

it('reconstructs the recorded prefix, including edits to an earlier checkout', () => {
  const rejected = { ...edit, id: 'rejected', at: later, path: 'api/rejected.ts', status: 'failed' };
  const nextTool = { ...result, id: 'future', at: later, kind: 'file_search' as const };
  const lead = resident('lead', { threadId: 'owner', files: [rejected, edit], tools: [result, nextTool] });
  const worker = resident('worker', { tools: [{ ...nextTool, kind: 'message' }] });
  const streets = [[lead, worker]];
  const moments = timeline(streets.flat());
  expect(moments.map((moment) => [moment.time, moment.records.length])).toEqual([
    [Date.parse(at), 2],
    [Date.parse(later), 3],
  ]);
  const start = reconstruct(streets, moments, 0).flat();
  expect(start.map((row) => row.actor.id)).toEqual(['lead']);
  expect(start[0]!.actor.threadId).toBe('owner');
  expect(start[0]!.actor).toMatchObject({
    files: [edit], tools: [result], status: null, parentId: null, checkout: { id: 'before', branch: null },
  });
  expect(start[0]!.actor).not.toHaveProperty('work');
  expect(start[0]).toMatchObject({ active: [], requests: 0 });
  expect(start[0]!.home.paths).toEqual(new Set([edit.path]));
  expect(occupations(start[0]!)).toEqual(['file_change', 'test']);

  const end = reconstruct(streets, moments, 1).flat();
  const editing = end.find((row) => row.actor.id === 'lead')!;
  const messaging = end.find((row) => row.actor.id === 'worker')!;
  expect(messaging.actor.threadId).toBeUndefined();
  expect(editing.actor.files).toEqual([edit, rejected]);
  expect(editing.home.paths).toEqual(new Set([edit.path]));
  expect(occupations(editing)).toEqual(['file_change', 'file_search']);
  expect(occupations(messaging)).toEqual(['message']);
});

it('keeps an idle resident on the same lot and place when a neighbor edits in a new area', () => {
  const peer = resident('peer', { tools: [{ ...result, id: 'peer-check' }] });
  const prefix = [[resident('editor', { tools: [result] }), peer]];
  const change = { ...edit, at: later };
  const live = [[resident('editor', { tools: [result], files: [change] }), peer]];
  const moments = timeline(live.flat());
  const seek = (index: number) => reconstruct(live, moments, index).flat();

  const moved = seek(1);
  const start = seek(0);
  expect(start).toEqual(reconstruct(prefix, timeline(prefix.flat()), 0).flat());
  const { lot, place, district } = start.find((row) => row.actor.id === 'peer')!;
  expect(start.find((row) => row.actor.id === 'editor')).toMatchObject({
    lot, district, place: 0, actor: { files: [] },
  });
  expect(place).toBe(1);
  expect(moved.find((row) => row.actor.id === 'peer')).toMatchObject({
    lot, place, district, recorded: [],
  });
  const editor = moved.find((row) => row.actor.id === 'editor')!;
  expect(editor.home.area).toBe('ui');
  expect(editor.lot).not.toBe(lot);
  expect(editor.district).not.toBe(district);
  const reordered = [[resident('unrecorded', {}), { ...peer, lot: 8, place: 3 }, live[0]![0]!]];
  expect(reconstruct(reordered, moments, 1).flat()).toEqual(moved);
  expect(seek(1)).toEqual(moved);
});

const original = { ...edit, checkoutId: 'main', path: 'packages/web/theme.ts' };
const renamed = {
  ...original, id: 'move', at: later, action: 'rename',
  path: 'packages/shared/theme.ts', previousPath: original.path,
};
const desktop = {
  ...edit, id: 'desktop', at: '2026-12-08T11:02:00Z', checkoutId: 'linked', path: 'packages/desktop/ui.ts',
};

it('keeps workshop reservations across later arrivals and checkout round trips', () => {
  const leave = { ...result, id: 'leave', at: '2026-12-08T11:03:00Z', checkoutId: desktop.checkoutId };
  const back = { ...result, id: 'back', at: '2026-12-08T11:04:00Z' };
  const live = [[
    resident('editor', { tools: [result, leave, back], files: [{ ...edit, at: later }] }),
    resident('newcomer', { files: [desktop] }),
  ]];
  const moments = timeline(live.flat());
  const address = (index: number, id: string) => {
    const { lot, place } = reconstruct(live, moments, index).flat().find((row) => row.actor.id === id)!;
    return { lot, place };
  };
  const workshop = address(1, 'editor');
  const neighbor = address(2, 'newcomer');
  expect(address(2, 'editor')).toEqual(workshop);
  expect(address(3, 'editor')).not.toEqual(workshop);
  expect(address(3, 'newcomer')).toEqual(neighbor);
  expect(address(4, 'editor')).toEqual(workshop);
  expect(address(4, 'newcomer')).toEqual(neighbor);
});

it.each([
  ['rename', renamed, renamed.path],
  ['deletion', { ...original, id: renamed.id, at: renamed.at, action: 'delete' }, null],
])('retains a %s on its recorded checkout after the actor switches worktrees', (_action, move, path) => {
  const linkedEdit = { ...original, checkoutId: desktop.checkoutId };
  const live = [[
    resident('owner', { files: [original] }),
    resident('mover', { files: [desktop, move] }),
    resident('peer', { files: [linkedEdit] }),
  ]];
  const moments = timeline(live.flat());
  const seek = (index: number) => {
    const frame = replayFrame(moments, index);
    return reconstruct(live, frame.moments, frame.index).flat();
  };
  const start = seek(0);
  const moved = seek(1);
  const switched = seek(2);
  expect(start.map(({ actor }) => actor.id)).toEqual(['owner', 'peer']);
  expect(start.find(({ actor }) => actor.id === 'owner')?.home.paths).toEqual(new Set([original.path]));
  expect(moved.find(({ actor }) => actor.id === 'owner')?.home.resolved.get(original)).toBe(path);
  expect(moved.find(({ actor }) => actor.id === 'mover')?.actor.files).toEqual([move]);

  expect(switched.map(({ actor }) => actor.id).sort()).toEqual(['mover', 'owner', 'peer']);
  const owner = switched.find(({ actor }) => actor.id === 'owner')!;
  expect(owner.actor.files).toEqual([original]);
  expect(owner.home.paths).toEqual(new Set(path === null ? [] : [path]));
  expect(owner.home.resolved.get(original)).toBe(path);
  expect(switched.find(({ actor }) => actor.id === 'peer')?.home.paths).toEqual(new Set([linkedEdit.path]));
  expect(switched.find(({ actor }) => actor.id === 'mover')).toMatchObject({
    actor: { checkout: { id: desktop.checkoutId, branch: null }, files: [move, desktop] },
    home: { area: 'packages/desktop', paths: new Set([desktop.path]) },
  });
  expect(seek(0)).toEqual(start);
  expect(seek(1)).toEqual(moved);
  expect(seek(2)).toEqual(switched);
});

it('keeps recorded moves when the mover has ambiguous checkout evidence', () => {
  const nullEdit = { ...original, checkoutId: null };
  const nullMove = { ...renamed, checkoutId: null, path: 'packages/unknown/theme.ts' };
  const linkEvidence = { ...result, at: later, checkoutId: desktop.checkoutId };
  const live = [[
    resident('owner', { files: [original] }),
    resident('mover', { files: [renamed], tools: [linkEvidence] }),
    resident('unknown', { files: [nullEdit, nullMove] }),
  ]];
  const moments = timeline(live.flat());
  const frame = reconstruct(live, moments, 1).flat();
  expect(frame.find(({ actor }) => actor.id === 'owner')?.home.paths).toEqual(new Set([renamed.path]));
  const mover = frame.find(({ actor }) => actor.id === 'mover')!;
  expect(mover.actor).not.toHaveProperty('checkout');
  expect(mover.actor.files).toEqual([renamed]);
  expect(mover.home.paths).toEqual(new Set());
  const unknown = frame.find(({ actor }) => actor.id === 'unknown')!;
  expect(unknown.actor).toMatchObject({ link: 'root', parentId: null });
  expect(unknown.actor).not.toHaveProperty('checkout');
  expect(unknown.home.paths).toEqual(new Set([nullMove.path]));
});

it('applies a correction to an earlier checkout only at its recorded time', () => {
  const correction = { ...renamed, at: '2026-12-08T11:03:00Z', status: 'failed' };
  const live = [[
    resident('owner', { files: [original] }),
    resident('mover', { files: [renamed, desktop, correction] }),
  ]];
  const moments = timeline(live.flat());
  const atFrame = (index: number) => reconstruct(live, moments, index).flat();
  const owner = (index: number) => atFrame(index).find(({ actor }) => actor.id === 'owner')!;
  expect(owner(1).home.paths).toEqual(new Set([renamed.path]));
  expect(owner(2).home.paths).toEqual(new Set([renamed.path]));
  const corrected = atFrame(3);
  expect(corrected.find(({ actor }) => actor.id === 'owner')?.home.paths).toEqual(new Set([original.path]));
  expect(corrected.find(({ actor }) => actor.id === 'mover')?.actor.files).toEqual([desktop, correction]);
  expect(owner(2).home.paths).toEqual(new Set([renamed.path]));
});

it('keeps retained observations pinned across appends and rejects actor or tool corrections', () => {
  const capture = (tools: readonly ToolObservation[], actor = 'lead') => timeline([resident(actor, { tools })]);
  const pinned = capture([result]);
  expect(retained(pinned, capture([{ ...result, at: later, id: 'next' }, result]))).toBe(true);
  expect(retained(pinned, capture([{ ...result, exitCode: 1 }]))).toBe(false);
  expect(retained(pinned, capture([{ ...result, checkoutId: 'after' }]))).toBe(false);
  expect(retained(pinned, capture([{ ...result, provider: 'claude' }]))).toBe(false);
  expect(retained(pinned, capture([{ ...result, provider: null }]))).toBe(false);
  expect(retained(pinned, capture([result], 'worker'))).toBe(false);
  expect(retained(pinned, capture([]))).toBe(false);
});

it('keeps replay bound to the captured scope even when actor, thread and observation IDs collide', () => {
  const rows = [resident('lead', { files: [edit], threadId: 'worker' })];
  expect(retained(timeline(rows, 'first'), timeline(rows, 'second'))).toBe(false);
  expect(retained(timeline(rows, 'first'), timeline(rows, 'first'))).toBe(true);
});

it('stops replay when a recorded file target is changed or withdrawn, but tolerates search result reordering', () => {
  const search = { ...result, kind: 'file_search' as const };
  const capture = (paths?: string[], kind: 'search' | 'read' = 'search') =>
    timeline([resident('lead', { tools: [{ ...search, ...(paths && { fileAccess: { kind, paths } }) }] })]);
  const pinned = capture(['a.ts', 'b.ts']);
  expect(retained(pinned, capture(['b.ts', 'a.ts']))).toBe(true);
  expect(retained(pinned, capture(['a.ts', 'c.ts']))).toBe(false);
  expect(retained(pinned, capture())).toBe(false);
  expect(retained(capture(['a.ts']), capture(['a.ts'], 'read'))).toBe(false);
});

it('invalidates a pinned replay when a newly observed correction falls inside it', () => {
  const end = { ...result, id: 'next', at: later };
  const captured = timeline([resident('lead', { tools: [result, end] })]);
  const corrected = { ...result, at: '2026-12-08T11:00:30Z', status: 'failed' as const, exitCode: 1 };
  const earlier = timeline([resident('lead', { tools: [result] })]);
  const updated = timeline([resident('lead', { tools: [result, corrected, end] })]);
  expect(retained(earlier, updated)).toBe(true);
  expect(retained(captured, updated)).toBe(false);
});

it('groups equal instants in observation order and shows each record once', () => {
  const first = { ...edit, id: 'z-first' };
  const second = { ...edit, id: 'a-second', at: '2026-12-08T03:00:00-08:00', path: 'ui/other.tsx' };
  const third = { ...edit, id: 'third', at: later };
  const search = { ...result, id: 'read', kind: 'file_search' as const };
  const worker = resident('worker', { tools: [result] });
  const moments = timeline([
    resident('lead', { files: [third, first, second, first], tools: [search, result, search] }),
    worker,
  ]);
  expect(moments).toMatchObject([
    { time: Date.parse(at), records: [
      { actor: 'lead', kind: 'file', file: first },
      { actor: 'lead', kind: 'file', file: second },
      { actor: 'lead', kind: 'tool', tool: search },
      { actor: 'lead', kind: 'tool', tool: result },
      { actor: 'worker', kind: 'tool', tool: result },
    ] },
    { time: Date.parse(later), records: [{ actor: 'lead', kind: 'file', file: third }] },
  ]);
});

it('shows corrected file and tool outcomes only from the correction onward', () => {
  const between = '2026-12-08T11:00:10Z';
  const rejected = { ...edit, at: later, status: 'failed' };
  const sibling = { ...edit, path: 'ui/other.tsx', at: between };
  const failure = { ...result, status: 'failed' as const, exitCode: 2 };
  const corrected = { ...result, at: later };
  const search = { ...result, id: 'read', at: between, kind: 'file_search' as const };
  const after = { ...search, id: 'read-again', at: '2026-12-08T11:02:00Z' };
  const live = [[resident('lead', { files: [rejected, sibling, edit], tools: [after, corrected, search, failure] })]];
  const moments = timeline(live.flat());
  expect(moments.map((moment) => moment.time)).toEqual([at, between, later, after.at].map(Date.parse));

  const start = reconstruct(live, moments, 0).flat()[0]!;
  expect(start.actor.files).toEqual([edit]);
  expect(start.actor.tools).toEqual([failure]);
  expect(start.home?.paths).toEqual(new Set([edit.path]));

  const preCorrection = reconstruct(live, moments, 1).flat()[0]!;
  expect(preCorrection.actor.files).toEqual([edit, sibling]);
  expect(preCorrection.actor.tools).toEqual([failure, search]);

  const correction = reconstruct(live, moments, 2).flat()[0]!;
  expect.soft(correction.actor.files).toEqual([sibling, rejected]);
  expect.soft(correction.actor.tools).toEqual([search, corrected]);
  expect(correction.home?.paths).toEqual(new Set([sibling.path]));
  expect(occupations(correction)).toEqual(['file_change', 'test']);

  const end = reconstruct(live, moments, 3).flat()[0]!;
  expect(end.actor.files).toEqual([sibling, rejected]);
  expect(end.actor.tools).toEqual([search, corrected, after]);
  expect(occupations(end)).toEqual(['file_search']);
  expect(reconstruct(live, moments, 0).flat()[0]).toEqual(start);
});

it('shows one corrected outcome when versions share a timestamp', () => {
  const failed = { ...result, exitCode: 1, status: 'failed' as const };
  const rejected = { ...edit, status: 'failed' };
  const corrected = { ...result, kind: 'command' as const };
  const before = timeline([resident('lead', { files: [edit], tools: [failed] })]);
  const live = [[resident('lead', { files: [edit, rejected], tools: [failed, corrected] })]];
  const moments = timeline(live.flat());
  expect(retained(before, moments)).toBe(false);
  expect(moments[0]?.records).toMatchObject([
    { actor: 'lead', kind: 'file', file: rejected },
    { actor: 'lead', kind: 'tool', tool: corrected },
  ]);
  const row = reconstruct(live, moments, 0).flat()[0]!;
  expect(row.home?.paths).toEqual(new Set());
  expect(occupations(row)).toEqual(['file_change', 'command']);
});

it('switches workshops, keeps failures at their recorded steps and rewinds to fresh evidence', () => {
  const read = { ...result, id: 'read', at: '2026-12-08T11:00:01Z', kind: 'file_search' as const };
  const build = { ...result, id: 'build', at: '2026-12-08T11:00:02Z', kind: 'command' as const,
    status: 'failed' as const, exitCode: 101 };
  const rejected = { ...edit, id: 'rejected', at: later, path: 'ui/rejected.tsx', status: 'failed' };
  const accepted = { ...edit, id: 'accepted', at: '2026-12-08T11:02:00Z', path: 'ui/accepted.tsx' };
  const live = [[resident('lead', { files: [edit, rejected, accepted], tools: [read, build] })]];
  const moments = timeline(live.flat());
  const frames = moments.map((_, index) => reconstruct(live, moments, index).flat()[0]!);
  expect(frames.map(occupations)).toEqual([
    ['file_change'], ['file_search'], ['command'], ['file_change'], ['file_change'],
  ]);
  expect(moments.map((moment) => moment.records.map((record) => record.kind === 'file' ? record.file : record.tool)))
    .toEqual([[edit], [read], [build], [rejected], [accepted]]);
  expect(frames.map((row) => row.actor.files)).toEqual([
    [edit], [edit], [edit], [edit, rejected], [edit, rejected, accepted],
  ]);
  expect(frames.map((row) => row.actor.tools)).toEqual([[], [read], [read, build], [read, build], [read, build]]);
  expect(frames[4]!.home?.paths).toEqual(new Set([edit.path, accepted.path]));
  expect(frames[0]).toMatchObject({ actor: { status: null, checkout: { id: 'before' } }, active: [], requests: 0 });
  expect(live[0]![0]).toMatchObject({ actor: { status: 'running', checkout: { id: 'after' } }, requests: 1 });
  expect(reconstruct(live, moments, -1)).toEqual([]);
  expect(reconstruct(live, moments, -2)).toEqual([]);
  expect(reconstruct(live, moments, NaN)).toEqual([]);

  const earlier = [[resident('lead', { files: [edit], tools: [read] })]];
  const sought = replayFrame(replayFrame(moments, 4).moments, 1);
  expect(reconstruct(live, sought.moments, sought.index)).toEqual(reconstruct(earlier, timeline(earlier.flat()), 1));
});

it.each([
  [-20, 0], [-Infinity, 0], [NaN, 0], [0.5, 0], [20, 1], [Infinity, 1],
])('clamps seek %s to playable frame %s', (requested, index) => {
  const live = [[resident('lead', { files: [edit], tools: [{ ...result, at: later }] })]];
  const moments = timeline(live.flat());
  const frame = replayFrame(moments, requested);
  expect(frame.index).toBe(index);
  expect(frame.moments[frame.index]?.time).toBe(Date.parse(index === 0 ? at : later));
  expect(frame.clock).toEqual({ state: 'paused', remaining: index === 0 ? 4800 : 2400 });
});

it('preserves the last activity when reconstruction seeks past the end', () => {
  const live = [[resident('lead', { files: [edit], tools: [{ ...result, at: later }] })]];
  const moments = timeline(live.flat());
  const end = reconstruct(live, moments, 1);
  expect(occupations(end.flat()[0]!)).toEqual(['test']);
  expect(reconstruct(live, moments, Infinity)).toEqual(end);
});

it('leaves an empty replay stopped and can play a single recorded event', () => {
  const empty = replayFrame([], 0);
  expect(empty.moments[empty.index]).toBeUndefined();
  expect(playReplay(empty).clock).toEqual({ state: 'finished' });
  expect(reconstruct([[resident('lead', {})]], [], Infinity)).toEqual([]);

  const moments = timeline([resident('lead', { files: [edit] })]);
  const frame = replayFrame(moments, Infinity);
  expect(frame.index).toBe(0);
  expect(frame.clock).toEqual({ state: 'paused', remaining: 2400 });
  const playing = playReplay(frame);
  expect(playing.clock.state).toBe('playing');
  expect(pauseReplay(playing).clock).toMatchObject({ state: 'paused' });
});

it('moves residents from home to distinct furnished stations and poses there without motion', () => {
  const activities: RecordedActivity[] = ['file_change', 'command', 'test', 'file_search', 'web_search', 'message'];
  for (const place of [0, 1]) {
    const row = { ...resident('lead', {}), place };
    const { at, house, direction } = replayAddress(row);
    const lot = new Group();
    yard(lot, 10, 'unknown', [], direction, activities);
    const furniture = new Set<Group>();
    for (const activity of activities) {
      const parcel = { id: row.actor.id, at, house, direction, tasks: [activity, ...activities.filter((kind) => kind !== activity)] };
      const motion = replayMotion();
      motion.frame([parcel]);
      const start = motion.pose(parcel.id, 0);
      const travel = motion.pose(parcel.id, 0.4);
      const end = motion.pose(parcel.id, 1);
      expect(start).toMatchObject({ x: at.x, z: at.z });
      expect(start.busy).toBe(false);
      expect(travel.step).not.toBe(0);
      expect([travel.x, travel.z]).not.toEqual([start.x, start.z]);
      expect([travel.x, travel.z]).not.toEqual([end.x, end.z]);
      expect(end).toMatchObject({ busy: true, step: 0 });
      motion.frame([parcel], true);
      expect(motion.pose(parcel.id, 1)).toEqual(end);
      const { x, z } = stations[activity];
      const station = lot.children.find((item): item is Group =>
        item instanceof Group && item.position.x === direction * x && item.position.z === z,
      );
      expect(station).toBeDefined();
      const approachX = (activity === 'test' ? -1.06 : 0) * direction;
      expect(end.x - house.x - station!.position.x).toBeCloseTo(approachX, 12);
      expect(end.z - house.z - station!.position.z).toBeCloseTo(1.01, 12);
      expect(end.turn).toBe(approachX ? Math.atan2(-approachX, -1.01) : Math.PI);
      let meshes = 0;
      station!.traverse((item) => { if (item instanceof Mesh) meshes++; });
      expect(meshes).toBeGreaterThan(3);
      furniture.add(station!);
    }
    expect(furniture.size).toBe(activities.length);
  }
});
