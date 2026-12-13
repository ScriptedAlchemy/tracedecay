import { Group, Mesh } from 'three';
import { expect, it } from 'vitest';
import type { Actor, FileObservation, ToolObservation } from '../model.ts';
import { occupations, recordedPose, type RecordedActivity } from './activity.ts';
import { reconstruct, retained, timeline } from './playback.ts';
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

function resident(id: string, evidence: Pick<Actor, 'files' | 'tools'>): Resident {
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

it('reconstructs the recorded prefix, including edits to an earlier checkout', () => {
  const rejected = { ...edit, id: 'rejected', at: later, path: 'api/rejected.ts', status: 'failed' };
  const nextTool = { ...result, id: 'future', at: later, kind: 'file_search' as const };
  const lead = resident('lead', { files: [rejected, edit], tools: [result, nextTool] });
  const worker = resident('worker', { tools: [{ ...nextTool, kind: 'message' }] });
  const streets = [[lead, worker]];
  const moments = timeline(streets.flat());
  expect(moments.map((moment) => [moment.time, moment.records.length])).toEqual([
    [Date.parse(at), 2],
    [Date.parse(later), 3],
  ]);
  const start = reconstruct(streets, moments, 0).flat();
  expect(start.map((row) => row.actor.id)).toEqual(['lead']);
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
  expect(editing.actor.files).toEqual([edit, rejected]);
  expect(editing.home.paths).toEqual(new Set([edit.path]));
  expect(occupations(editing)).toEqual(['file_change', 'file_search']);
  expect(occupations(messaging)).toEqual(['message']);
});

it('keeps retained observations pinned across appends and rejects actor or tool corrections', () => {
  const capture = (tools: readonly ToolObservation[], actor = 'lead') => timeline([resident(actor, { tools })]);
  const pinned = capture([result]);
  expect(retained(pinned, capture([{ ...result, at: later, id: 'next' }, result]))).toBe(true);
  expect(retained(pinned, capture([{ ...result, exitCode: 1 }]))).toBe(false);
  expect(retained(pinned, capture([{ ...result, checkoutId: 'after' }]))).toBe(false);
  expect(retained(pinned, capture([result], 'worker'))).toBe(false);
  expect(retained(pinned, capture([]))).toBe(false);
});

it('moves residents from home to distinct furnished stations and poses there without motion', () => {
  const activities: RecordedActivity[] = ['file_change', 'command', 'test', 'file_search', 'web_search', 'message'];
  for (const direction of [-1, 1]) {
    const lot = new Group();
    yard(lot, 10, 'unknown', [], direction, activities);
    const furniture = new Set<Group>();
    for (const activity of activities) {
      const start = recordedPose(activity, direction, 0);
      const travel = recordedPose(activity, direction, 0.4);
      const end = recordedPose(activity, direction, 1);
      expect(start.busy).toBe(false);
      expect(travel.step).not.toBe(0);
      expect([travel.x, travel.z]).not.toEqual([start.x, start.z]);
      expect([travel.x, travel.z]).not.toEqual([end.x, end.z]);
      expect(end.busy).toBe(true);
      expect(recordedPose(activity, direction, null)).toEqual(end);
      const station = lot.children.find((item): item is Group =>
        item instanceof Group && Math.abs(item.position.x - end.x) < 0.01 &&
        item.position.z < end.z && end.z - item.position.z < 1.1,
      );
      expect(station).toBeDefined();
      let meshes = 0;
      station!.traverse((item) => { if (item instanceof Mesh) meshes++; });
      expect(meshes).toBeGreaterThan(3);
      furniture.add(station!);
    }
    expect(furniture.size).toBe(activities.length);
  }
});
