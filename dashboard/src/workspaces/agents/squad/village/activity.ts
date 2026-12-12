import { working, type Resident } from './residents.ts';

export const activities = {
  file_change: 'Editing at the drafting table',
  test: 'Running tests at the workbench',
  web_search: 'Searching the web at the telescope',
  file_search: 'Looking through the stacks',
  message: 'Sending a message at the post',
  subagent: 'Coordinating delegates',
  command: 'Running a command',
  work: 'Working in the yard',
  waiting: 'Waiting at the gate',
  quiet: 'At home',
  unknown: 'Activity unavailable',
  settled: 'Settled in for the night',
};
export type Activity = keyof typeof activities;

export function occupations(row: Resident): Activity[] {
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

// Work happens in the yard and on the common path. The resident's side of the lane
// is reserved even when every other shop is busy. A round trip is ambient, not a receipt.
export function walkCycle(activity: Activity, seconds: number, seed: number) {
  if (activity === 'settled') return { x: -0.45, z: -0.9, step: 0, turn: -0.16, busy: false };
  if (activity === 'quiet' || activity === 'unknown') return { x: 0, z: 0, step: 0, turn: 0, busy: false };
  if (activity === 'waiting') return { x: 0.48, z: 0.72, step: 0, turn: 0.12, busy: false };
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
