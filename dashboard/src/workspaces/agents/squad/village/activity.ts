import { working, type Resident } from './residents.ts';
import type { FileObservation, ToolObservation } from '../model.ts';

export const activities = {
  file_change: 'Editing at the drafting table',
  test: 'Running tests at the workbench',
  web_search: 'Searching the web at the telescope',
  file_search: 'Looking through the stacks',
  message: 'Sending a message at the post',
  subagent: 'Coordinating delegates',
  command: 'Running a command',
  thinking: 'Thinking in the yard',
  work: 'Working in the yard',
  waiting: 'Waiting at the gate',
  quiet: 'At home',
  unknown: 'Activity unavailable',
  settled: 'Settled in for the night',
};
export type Activity = keyof typeof activities;
export type RecordedActivity = 'file_change' | ToolObservation['kind'];
export type Outcome = 'completed' | 'failed' | 'stopped';
export type Outcomes = Readonly<Partial<Record<RecordedActivity, Outcome>>>;

export const stations: Record<RecordedActivity, { x: number; z: number }> = {
  file_change: { x: -1.48, z: 2.9 },
  command: { x: -2.24, z: 4.55 },
  test: { x: 1.18, z: 2.9 },
  file_search: { x: 1.33, z: 4.7 },
  web_search: { x: 3.15, z: 3.02 },
  message: { x: -0.16, z: 5.26 },
};

export const ledgerShelf = { x: 1.38, z: 3.61, width: 1.64, depth: 0.83 };

export function occupations(row: Resident): Activity[] {
  if (row.recorded) return row.recorded.length ? [...row.recorded] : ['unknown'];
  const tasks = new Set<Activity>();
  for (const op of row.active) {
    if (Object.hasOwn(activities, op.kind)) tasks.add(op.kind as Activity);
    else tasks.add('work');
  }
  if (tasks.size) return [...tasks];
  if (row.requests || row.actor.status === 'waiting') return ['waiting'];
  if (working(row)) return ['work'];
  if (row.actor.settled) return ['settled'];
  if (row.actor.quiet) return ['quiet'];
  if (row.actor.retained || row.actor.status == null) return ['unknown'];
  return ['quiet'];
}

export function outcomeOf(item: { readonly status: string; readonly exitCode?: number }): Outcome | undefined {
  if (item.status === 'cancelled' || item.status === 'interrupted') return 'stopped';
  if (item.status === 'failed') return 'failed';
  if (item.status !== 'completed') return undefined;
  return item.exitCode !== undefined && item.exitCode !== 0 ? 'failed' : 'completed';
}

export function outcomesAt(
  actor: string,
  records: readonly {
    readonly actor: string;
    readonly kind: string;
    readonly file?: FileObservation;
    readonly tool?: ToolObservation;
  }[],
): Outcomes {
  const rank: Record<Outcome, number> = { completed: 0, stopped: 1, failed: 2 };
  const out: Partial<Record<RecordedActivity, Outcome>> = {};
  for (const record of records) {
    if (record.actor !== actor) continue;
    const item = record.kind === 'file' ? record.file : record.tool;
    if (!item || !Object.hasOwn(stations, item.kind)) continue;
    const outcome = outcomeOf(item);
    const kind = item.kind as RecordedActivity;
    if (outcome && rank[outcome] >= rank[out[kind] ?? 'completed']) out[kind] = outcome;
  }
  return out;
}

export const setback = (outcome: Outcome | undefined) => outcome === 'failed' || outcome === 'stopped';

export function stationApproach(
  activity: RecordedActivity,
  direction: number,
  house: { x: number; z: number },
) {
  const station = stations[activity];
  const frontOffset = 1.01;
  const testBenchOffset = activity === 'test' ? direction * 1.06 : 0;
  const gateX = -0.94;
  // Keep the gate-relative arithmetic to preserve the recorded coordinates exactly.
  const stationX = direction * gateX + direction * (station.x - gateX);
  return {
    x: house.x + stationX - testBenchOffset,
    z: house.z + (station.z + frontOffset),
    turn: testBenchOffset ? Math.atan2(testBenchOffset, -frontOffset) : Math.PI,
  };
}

// Work happens in the yard and on the common path. The resident's side of the lane
// is reserved even when every other shop is busy. A round trip is ambient, not a receipt.
export function walkCycle(activity: Activity, seconds: number, seed: number) {
  if (activity === 'settled') return { x: -0.45, z: -0.9, step: 0, turn: -0.16, busy: false };
  if (activity === 'quiet' || activity === 'unknown') return { x: 0, z: 0, step: 0, turn: 0, busy: false };
  if (activity === 'waiting' || activity === 'thinking') return { x: 0.48, z: 0.72, step: 0, turn: 0.12, busy: false };
  const t = (seconds + (seed % 83) * 0.127) % 13;
  const out = t < 3.2;
  const u = out ? t / 3.2 : t < 8.7 ? 1 : Math.max(0, 1 - (t - 8.7) / 3.2);
  const eased = u * u * (3 - 2 * u);
  const stride = Math.sin(u * Math.PI);
  const atPost = activity === 'message' || activity === 'subagent' || activity === 'file_search';
  return {
    x: -1.84 + (atPost ? 3.03 : 2.93) * eased,
    z: Math.sin(eased * Math.PI) * 0.93 + (atPost ? 1.42 : 0.4) * eased,
    turn: (out ? 1 : -1) * stride * 0.94 + (eased - 0.5) * 0.54,
    step: stride * Math.sin(seconds * 10),
    busy: t >= 3.2 && t < 8.7,
  };
}
