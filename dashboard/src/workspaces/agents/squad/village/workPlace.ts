import type { Actor, FileObservation } from '../model.ts';
import { completed, observations } from './history.ts';
import type { Resident } from './residents.ts';
import { validPath } from './worldmap.ts';

// Where an agent's own evidence says it works. A file that it finished editing counts from the moment the edit
// completes, whether or not its turn still runs.
type LocationResident = Pick<Resident, 'actor' | 'active' | 'home'>;
type Observation = { at: number; reason: string; path: string | null | undefined; revision?: string };

function locationEvidence(resident: LocationResident) {
  const actor = resident.actor;
  if (!actor.checkout) return;
  const checkoutId = actor.checkout.id;
  // A call still running at a file outranks finished work, even when older history has holes.
  const running: Observation[] = resident.active.flatMap(({ kind, target }) =>
    target?.checkoutId === checkoutId && !target.more && Number.isFinite(Date.parse(target.at)) ? [{
      at: Date.parse(target.at), reason: kind === 'file_change' ? 'Editing now' : 'Reading now', path: target.path,
    }] : []);
  // A finished edit happened where it says, whatever else could not be read. Only a missing edit could be newer.
  const edits: Observation[] = actor.editsIncomplete ? [] : observations(actor).filter(file => completed(file) && file.checkoutId === checkoutId)
    .map(file => ({
      at: Date.parse(file.at), reason: 'Last edit',
      path: file.action === 'delete' ? null : resident.home?.resolved?.has(file)
        ? resident.home.resolved.get(file) : file.path,
      ...(file.revision !== undefined && { revision: file.revision }),
    }));
  if (actor.historyIncomplete) return { running, finished: edits };
  const reads: Observation[] = (actor.tools ?? []).flatMap(tool => {
    // A search names a place only when every match is in one file.
    const access = tool.fileAccess;
    if (tool.status !== 'completed' || tool.checkoutId !== checkoutId || !access ||
      (access.kind === 'search' && access.paths.length !== 1) || (tool.exitCode !== undefined && tool.exitCode !== 0) || !Number.isFinite(Date.parse(tool.at))) return [];
    return [{ at: Date.parse(tool.at), reason: access.kind === 'read' ? 'Last read' : 'Last search match',
      path: access.paths.length === 1 ? access.paths[0] : null }];
  });
  return { running, finished: [...edits, ...reads] };
}

function destination(events: readonly Observation[], head?: string | null) {
  const latest = events[0];
  if (!latest) return;
  const tied = events.filter(event => event.at === latest.at);
  if (!latest.path || !validPath(latest.path) || tied.some(event => event.path !== latest.path))
    return { at: latest.at, path: null, reason: 'Work location is missing or ambiguous' };
  if (head !== undefined && tied.some(event => event.revision !== undefined && event.revision !== head))
    return { at: latest.at, path: null, reason: 'Work was observed at a different revision' };
  return { at: latest.at, path: latest.path, reason: latest.reason };
}

export function observedDestination(resident: LocationResident, head?: string | null) {
  const evidence = locationEvidence(resident);
  if (!evidence) return;
  return destination((evidence.running.length ? evidence.running : evidence.finished).sort((a, b) => b.at - a.at), head);
}

/** An agent's latest finished edit. One that still runs, failed or was refused changed nothing, and proves no bench. */
export function lastEdit(actor: Pick<Actor, 'files'>) {
  let latest: FileObservation | undefined;
  for (const file of actor.files ?? []) if (completed(file) && (!latest || file.at >= latest.at)) latest = file;
  return latest;
}
