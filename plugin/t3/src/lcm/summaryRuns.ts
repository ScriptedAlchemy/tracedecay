import type { RunId } from '@t3tools/contracts';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { LegacySummaryState, maxPausedRuns, type HostedSummaryState, type SummaryRun } from './hostedDefinition.ts';

type State = typeof HostedSummaryState.Type;
type Entry = typeof SummaryRun.Type;
export type Waiting = Extract<Entry, { place: 'waiting' }>;
export type Stopped = Extract<Entry, { place: 'stopped' }>;
export type Active = Extract<Entry, { place: 'active' }>;
export type Identity = Pick<Waiting, 'runId' | 'ordinal' | 'completedAt' | 'restart' | 'resend'>;
export interface Progress { readonly step: number; readonly saved: number; readonly calls?: number; readonly checkout?: string }
export type Run = Identity & Progress;
export const identity = ({ runId, ordinal, completedAt, restart, resend }: Identity): Identity =>
  ({ runId, ordinal, completedAt, ...(restart && { restart }), ...(resend && { resend }) });
export const waiting = (run: Identity, reason: Waiting['reason'] = 'waiting'): Waiting =>
  ({ ...identity(run), place: 'waiting', reason });
export const progressOf = (step: number, answered: boolean, total?: number, checkout?: string): Progress => {
  const saved = step + Number(answered);
  return { step, saved, ...(total !== undefined && { calls: total - saved }), ...(checkout && { checkout }) };
};
export const initialProgress = progressOf(0, false);

/**
 * The only owner of membership, ordering and retention. Changes replace one run by id.
 * A task ticket is exclusive. Replacing it releases the previous owner even if the new
 * task is a replay, a publication, or the first job of a resumed run.
 */
export function projectRuns(state: State, progress: ReadonlyMap<RunId, Progress> | undefined, changes: readonly (Entry | RunId)[] = [], working?: string) {
  const records = new Map(Object.values(state.runs ?? {}).map(entry => [entry.runId, entry]));
  for (const change of changes) {
    if (typeof change === 'string') {
      records.delete(change);
      continue;
    }
    if (change.place === 'active') for (const old of records.values()) {
      if (old.place === 'active' && old.runId !== change.runId) records.set(old.runId, waiting(old));
    }
    records.set(change.runId, change);
  }
  const workingEntry = working && [...records.values()].find(run => run.runId === working);
  const ordered = [...records.values()].filter(run => run.runId !== working).sort((a, b) => a.ordinal - b.ordinal);
  const withProgress = <T extends Entry>(entry: T) => ({ ...entry, ...(progress?.get(entry.runId) ?? initialProgress) });
  const omitted = { waiting: 0, stopped: 0, steps: 0, ...state.omitted };
  const retain = <T extends Waiting | Stopped>(place: T['place'], runs: (T & Progress)[]) => {
    // Pure commands cannot read answers. Defer a possible eviction until the same
    // projection has hydrated the paid steps, before displaying or settling it.
    if (!progress) return runs;
    for (const old of runs.splice(0, Math.max(0, runs.length - maxPausedRuns))) {
      records.delete(old.runId);
      omitted[place]++;
      omitted.steps += old.saved;
    }
    return runs;
  };
  const paused = retain('waiting', ordered.filter(run => run.place === 'waiting').map(withProgress));
  const stopped = retain('stopped', ordered.filter(run => run.place === 'stopped').map(withProgress));
  const owner = ordered.find(run => run.place === 'active');
  const { runs: _old, ...rest } = state;
  const next: State = { ...rest, ...(records.size && { runs: Object.fromEntries(records) }),
    ...(omitted.waiting + omitted.stopped > 0 && { omitted }) };
  return { state: next, paused, stopped, active: owner && withProgress(owner),
    current: workingEntry ? withProgress(workingEntry) : undefined, omitted };
}

export const migrateRuns = (input: unknown) => Result.map(Schema.decodeUnknownResult(LegacySummaryState)(input), old => {
  const { active, paused, stopped, unlisted, missedSeen, ...rest } = old;
  const changes: Entry[] = [];
  if (paused) for (const run of paused.runs) changes.push(waiting(run, paused.reason));
  if (active) changes.push({ ...identity(active), place: 'active', at: active.at, ticket: active.ticket, more: active.more });
  for (const run of stopped ?? []) changes.push({ ...identity(run), place: 'stopped', reason: run.reason });
  const omitted = { waiting: paused?.dropped ?? 0, stopped: unlisted ?? 0, steps: 0 };
  return projectRuns({ ...rest, legacy: missedSeen ?? [], ...(omitted.waiting + omitted.stopped > 0 && { omitted }) }, undefined, changes).state;
});
