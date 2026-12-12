import { observations, currentHomes } from './history.ts';
import { failedCI, workName, workStatus } from './work.ts';
import type { FileObservation } from '../model.ts';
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

interface Observation {
  actor: string;
  file: FileObservation;
}
export interface Moment {
  time: number;
  records: Observation[];
}

// A checkpoint may list several paths. Preserve ties instead of inventing a
// sequence between them, or between two actors with the same source time.
export function timeline(people: readonly Resident[]) {
  const moments = new Map<number, Moment>();
  for (const { actor } of people) {
    for (const file of observations(actor)) {
      const time = Date.parse(file.at);
      const moment = moments.get(time) ?? { time, records: [] };
      moment.records.push({ actor: actor.id, file });
      moments.set(time, moment);
    }
  }
  return Array.from(moments.values()).sort((a, b) => a.time - b.time);
}

// Pin the window on entry. Appends cannot move the playhead. A removal,
// ownership transfer or correction invalidates the affected history.
export function retained(moments: readonly Moment[], current: readonly Moment[]) {
  if (moments === current) return true;
  const signatures = new Set(current.flatMap((m) => m.records.map(signature)));
  return moments.every((m) => m.records.every((record) => signatures.has(signature(record))));
}

function signature({ actor, file }: Observation) {
  return JSON.stringify([
    actor,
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
  const files = new Map<string, FileObservation[]>();
  for (const moment of moments.slice(0, index + 1)) {
    for (const { actor, file } of moment.records) {
      const list = files.get(actor) ?? [];
      list.push(file);
      files.set(actor, list);
    }
  }
  const snapshot = streets.map((rows) =>
    rows.map(({ actor, place, lot, district }) => ({
      place,
      ...(lot !== undefined && { lot }),
      ...(district !== undefined && { district }),
      actor: {
        ...actor,
        files: files.get(actor.id) ?? [],
        status: null,
        settled: false,
        quiet: false,
        startedAt: null,
        endedAt: null,
        work: [],
      },
      active: [],
      requests: 0,
    })),
  );
  const rows = snapshot.flat();
  const actors = rows.map((row) => row.actor);
  const homes = currentHomes(actors);
  const planned = assignDistricts(actors, new Map(), homes);
  return arrange(
    rows.map((row) => ({ ...row, home: homes.get(row.actor.id)! })),
    new Map(),
    planned,
  );
}
