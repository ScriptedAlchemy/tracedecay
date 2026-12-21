import { useLayoutEffect, useRef, useState } from 'react';
import type { MapQuery, ProjectWork, RepositorySurvey, ProjectTravel } from '../model.ts';
import { actorLabel } from '../model.ts';
import type { Resident } from './residents.ts';
import { residentThread } from './walkPeople.ts';
import type { CoastalSurvey } from './CoastalWalk.tsx';
import { fileAddress } from './coastalDistrict.ts';
import { locateStreet, observedDestination, type Course, type RoomAddress } from './threadTravel.ts';

type Visit = { actor: string; file: string | undefined; at: number | undefined };
type Guidance = {
  id: string;
  phase: 'walking' | 'arrived' | 'blocked';
  checkedAt: number | undefined;
  course?: Course;
  room?: RoomAddress;
};
type Location = { directory: string; offset: number };
type Input = {
  destination?: string | undefined;
  following: string | undefined;
  thread: string | undefined;
  followDigest: string | undefined;
  people: readonly Resident[];
  suspended: boolean;
  work: ProjectWork | undefined;
  owner: Resident | undefined;
  neighbors: readonly Resident[];
  survey: CoastalSurvey | undefined;
  value: RepositorySurvey | undefined;
  travel: ProjectTravel | undefined;
  names: ReadonlyMap<string, string>;
  homes: ReadonlyMap<string, string> | undefined;
  enter: (page: RepositorySurvey, query: MapQuery, parents: Location[]) => void;
};

export function useThreadTravel({ destination, following, thread, followDigest, people, suspended, work, owner, neighbors, survey, value,
  travel, names, homes, enter }: Input) {
  const explicit = following !== undefined;
  const reader = survey?.nearby?.reader;
  const withoutMap = explicit && !work?.readMap && !survey;
  const journey = work?.journey;
  const signal = work?.operator;
  const lastWork = owner && observedDestination(owner, value?.head);
  // The tab displaced on arrival is a starting point. Newer observed work
  // takes precedence, even if the old file is still open behind the game.
  const [visit, setVisit] = useState<Visit | undefined>(() => {
    if (work?.followFile && owner) return { actor: owner.actor.id, file: work.followFile, at: lastWork?.at };
  });
  const [paused, pause] = useState(false);
  const [guidance, guide] = useState<Guidance>();
  const [attempt, retry] = useState(0);
  // After manual movement even the same address needs a new course.
  function resume() {
    retry(n => n + 1);
    pause(false);
  }
  useLayoutEffect(() => {
    if ((destination || explicit) && paused) resume();
  }, [destination, following, thread, followDigest]);

  // Keep the last explicit T3 selection when its short-lived focus signal expires.
  const subagent = signal?.targetActorId;
  const file = signal?.path;
  useLayoutEffect(() => {
    if (destination || explicit || !journey || !owner || (!subagent && !file)) return;
    setVisit({ actor: subagent ?? owner.actor.id, file, at: lastWork?.at });
    if (paused) resume();
  }, [journey, owner?.actor.id, subagent, file]);

  // A missing or archived resident must never redirect the player to the host.
  const target = explicit ? people.find(r => r.actor.id === following && !!thread && residentThread(r) === thread &&
    r.actor.checkout?.digest === followDigest && !r.actor.retained)
    : !visit || visit.actor === owner?.actor.id ? owner : neighbors.find(r => r.actor.id === visit.actor);
  const actor = target?.actor;
  const observation = target === owner ? lastWork : target && observedDestination(target, value?.head);
  const selected = destination || (!explicit && visit?.at === observation?.at && visit?.file);
  const observationAt = !selected && observation?.path ? observation.at : undefined;
  const latest = useRef({ enter, observationAt });
  useLayoutEffect(() => { latest.current = { enter, observationAt }; });
  const remembered = !explicit && !visit && journey?.room;
  const room = !destination && remembered && remembered.checkoutId === actor?.checkout?.id && remembered.head === value?.head &&
    (!observation || observation.path === remembered.path) ? remembered : undefined;
  const path = withoutMap ? undefined : selected || observation?.path || room?.path;
  const reason = explicit && !path
    ? observation ? 'Home · file map unavailable' : 'Home · work location unknown'
    : selected ? 'Selected file' : observation?.reason ?? (room ? 'Last visit' : 'Home');
  const home = actor && homes?.get(actor.id);
  const host = owner?.actor.checkout;
  const local = owner === target || (!!host && actor?.checkout?.id === host.id && actor.checkout.branch === host.branch);
  const mismatch = value && (value.checkoutId !== actor?.checkout?.id || value.branch !== actor.checkout.branch);
  const deniedLocation = !selected && observation?.path === null ? observation.reason : undefined;
  const problem = explicit && ((withoutMap && !local) || mismatch) ? 'Different checkout or branch' :
    explicit && value?.source ? 'Live checkout unavailable' : deniedLocation ?? 'Route unavailable';
  const targetId = JSON.stringify([following, followDigest, actor?.id, actor?.threadId, actor?.checkout?.id, actor?.checkout?.branch,
    path, destination, deniedLocation, path ? undefined : home, withoutMap && local, attempt]);
  const initial = useRef(targetId);
  const automatic = !!(explicit || destination || journey?.switched || visit || initial.current !== targetId || attempt);
  // A refresh may replace the checkout or remove a working file without a new observation.
  // Revalidate an existing course without turning the initial survey into an automatic visit.
  const id = JSON.stringify([targetId, value?.checkoutId, value?.branch, value?.head, value?.source]);
  const present = !path || value?.entries.some(entry => !entry.folder && entry.path === path);
  const freshAfterBlock = guidance?.phase === 'blocked' && observationAt !== undefined &&
    (guidance.checkedAt === undefined || observationAt > guidance.checkedAt);
  const current = guidance?.id === id && !freshAfterBlock && (!guidance.course || present) ? guidance : undefined;
  const via = !explicit && journey?.projectChanged && !guidance && !attempt && travel?.currentId &&
    travel.places?.some(p => p.id === travel.currentId) ? JSON.stringify(['project', travel.currentId]) : undefined;
  const error = survey?.error;
  const enabled = explicit || !!destination || (!!journey && !!owner && owner.actor.id === work?.currentActorId);
  const unknown = explicit && !target;
  const pending = !unknown && !suspended && enabled && automatic && !paused && !current;
  useLayoutEffect(() => {
    if (unknown) {
      guide(undefined);
      return;
    }
    if (!pending) return;
    const checkedAt = latest.current.observationAt;
    const blocked = () => guide({ id, checkedAt, phase: 'blocked' });
    const go = (to: string) => guide({ id, checkedAt, phase: 'walking', course: { to, ...(via && { via }) }, ...(room && { room }) });
    if (error || deniedLocation || (!destination && (!actor || (!explicit && !home)))) return blocked();
    // With no map service an assigned home is all we can offer. Never use
    // that fallback to conceal a denied, stale, or mismatched lookup.
    if (withoutMap) return local && home ? go(home) : blocked();
    if (!value) {
      if (survey?.value || !reader) blocked();
      return;
    }
    if (!destination && (explicit || path) && (value.source || mismatch)) return blocked();
    if (!path) return home ? go(home) : blocked();
    if (!reader || value.source === 'workspace') return blocked();
    const controller = new AbortController();
    const { signal } = controller;
    void locateStreet(path, value, reader.read, signal).then(street => {
      if (signal.aborted) return;
      if (!street) return blocked();
      latest.current.enter(street.page, street.query, street.parents);
      go(fileAddress(value.checkoutId, path));
    }).catch(() => { if (!signal.aborted) blocked(); });
    return () => controller.abort();
  }, [id, pending, unknown, error, deniedLocation, reader, destination, value, survey?.value, path, home, actor?.id, via]);

  if (!enabled || !automatic) return;
  const phase = paused ? 'paused' : unknown ? 'unknown' : current?.phase ?? 'finding';
  const name = destination || (actor ? actorLabel(actor, names) : 'resident');
  return {
    name, reason, phase, problem, explicit, target: destination ? undefined : target, path,
    course: phase === 'walking' ? current?.course : undefined,
    destination: phase === 'walking' || phase === 'arrived' ? current?.course?.to : undefined,
    room: phase === 'arrived' ? current?.room : undefined,
    cancel() { pause(true); },
    resume,
    finish(success: boolean) {
      guide(before => before?.id === id && before.phase === 'walking'
        ? { ...before, phase: success ? 'arrived' : 'blocked' } : before);
    },
  };
}
