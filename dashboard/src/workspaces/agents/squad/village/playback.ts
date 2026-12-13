import { observations, currentHomes } from './history.ts';
import { failedCI, workName, workStatus } from './work.ts';
import type { FileObservation, ToolObservation } from '../model.ts';
import type { RecordedActivity } from './activity.ts';
import { assignDistricts, streets as arrange, type Resident } from './residents.ts';

export type Streets = readonly (readonly Resident[])[];
export interface Shot {
  actor: string;
  caption: string;
  priority: number;
}

// A sync timestamp, a reordered list or an unchanged request is not new work.
export function shots(people: readonly Resident[]) {
  const result = new Map<string, Shot>();
  for (const { actor, active, requests, requestIds } of people) {
    const add = (key: unknown[], priority: number, caption: string) => {
      result.set(JSON.stringify([actor.id, ...key]), { actor: actor.id, priority, caption });
    };
    if (requests) add(['attention', requestIds?.slice().sort() ?? requests], 6, 'Needs attention');
    if (actor.status === 'failed') add(['failed', actor.endedAt], 5, 'Run failed');
    for (const item of actor.work ?? []) {
      if (item.kind !== 'pr' || !item.snapshot) continue;
      const label = workStatus(item);
      add(['pr', item.id, label], failedCI(item) ? 5 : 2, workName(item) + ' · ' + label);
    }
    for (const operation of active)
      add(['operation', operation.id, operation.kind, operation.status], 3, operation.label);
    const last = observations(actor).at(-1);
    if (last)
      add(['file', last.checkoutId, last.id, last.path, last.status], 2, last.path + ' · ' + last.status);
    if (actor.settled && !active.length && !requests) add(['settled', actor.endedAt], 1, 'Settled');
  }
  return result;
}

export function nextShot(current: ReadonlyMap<string, Shot>, seen: ReadonlySet<string>) {
  let best: string | undefined;
  for (const [key, shot] of current)
    if (!seen.has(key) && (!best || shot.priority > current.get(best)!.priority)) best = key;
  return best;
}

type Observation = { actor: string } &
  ({ kind: 'file'; file: FileObservation } | { kind: 'tool'; tool: ToolObservation });
export interface Moment {
  readonly time: number;
  readonly records: readonly Observation[];
}

export interface Replay {
  readonly moments: readonly Moment[];
  readonly index: number;
  readonly clock:
    | { state: 'paused'; remaining: number }
    | { state: 'playing'; advanceAt: number }
    | { state: 'finished' };
}

function dwell(moments: readonly Moment[], index: number) {
  const gap = (moments[index + 1]?.time ?? moments[index]!.time) - moments[index]!.time;
  return Math.min(4800, Math.max(2400, gap / 8));
}

export function replayFrame(moments: readonly Moment[], index: number): Replay {
  return { moments, index, clock: { state: 'paused', remaining: dwell(moments, index) } };
}

export function playReplay(replay: Replay): Replay {
  const { clock, moments } = replay;
  if (clock.state === 'playing') return replay;
  const index = clock.state === 'finished' ? 0 : replay.index;
  const remaining = clock.state === 'paused' ? clock.remaining : dwell(moments, index);
  return { moments, index, clock: { state: 'playing', advanceAt: performance.now() + remaining } };
}

export function pauseReplay(replay: Replay): Replay {
  if (replay.clock.state !== 'playing') return replay;
  const remaining = Math.max(0, replay.clock.advanceAt - performance.now());
  return { ...replay, clock: { state: 'paused', remaining } };
}

export function timeline(people: readonly Resident[]) {
  const moments = new Map<number, Observation[]>();
  function append(at: string, record: Observation) {
    const time = Date.parse(at);
    if (!Number.isFinite(time)) return;
    const group = moments.get(time) ?? [];
    group.push(record);
    moments.set(time, group);
  }
  for (const { actor } of people) {
    for (const file of observations(actor, true)) append(file.at, { actor: actor.id, kind: 'file', file });
    for (const tool of actor.tools ?? []) append(tool.at, { actor: actor.id, kind: 'tool', tool });
  }
  return Array.from(moments, ([time, records]): Moment => ({ time, records })).sort((a, b) => a.time - b.time);
}

// Pin the window on entry. Appends cannot move the playhead. A removal,
// ownership transfer or correction invalidates the affected history.
export function retained(moments: readonly Moment[], current: readonly Moment[]) {
  if (moments === current) return true;
  const signatures = new Set(current.flatMap((m) => m.records.map(signature)));
  return moments.every((m) => m.records.every((record) => signatures.has(signature(record))));
}

export function signature(record: Observation) {
  const { actor, kind } = record;
  if (kind === 'tool') {
    const { checkoutId, id, at, kind: activity, status, exitCode } = record.tool;
    return JSON.stringify([actor, kind, checkoutId, id, at, activity, status, exitCode]);
  }
  const { file } = record;
  return JSON.stringify([
    actor,
    kind,
    file.checkoutId,
    file.id,
    file.path,
    file.at,
    file.action,
    file.previousPath,
    file.revision,
    file.status,
    file.kind,
    file.additions,
    file.deletions,
  ]);
}

export function reconstruct(streets: Streets, moments: readonly Moment[], index: number) {
  const history = new Map<string, {
    files: FileObservation[];
    tools: ToolObservation[];
    checkout: { time: number; ids: Set<string> } | null;
  }>();
  const activities = new Map<string, Set<RecordedActivity>>();
  for (const moment of moments.slice(0, index + 1)) {
    for (const record of moment.records) {
      const evidence = history.get(record.actor) ?? { files: [], tools: [], checkout: null };
      const item = record.kind === 'file' ? record.file : record.tool;
      if (record.kind === 'file') evidence.files.push(record.file);
      else evidence.tools.push(record.tool);
      if (item.checkoutId !== null) {
        if (evidence.checkout?.time !== moment.time) evidence.checkout = { time: moment.time, ids: new Set() };
        evidence.checkout.ids.add(item.checkoutId);
      }
      history.set(record.actor, evidence);
      if (moment !== moments[index] || item.kind === 'checkpoint') continue;
      const tasks = activities.get(record.actor) ?? new Set<RecordedActivity>();
      tasks.add(item.kind);
      activities.set(record.actor, tasks);
    }
  }
  const identities = new Map(streets.flat().map(({ actor }) => [actor.id, actor]));
  const rows = [...history].flatMap(([actorId, evidence]) => {
    const actor = identities.get(actorId);
    if (!actor) return [];
    const checkout = evidence.checkout?.ids;
    const id = checkout?.size === 1 ? checkout.values().next().value : undefined;
    return [{
      actor: {
        id: actor.id,
        name: actor.name,
        provider: actor.provider,
        link: 'root' as const,
        parentId: null,
        ...(id !== undefined && { checkout: { id, name: id, branch: null } }),
        files: evidence.files,
        tools: evidence.tools,
        status: null,
        startedAt: null,
        endedAt: null,
      },
      active: [],
      requests: 0,
      recorded: [...(activities.get(actor.id) ?? [])],
    }];
  });
  const actors = rows.map((row) => row.actor);
  const homes = currentHomes(actors);
  const planned = assignDistricts(actors, new Map(), homes);
  return arrange(
    rows.map((row) => ({ ...row, home: homes.get(row.actor.id)! })),
    new Map(),
    planned,
  );
}
