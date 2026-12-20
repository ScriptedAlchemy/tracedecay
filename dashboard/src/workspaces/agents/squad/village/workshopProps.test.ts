import { Group, Mesh, type Object3D } from 'three';
import { expect, it } from 'vitest';
import type { FileObservation, ToolObservation } from '../model.ts';
import { occupations, outcomesAt, outcomeOf, setback, stations, type RecordedActivity } from './activity.ts';
import { reconstruct, timeline } from './playback.ts';
import { replayMotion } from './replayMotion.ts';
import type { Resident } from './residents.ts';
import { yard } from './workshops.ts';

const kinds: RecordedActivity[] = ['file_change', 'command', 'test', 'file_search', 'web_search', 'message'];
// What a visitor can see: every shape with its paint, placement, turn and size.
function shapes(root: Object3D) {
  root.updateWorldMatrix(true, true);
  const inverse = root.matrixWorld.clone().invert();
  const out: string[] = [];
  root.traverse((part) => {
    if (!(part instanceof Mesh)) return;
    const local = inverse.clone().multiply(part.matrixWorld);
    const place = part.position.clone().applyMatrix4(local);
    const turn = part.quaternion.clone().setFromRotationMatrix(local);
    out.push(
      [
        part.geometry.type,
        part.userData.tint ?? '#ffffff',
        ...place.toArray(),
        ...turn.toArray(),
        ...part.scale.toArray(),
      ]
        .map((n) => (typeof n === 'number' ? n.toFixed(2) : n))
        .join('|'),
    );
  });
  return out.sort();
}

// The seal sits at one fixed spot on every bench. It is found by shape and place,
// never by paint: brass fittings appear on several other props.
const sealX = 0.38;
const sealY = 0.83;
function seals(root: Object3D | undefined) {
  const found: ('delivered' | 'setback')[] = [];
  root?.traverse((part) => {
    if (!(part instanceof Group)) return;
    if (part.position.x !== sealX || part.position.y !== sealY) return;
    for (const child of part.children) {
      if (!(child instanceof Mesh)) continue;
      if (child.geometry.type === 'CylinderGeometry') found.push('delivered');
      else if (child.geometry.type === 'BoxGeometry') found.push('setback');
    }
  });
  return found.sort();
}

function station(lot: Group, kind: RecordedActivity, side = 1) {
  const { x, z } = stations[kind];
  return lot.children.find(
    (item): item is Group =>
      item instanceof Group && Math.abs(item.position.x - side * x) < 1e-6 && Math.abs(item.position.z - z) < 1e-6,
  );
}

function paints(root: Object3D | undefined) {
  const set = new Set<string>();
  root?.traverse((part) => {
    if (part instanceof Mesh) set.add(part.userData.tint ?? '#ffffff');
  });
  return set;
}

function markAt(lot: Group, kind: RecordedActivity) {
  const found = new Set(seals(station(lot, kind)));
  return found.size ? [...found].join('+') : 'none';
}

it.each(kinds)('furnishes a recorded %s with its own prop', (kind) => {
  const lot = new Group();
  yard(lot, 10, 'unknown', [], 1, [kind]);
  expect(shapes(station(lot, kind)!).length).toBeGreaterThan(0);
});

it('keeps every recorded operation kind visually distinct', () => {
  const seen = new Set<string>();
  for (const kind of kinds) {
    const lot = new Group();
    yard(lot, 10, 'unknown', [], 1, [kind]);
    seen.add(shapes(station(lot, kind)!).join('\n'));
  }
  expect(seen.size).toBe(kinds.length);
});

it('does not draw a live command as an edit', () => {
  const live = (activity: RecordedActivity | 'work') => {
    const lot = new Group();
    yard(lot, 10, activity, [], 1);
    return lot;
  };
  expect(shapes(live('command'))).not.toEqual(shapes(live('file_change')));
  expect(shapes(live('command'))).not.toEqual(shapes(live('work')));
  expect(paints(live('command'))).toContain('#4ba99a');
  expect(paints(live('file_change'))).not.toContain('#4ba99a');
  expect(paints(live('work'))).not.toContain('#4ba99a');
});

it('marks a recorded result without inventing one', () => {
  const marksFor = (outcomes?: Parameters<typeof yard>[6]) => {
    const lot = new Group();
    yard(lot, 10, 'unknown', [], 1, ['test'], outcomes);
    return markAt(lot, 'test');
  };
  expect(marksFor()).toBe('none');
  expect(marksFor({})).toBe('none');
  expect(marksFor({ test: 'completed' })).toBe('delivered');
  expect(marksFor({ test: 'failed' })).toBe('setback');
  expect(marksFor({ test: 'stopped' })).toBe('setback');
  expect(marksFor({ command: 'failed' })).toBe('none');
});

it('reads the outcome of each record from its status and exit code', () => {
  expect(outcomeOf({ status: 'completed' })).toBe('completed');
  expect(outcomeOf({ status: 'completed', exitCode: 0 })).toBe('completed');
  expect(outcomeOf({ status: 'completed', exitCode: 1 })).toBe('failed');
  expect(outcomeOf({ status: 'failed' })).toBe('failed');
  expect(outcomeOf({ status: 'cancelled' })).toBe('stopped');
  expect(outcomeOf({ status: 'interrupted' })).toBe('stopped');
  expect(outcomeOf({ status: 'running' })).toBeUndefined();
});

const base = Date.UTC(2026, 11, 12, 22, 17, 26);
const at = (second: number) => new Date(base + second * 1000).toISOString();
const file = (id: string, second: number, status: string): FileObservation => ({
  id, kind: 'file_change', at: at(second), checkoutId: null, path: 'crates/x/tests.rs', status,
});
const tool = (
  id: string,
  second: number,
  kind: ToolObservation['kind'],
  status: ToolObservation['status'],
  exitCode?: number,
): ToolObservation => ({ id, at: at(second), kind, status, checkoutId: null, ...(exitCode !== undefined && { exitCode }) });
function resident(id: string, evidence: Pick<Resident['actor'], 'files' | 'tools'>): Resident {
  return {
    actor: {
      id, name: id, provider: 'codex', parentId: null, link: 'root', status: 'running', startedAt: null, endedAt: null,
      ...evidence,
    },
    place: 0, active: [], requests: 0,
  };
}

it('follows a recorded session and shows the result at each step', () => {
  const lead = resident('lead', {
    files: [file('edit', 0, 'completed'), file('rejected', 20, 'failed'), file('fix', 60, 'completed')],
    tools: [
      tool('read', 10, 'file_search', 'completed', 0),
      tool('fmt', 30, 'command', 'completed', 0),
      tool('build', 40, 'test', 'failed', 1),
      tool('run', 50, 'test', 'interrupted'),
      tool('check', 70, 'command', 'completed', 2),
    ],
  });
  const worker = resident('worker', { files: [], tools: [tool('peek', 15, 'web_search', 'completed', 0)] });
  const streets = [[lead, worker]];
  const moments = timeline(streets.flat());
  const motion = replayMotion();
  const parcel = { id: 'lead', house: { x: 0, z: 0 }, at: { x: -0.94, z: 3.7 }, direction: 1 };
  const frames = moments.map((moment, index) => {
    const row = reconstruct(streets, moments, index).flat().find((r) => r.actor.id === 'lead')!;
    const outcomes = outcomesAt('lead', moment.records);
    const lot = new Group();
    yard(lot, 3, 'unknown', [], 1, row.recorded, outcomes);
    motion.frame([{ ...parcel, ...(row.recorded && { tasks: row.recorded }) }], true);
    const kind = row.recorded?.[0];
    const state = motion.pose(parcel.id, 0);
    return {
      second: (moment.time - base) / 1000,
      tasks: occupations(row),
      stations: kinds.filter((kind) => station(lot, kind)),
      marks: kinds.flatMap((kind) => {
        const mark = markAt(lot, kind);
        return mark !== 'none' ? [[kind, mark] as const] : [];
      }),
      pose: [kind ?? 'unknown', state.busy, kind ? setback(outcomes[kind]) : false] as const,
    };
  });
  expect(frames.map((f) => [f.second, f.tasks, f.stations, f.marks])).toEqual([
    [0, ['file_change'], ['file_change'], [['file_change', 'delivered']]],
    [10, ['file_search'], ['file_search'], [['file_search', 'delivered']]],
    [15, ['unknown'], [], []],
    [20, ['file_change'], ['file_change'], [['file_change', 'setback']]],
    [30, ['command'], ['command'], [['command', 'delivered']]],
    [40, ['test'], ['test'], [['test', 'setback']]],
    [50, ['test'], ['test'], [['test', 'setback']]],
    [60, ['file_change'], ['file_change'], [['file_change', 'delivered']]],
    [70, ['command'], ['command'], [['command', 'setback']]],
  ]);
  expect(frames.map((f) => f.pose)).toEqual([
    ['file_change', true, false],
    ['file_search', true, false],
    ['unknown', false, false],
    ['file_change', true, true],
    ['command', true, false],
    ['test', true, true],
    ['test', true, true],
    ['file_change', true, false],
    ['command', true, true],
  ]);
});

it('lets a rejected patch outweigh an applied one in the same instant', () => {
  expect(outcomesAt('lead', [
    { actor: 'lead', kind: 'file', file: file('a', 0, 'completed') },
    { actor: 'lead', kind: 'file', file: file('b', 0, 'failed') },
  ])).toEqual({ file_change: 'failed' });
  expect(outcomesAt('lead', [
    { actor: 'lead', kind: 'file', file: file('a', 0, 'completed') },
    { actor: 'worker', kind: 'file', file: file('b', 0, 'failed') },
  ])).toEqual({ file_change: 'completed' });
  expect(outcomesAt('lead', [{ actor: 'lead', kind: 'tool', tool: tool('t', 0, 'test', 'completed', 0) }]))
    .toEqual({ test: 'completed' });
});
