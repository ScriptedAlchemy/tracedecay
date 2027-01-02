import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Actor, ProjectWork, SymbolBench } from '../model.ts';
import type { ResidentPost } from './residentTravel.ts';
import type { Loading } from './interiors.ts';
import type { InteriorView } from './program.ts';

type Show = (view?: InteriorView, status?: (value: Loading) => void) => void;
export type Attendance = SymbolBench & { actorId: string };

type Building = { path: string; digest: string; line?: number | undefined; endLine?: number | undefined };

/** What one read found, the thread's turn when it was asked, and the bytes of the building that was open then. */
type Proof = { bench: Attendance | undefined; turn: string; digest: string | undefined };

/** A read during a turn can miss an edit that T3 has not finished recording. This changes when a turn ends, and when the next one starts. */
const turnOf = ({ startedAt, lastRun }: Actor) => JSON.stringify([startedAt, lastRun?.at]);

/** Several agents can edit one file. More reads than this wait for an earlier one to finish. */
const readsAtOnce = 3;

/**
 * The declarations that the threads at the walker's gate last edited, newest edit first. Each is read once per arrival
 * and edit, never in the background. It is read once more when the open building has other bytes than the proof, and
 * when the turn of an unproven edit has ended. `attending` also requires the open building to come from the same bytes.
 * It puts the editors of an open declaration first and keeps those already there ahead of newcomers. The view of the
 * building names its digest, and reading the file again withdraws every proof until that view is drawn anew.
 */
export function useSymbolBench(posts: readonly ResidentPost[], gate: string | undefined, read: ProjectWork['readBench'],
  room: Show, places: ProjectWork['readPlaces']) {
  const [found, setFound] = useState<ReadonlyMap<string, Proof>>(() => new Map());
  const [building, setBuilding] = useState<Building>();
  const [reading] = useState(() => new Map<string, AbortController>());
  const [line] = useState<{ path?: string; ids: readonly string[] }>(() => ({ ids: [] }));
  // A reader at the same door proves nothing and cannot take an editor's place.
  const edits = !read || gate === undefined ? [] : posts
    .filter(({ visit }) => visit.key === gate && visit.path !== undefined && visit.reason === 'Last edit')
    .sort((a, b) => b.visit.at - a.visit.at || a.row.actor.id.localeCompare(b.row.actor.id))
    .map(({ row: { actor }, visit }) => ({ actor, path: visit.path!, turn: turnOf(actor),
      key: JSON.stringify([visit.scope, actor.id, visit.path, visit.at]) }));
  const asked = edits.map(edit => edit.key).join('\n');
  const turns = edits.map(edit => edit.turn).join('\n');
  useEffect(() => {
    const wanted = new Set(edits.map(edit => edit.key));
    for (const [key, controller] of reading) {
      if (wanted.has(key)) continue;
      controller.abort();
      reading.delete(key);
    }
    // A proof already held stays good while the walker is away. The building's digest decides whether it still applies.
    setFound(current => {
      const kept = [...current].filter(([key, { bench }]) => wanted.has(key) || (!wanted.size && bench));
      return kept.length < current.size ? new Map(kept) : current;
    });
    if (!read) return;
    const { path: open, digest } = building ?? {};
    for (const { actor, path, key, turn } of edits) {
      if (reading.size >= readsAtOnce) break;
      if (reading.has(key)) continue;
      const proof = found.get(key);
      const replaced = path === open && proof?.bench?.digest !== digest && proof?.digest !== digest;
      if (proof && !replaced && (proof.bench || proof.turn === turn)) continue;
      const controller = new AbortController();
      reading.set(key, controller);
      void read(actor, path, controller.signal).catch(() => undefined).then(bench => {
        if (controller.signal.aborted) return;
        reading.delete(key);
        setFound(current => new Map(current).set(key, { bench: bench && { ...bench, actorId: actor.id }, turn,
          digest: path === open ? digest : undefined }));
      });
    }
    // `asked` identifies the edits. A new roster with the same edits and turns does not repeat a read.
  }, [asked, turns, found, building?.path, building?.digest]);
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
  const benches = useMemo(() => edits.flatMap(({ key }) => found.get(key)?.bench ?? []), [asked, found]);
  const attending = useMemo(() => {
    const here = benches.filter(bench => bench.path === building?.path && bench.digest === building.digest);
    const elsewhere = (bench: Attendance) => Number(bench.line !== building?.line || bench.endLine !== building.endLine);
    const before = line.path === building?.path ? line.ids : [];
    const rank = ({ actorId }: Attendance) => before.includes(actorId) ? before.indexOf(actorId) : before.length;
    return here.sort((a, b) => elsewhere(a) - elsewhere(b) || rank(a) - rank(b));
  }, [benches, building]);
  useEffect(() => {
    if (!building || !attending.length) return;
    // A thread whose proof is being read again is still at the door. It keeps its turn behind those already proven.
    const present = new Set(posts.filter(({ visit }) => visit.key === gate && visit.path === building.path).map(({ row }) => row.actor.id));
    for (const { actorId } of attending) present.delete(actorId);
    const waiting = line.path === building.path ? line.ids.filter(id => present.has(id)) : [];
    line.path = building.path;
    line.ids = [...attending.map(({ actorId }) => actorId), ...waiting];
  }, [attending, building]);
  return { benches, attending, show, readPlaces };
}
