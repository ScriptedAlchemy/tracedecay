import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ProjectWork, SymbolBench } from '../model.ts';
import type { ResidentPost } from './residentTravel.ts';
import type { Loading } from './interiors.ts';
import type { InteriorView } from './program.ts';

type Show = (view?: InteriorView, status?: (value: Loading) => void) => void;
export type Attendance = SymbolBench & { actorId: string };

/**
 * The declaration that the thread at the walker's gate last edited. Read once per arrival and edit, never in the
 * background. `attending` also requires the open building to come from the same bytes. The view of the building names
 * its digest, and reading the file again withdraws it until that view is drawn anew.
 */
export function useSymbolBench(posts: readonly ResidentPost[], gate: string | undefined, read: ProjectWork['readBench'],
  room: Show, places: ProjectWork['readPlaces']) {
  const [found, setFound] = useState<{ asked: string; bench: Attendance | undefined }>();
  const [building, setBuilding] = useState<{ path: string; digest: string }>();
  // The workshop has one guest slot. A reader at the same door cannot reserve it.
  const edited = !read || gate === undefined ? undefined : posts
    .filter(({ visit }) => visit.key === gate && visit.path !== undefined && visit.reason === 'Last edit')
    .sort((a, b) => b.visit.at - a.visit.at || a.row.actor.id.localeCompare(b.row.actor.id))[0];
  const asked = edited && JSON.stringify([edited.visit.scope, edited.row.actor.id, edited.visit.path, edited.visit.at]);
  useEffect(() => {
    // A proof already held stays good. The building's digest decides whether it still applies.
    if (!asked || !edited || !read || (found?.asked === asked && found.bench)) return;
    const controller = new AbortController();
    const { actor } = edited.row;
    void read(actor, edited.visit.path!, controller.signal).catch(() => undefined).then(bench => {
      if (!controller.signal.aborted) setFound({ asked, bench: bench && { ...bench, actorId: actor.id } });
    });
    return () => controller.abort();
    // `asked` identifies the edit. A new roster with the same edit does not repeat the read.
  }, [asked]);
  const show = useCallback<Show>((view, status) => {
    const source = view && ('file' in view ? view.file : 'definition' in view ? view : undefined);
    setBuilding(source?.path && source.digest ? { path: source.path, digest: source.digest } : undefined);
    room(view, status);
  }, [room]);
  const readPlaces = useMemo<ProjectWork['readPlaces']>(() => places && ((query, signal) => {
    if ('path' in query && !('source' in query)) setBuilding(current => current?.path === query.path ? undefined : current);
    return places(query, signal);
  }), [places]);
  const bench = found && found.asked === asked ? found.bench : undefined;
  const attending = bench && building?.path === bench.path && building.digest === bench.digest ? bench : undefined;
  return { bench, attending, show, readPlaces };
}
