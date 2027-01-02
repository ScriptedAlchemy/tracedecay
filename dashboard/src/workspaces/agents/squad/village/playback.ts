import { areaOf, completed, observations, currentHomes } from './history.ts';
import { failedCI, workName, workStatus } from './work.ts';
import type { Actor, FileObservation, ToolObservation } from '../model.ts';
import type { RecordedActivity } from './activity.ts';
import { agentState, needsYou, recordWord, stateWords } from '../agentState.ts';
import { assignDistricts, streets as arrange, type Resident } from './residents.ts';

export type Streets = readonly (readonly Resident[])[];
export interface Shot {
  actor: string;
  caption: string;
  priority: number;
  /** Work of an agent that is stopped on a request. It is no news until someone answers. */
  stopped?: boolean;
}

const attention = 6;
// A sync timestamp, a reordered list or an unchanged request is not new work.
export function shots(people: readonly Resident[]) {
  const result = new Map<string, Shot>();
  for (const row of [...needsYou(people), ...people.filter(({ requests }) => !requests)]) {
    const { actor, active, requestIds } = row;
    const add = (key: unknown[], priority: number, caption: string) => {
      result.set(JSON.stringify([actor.id, ...key]), { actor: actor.id, priority, caption, ...(row.requests && priority < attention && { stopped: true }) });
    };
    if (row.requests) for (const id of requestIds?.length ? requestIds : [row.requests])
      add(['attention', id], attention, [stateWords['needs-you'], row.wants].filter(Boolean).join(' · '));
    if (agentState(row) === 'failed') add(['failed', actor.endedAt], 5, stateWords.failed);
    for (const item of actor.work ?? []) {
      if (item.kind !== 'pr' || !item.snapshot) continue;
      const label = workStatus(item);
      add(['pr', item.id, label], failedCI(item) ? 5 : 2, workName(item) + ' · ' + label);
    }
    for (const operation of active)
      add(['operation', operation.id, operation.kind, operation.status], 3, operation.label);
    const last = observations(actor).at(-1);
    if (last)
      add(['file', last.checkoutId, last.id, last.path, last.status], 2, [last.path, recordWord(last.status)].filter(Boolean).join(' · '));
    if (actor.settled && !active.length) add(['settled', actor.endedAt], 1, stateWords.done);
  }
  return result;
}

/** The next thing to watch. While anyone needs you, nobody else's work takes the view away from them. */
export function nextShot(current: ReadonlyMap<string, Shot>, seen: ReadonlySet<string>) {
  let best: string | undefined;
  const asked = [...current.values()].some(shot => shot.priority === attention);
  for (const [key, shot] of current)
    if (!seen.has(key) && !shot.stopped && (!asked || shot.priority === attention) && (!best || shot.priority > current.get(best)!.priority)) best = key;
  return best;
}

type Observation = { actor: string; owner: string } &
  ({ kind: 'file'; file: FileObservation } | { kind: 'tool'; tool: ToolObservation });
export interface Moment {
  readonly time: number;
  readonly records: readonly Observation[];
}

export interface Replay {
  readonly moments: readonly Moment[];
  readonly index: number;
  readonly selectedRecord: number;
  readonly clock:
    | { state: 'paused'; remaining: number }
    | { state: 'playing'; advanceAt: number }
    | { state: 'finished' };
}

function boundedIndex(moments: readonly Moment[], index: number, first: number) {
  return Math.min(moments.length - 1, Math.max(first, Number.isNaN(index) ? first : Math.floor(index)));
}

function dwell(moments: readonly Moment[], index: number) {
  const gap = (moments[index + 1]?.time ?? moments[index]!.time) - moments[index]!.time;
  return Math.min(4800, Math.max(2400, gap / 8));
}

export function replayFrame(moments: readonly Moment[], index: number): Replay {
  index = boundedIndex(moments, index, 0);
  if (index < 0) return { moments, index, selectedRecord: 0, clock: { state: 'finished' } };
  return { moments, index, selectedRecord: 0, clock: { state: 'paused', remaining: dwell(moments, index) } };
}

export function playReplay(replay: Replay): Replay {
  const frame = replay.clock.state === 'finished' ? replayFrame(replay.moments, 0) : replay;
  if (frame.clock.state !== 'paused') return frame;
  return { ...frame, clock: { state: 'playing', advanceAt: performance.now() + frame.clock.remaining } };
}

export function pauseReplay(replay: Replay): Replay {
  if (replay.clock.state !== 'playing') return replay;
  const remaining = Math.max(0, replay.clock.advanceAt - performance.now());
  return { ...replay, clock: { state: 'paused', remaining } };
}

function operationKey(record: Observation) {
  const { actor, kind } = record;
  return kind === 'file'
    ? JSON.stringify([actor, kind, record.file.checkoutId, record.file.id, record.file.path])
    : JSON.stringify([actor, kind, record.tool.checkoutId, record.tool.id]);
}

export function timeline(people: readonly Resident[], scope?: string) {
  const moments = new Map<number, Map<string, Observation>>();
  function append(at: string, record: Observation) {
    const time = Date.parse(at);
    if (!Number.isFinite(time)) return;
    const group = moments.get(time) ?? new Map<string, Observation>();
    group.set(operationKey(record), record);
    moments.set(time, group);
  }
  for (const { actor } of people) {
    const owner = JSON.stringify([scope, actor.provider, actor.threadId]);
    for (const file of actor.files ?? []) append(file.at, { actor: actor.id, owner, kind: 'file', file });
    for (const tool of actor.tools ?? []) append(tool.at, { actor: actor.id, owner, kind: 'tool', tool });
  }
  return Array.from(moments, ([time, records]): Moment => ({ time, records: [...records.values()] }))
    .sort((a, b) => a.time - b.time);
}

// Pin the window on entry. Appends cannot move the playhead. A removal,
// ownership transfer or correction invalidates the affected history.
export function retained(moments: readonly Moment[], current: readonly Moment[]) {
  if (moments === current) return true;
  const end = moments.at(-1)?.time ?? -Infinity;
  const firstSeen = new Map<string, number>();
  const signatures = new Set<string>();
  for (const { time, records } of moments) {
    for (const record of records) {
      const key = operationKey(record);
      if (!firstSeen.has(key)) firstSeen.set(key, time);
      signatures.add(signature(record));
    }
  }
  for (const { time, records } of current) {
    if (time > end) break;
    for (const record of records) {
      const first = firstSeen.get(operationKey(record));
      if (first !== undefined && time >= first && !signatures.delete(signature(record))) return false;
    }
  }
  return signatures.size === 0;
}

export function signature(record: Observation) {
  const { actor, owner, kind } = record;
  if (kind === 'tool') {
    const { checkoutId, id, at, kind: activity, status, exitCode, fileAccess, provider } = record.tool;
    const paths = fileAccess && [...new Set(fileAccess.paths)].sort();
    return JSON.stringify([actor, owner, kind, checkoutId, id, at, activity, status, exitCode, fileAccess?.kind, paths, { provider }]);
  }
  const { file } = record;
  return JSON.stringify([
    actor,
    owner,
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
    { provider: file.provider },
  ]);
}

function replayHomes(actors: readonly Actor[]) {
  const byCheckout = new Map<string | null, Actor[]>();
  for (const { checkout, ...actor } of actors) {
    const activeId = checkout?.id ?? null;
    const filesByCheckout = new Map<string | null, FileObservation[]>([[activeId, []]]);
    for (const file of actor.files ?? []) {
      const id = file.checkoutId ?? activeId;
      const files = filesByCheckout.get(id) ?? [];
      files.push(file);
      filesByCheckout.set(id, files);
    }
    for (const [id, files] of filesByCheckout) {
      const group = byCheckout.get(id) ?? [];
      group.push({ ...actor, ...(id !== null && { checkout: { id, name: id, branch: null } }), files });
      byCheckout.set(id, group);
    }
  }
  const homes = new Map([...byCheckout].map(([id, group]) => [id, currentHomes(group)]));
  return new Map(actors.map((actor) => [actor.id, homes.get(actor.checkout?.id ?? null)!.get(actor.id)!]));
}

// Allocate in observation order so a seek rebuilds the same reservations as playback.
function replayLots() {
  type Slot = { lot: number; place: number };
  const arrivals = new Map<string, Slot>();
  const workshops = new Map<string, Slot & { area: string }>();
  const relocated = new Map<string, Slot>();
  const next = new Map<string, Slot>();
  let nextLot = 0;
  function allocate(checkout: string | null, area: string | null) {
    const district = JSON.stringify([checkout, area]);
    const free = next.get(district);
    const slot = free && free.place < 4 ? free : { lot: nextLot++, place: 0 };
    next.set(district, { lot: slot.lot, place: slot.place + 1 });
    return slot;
  }
  function reserve(record: Observation, checkout: string | null) {
    const { actor } = record;
    const key = JSON.stringify([actor, checkout]);
    if (!arrivals.has(key)) arrivals.set(key, allocate(checkout, null));
    if (record.kind !== 'file' || !completed(record.file) || record.file.action === 'delete') return;
    const source = record.file.checkoutId ?? checkout;
    const workshop = JSON.stringify([actor, source]);
    if (workshops.has(workshop)) return;
    const area = areaOf(record.file.path);
    workshops.set(workshop, { ...allocate(source, area), area });
    // A peer's rename can give this resident an area they never edited directly.
    if (!relocated.has(actor)) relocated.set(actor, { lot: nextLot++, place: 0 });
  }
  function position(actor: string, checkout: string | null, area: string | null): Slot {
    const key = JSON.stringify([actor, checkout]);
    if (!area) return arrivals.get(key)!;
    const workshop = workshops.get(key);
    return workshop?.area === area ? workshop : relocated.get(actor)!;
  }
  return { reserve, position };
}

function recordedCheckout(ids?: ReadonlySet<string>) {
  return ids?.size === 1 ? ids.values().next().value : undefined;
}

export function reconstruct(streets: Streets, moments: readonly Moment[], index: number) {
  index = boundedIndex(moments, index, -1);
  const identities = new Map(streets.flat().map(({ actor }) => [actor.id, actor]));
  const lots = replayLots();
  const history = new Map<string, {
    records: Map<string, Observation>;
    checkout: { time: number; ids: Set<string> } | null;
  }>();
  const activities = new Map<string, Set<RecordedActivity>>();
  for (let i = 0; i <= index; i++) {
    const moment = moments[i]!;
    for (const record of moment.records) {
      if (!identities.has(record.actor)) continue;
      const evidence = history.get(record.actor) ?? { records: new Map<string, Observation>(), checkout: null };
      const item = record.kind === 'file' ? record.file : record.tool;
      const key = operationKey(record);
      // Place a correction at its own time in the reconstructed history.
      evidence.records.delete(key);
      evidence.records.set(key, record);
      if (item.checkoutId !== null) {
        if (evidence.checkout?.time !== moment.time) evidence.checkout = { time: moment.time, ids: new Set() };
        evidence.checkout.ids.add(item.checkoutId);
      }
      history.set(record.actor, evidence);
      if (i !== index || item.kind === 'checkpoint') continue;
      const tasks = activities.get(record.actor) ?? new Set<RecordedActivity>();
      tasks.add(item.kind);
      activities.set(record.actor, tasks);
    }
    for (const record of moment.records) {
      const evidence = history.get(record.actor);
      if (evidence) lots.reserve(record, recordedCheckout(evidence.checkout?.ids) ?? null);
    }
  }
  const rows = [...history].map(([actorId, evidence]) => {
    const actor = identities.get(actorId)!;
    const id = recordedCheckout(evidence.checkout?.ids);
    const files: FileObservation[] = [];
    const tools: ToolObservation[] = [];
    for (const record of evidence.records.values()) {
      if (record.kind === 'file') files.push(record.file);
      else tools.push(record.tool);
    }
    return {
      actor: {
        id: actor.id,
        ...(actor.threadId && { threadId: actor.threadId }),
        name: actor.name,
        provider: actor.provider,
        link: 'root' as const,
        parentId: null,
        ...(id !== undefined && { checkout: { id, name: id, branch: null } }),
        files,
        tools,
        status: null,
        startedAt: null,
        endedAt: null,
      },
      active: [],
      requests: 0,
      recorded: [...(activities.get(actor.id) ?? [])],
    };
  });
  const actors = rows.map((row) => row.actor);
  const homes = replayHomes(actors);
  const planned = new Map(assignDistricts(actors, new Map(), homes));
  for (const [actor, address] of planned) {
    const { lot, place } = lots.position(actor, address.checkoutId, address.area);
    planned.set(actor, { ...address, lot, place });
  }
  return arrange(
    rows.map((row) => ({ ...row, home: homes.get(row.actor.id)! })),
    new Map(),
    planned,
  );
}
