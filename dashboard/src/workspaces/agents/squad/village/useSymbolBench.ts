import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ProjectWork, SymbolBench } from '../model.ts';
import type { ResidentPost } from './residentTravel.ts';
import type { Loading } from './interiors.ts';
import type { InteriorView } from './program.ts';

type Show = (view?: InteriorView, status?: (value: Loading) => void) => void;
export type Attendance = SymbolBench & { actorId: string };

type Building = { path: string; digest: string; line?: number | undefined; endLine?: number | undefined };

/** Several agents can edit one file. More reads than this wait for an earlier one to finish. */
const readsAtOnce = 3;

/**
 * The declarations that the threads at the walker's gate last edited, newest edit first. Each is read once per arrival
 * and edit, never in the background. `attending` also requires the open building to come from the same bytes, and puts
 * the editors of an open declaration first. The view of the building names its digest, and reading the file again
 * withdraws every proof until that view is drawn anew.
 */
export function useSymbolBench(posts: readonly ResidentPost[], gate: string | undefined, read: ProjectWork['readBench'],
  room: Show, places: ProjectWork['readPlaces']) {
  const [found, setFound] = useState<ReadonlyMap<string, Attendance | undefined>>(() => new Map());
  const [building, setBuilding] = useState<Building>();
  const [reading] = useState(() => new Map<string, AbortController>());
  // A reader at the same door proves nothing and cannot take an editor's place.
  const edits = !read || gate === undefined ? [] : posts
    .filter(({ visit }) => visit.key === gate && visit.path !== undefined && visit.reason === 'Last edit')
    .sort((a, b) => b.visit.at - a.visit.at || a.row.actor.id.localeCompare(b.row.actor.id))
    .map(({ row: { actor }, visit }) => ({ actor, path: visit.path!,
      key: JSON.stringify([visit.scope, actor.id, visit.path, visit.at]) }));
  const asked = edits.map(edit => edit.key).join('\n');
  useEffect(() => {
    const wanted = new Set(edits.map(edit => edit.key));
    for (const [key, controller] of reading) {
      if (wanted.has(key)) continue;
      controller.abort();
      reading.delete(key);
    }
    // A proof already held stays good while the walker is away. The building's digest decides whether it still applies.
    setFound(current => {
      const kept = [...current].filter(([key, bench]) => wanted.has(key) || (!wanted.size && bench));
      return kept.length < current.size ? new Map(kept) : current;
    });
    if (!read) return;
    for (const { actor, path, key } of edits) {
      if (reading.size >= readsAtOnce) break;
      if (found.has(key) || reading.has(key)) continue;
      const controller = new AbortController();
      reading.set(key, controller);
      void read(actor, path, controller.signal).catch(() => undefined).then(bench => {
        if (controller.signal.aborted) return;
        reading.delete(key);
        setFound(current => new Map(current).set(key, bench && { ...bench, actorId: actor.id }));
      });
    }
    // `asked` identifies the edits. A new roster with the same edits does not repeat a read.
  }, [asked, found]);
  useEffect(() => () => {
    for (const controller of reading.values()) controller.abort();
    reading.clear();
  }, [reading]);
  const show = useCallback<Show>((view, status) => {
    const source = view && ('file' in view ? view.file : 'definition' in view ? view : undefined);
    const lines = view && 'definition' in view ? view.definition : undefined;
    const next = source?.path && source.digest
      ? { path: source.path, digest: source.digest, line: lines?.line, endLine: lines?.endLine } : undefined;
    // A step inside one room draws the same building again.
    setBuilding(current => current && next && current.path === next.path && current.digest === next.digest &&
      current.line === next.line && current.endLine === next.endLine ? current : next);
    room(view, status);
  }, [room]);
  const readPlaces = useMemo<ProjectWork['readPlaces']>(() => places && ((query, signal) => {
    if ('path' in query && !('source' in query)) setBuilding(current => current?.path === query.path ? undefined : current);
    return places(query, signal);
  }), [places]);
  const benches = useMemo(() => edits.flatMap(({ key }) => found.get(key) ?? []), [asked, found]);
  const attending = useMemo(() => {
    const here = benches.filter(bench => bench.path === building?.path && bench.digest === building.digest);
    const elsewhere = (bench: Attendance) => Number(bench.line !== building?.line || bench.endLine !== building.endLine);
    return here.sort((a, b) => elsewhere(a) - elsewhere(b));
  }, [benches, building]);
  return { benches, attending, show, readPlaces };
}
