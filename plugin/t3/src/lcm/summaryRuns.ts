import type { RunId } from '@t3tools/contracts';
import { maxPausedRuns, type HostedSummaryState, type SummaryRun } from './hostedDefinition.ts';

type State = typeof HostedSummaryState.Type;
type Entry = typeof SummaryRun.Type;
export type Waiting = Extract<Entry, { place: 'waiting' }>;
export type Stopped = Extract<Entry, { place: 'stopped' }>;
export type Active = Extract<Entry, { place: 'active' }>;
export type Identity = Pick<Waiting, 'runId' | 'ordinal' | 'completedAt' | 'restart' | 'resend' | 'chosen' | 'lastChoice'>;
export interface Progress { readonly step: number; readonly saved: number; readonly calls?: number; readonly checkout?: string; readonly stamp?: string; readonly uncertain?: boolean }
export type Run = Identity & Progress;
export const identity = ({ runId, ordinal, completedAt, restart, resend, chosen, lastChoice }: Identity): Identity =>
  ({ runId, ordinal, completedAt, ...(lastChoice !== undefined && { lastChoice }), ...(chosen && { chosen }), ...(restart && { restart }), ...(resend && { resend }) });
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
    // A missing answer can still represent a charge. Discard unpaid work first,
    // then the oldest paid run. Keep a click until it settles and the run
    // named by Stop until the user can continue or dismiss it.
    const eligible = (run: T) => !run.chosen && run.runId !== state.suspended?.runId;
    while (runs.length > maxPausedRuns) {
      const unpaid = runs.findIndex(run => eligible(run) && !run.saved && !run.uncertain);
      const index = unpaid >= 0 ? unpaid : runs.findIndex(eligible);
      for (const old of runs.splice(Math.max(0, index), 1)) {
        records.delete(old.runId);
        omitted[place]++;
        omitted.steps += old.saved;
      }
    }
    for (const run of runs) {
      const record = records.get(run.runId);
      if (record?.chosen) {
        const { chosen: _chosen, ...settled } = record;
        records.set(run.runId, settled);
      }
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
