import { useLayoutEffect, useRef, useState } from 'react';
import type { MapQuery, ProjectWork, RepositorySurvey, ProjectTravel } from '../model.ts';
import { actorLabel } from '../model.ts';
import type { Resident } from './residents.ts';
import type { CoastalSurvey } from './CoastalWalk.tsx';
import { locateStreet, observedDestination, type Course, type RoomAddress } from './threadTravel.ts';

type Visit = { actor: string; file: string | undefined; at: number | undefined };
type Guidance = {
  id: string;
  phase: 'walking' | 'arrived' | 'blocked';
  course?: Course;
  room?: RoomAddress;
};
type Location = { directory: string; offset: number };
type Input = {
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

export function useThreadTravel({ work, owner, neighbors, survey, value, travel, names, homes, enter }: Input) {
  const journey = work?.journey;
  const signal = work?.operator;
  const lastWork = owner && observedDestination(owner);
  // The tab displaced on arrival is a starting point. Newer observed work
  // takes precedence, even if the old file is still open behind the game.
  const [visit, setVisit] = useState<Visit | undefined>(() => {
    if (work?.followFile && owner) return { actor: owner.actor.id, file: work.followFile, at: lastWork?.at };
  });
  const [paused, pause] = useState(false);
  const [guidance, guide] = useState<Guidance>();
  const [attempt, retry] = useState(0);
  const enterStreet = useRef(enter);
  useLayoutEffect(() => { enterStreet.current = enter; });

  // Keep the last explicit T3 selection when its short-lived focus signal expires.
  const subagent = signal?.targetActorId;
  const file = signal?.path;
  useLayoutEffect(() => {
    if (!journey || !owner || (!subagent && !file)) return;
    setVisit({ actor: subagent ?? owner.actor.id, file, at: lastWork?.at });
    pause(false);
  }, [journey, owner?.actor.id, subagent, file]);

  const target = !visit || visit.actor === owner?.actor.id
    ? owner : neighbors.find(r => r.actor.id === visit.actor);
  const actor = target?.actor;
  const observation = target === owner ? lastWork : target && observedDestination(target);
  const selected = visit?.at === observation?.at && visit?.file;
  const remembered = !visit && journey?.room;
  const room = remembered && remembered.checkoutId === actor?.checkout?.id && remembered.head === value?.head &&
    (!observation || observation.path === remembered.path) ? remembered : undefined;
  const path = selected || observation?.path || room?.path;
  const reason = selected ? 'Selected file' : observation?.reason ?? (room ? 'Last visit' : 'Home');
  const home = actor && homes?.get(actor.id);
  const id = JSON.stringify([actor?.id, actor?.checkout?.id, actor?.checkout?.branch, path, home, attempt]);
  const initial = useRef(id);
  const automatic = !!(journey?.switched || visit || initial.current !== id || attempt);
  const current = guidance?.id === id ? guidance : undefined;
  const via = journey?.projectChanged && !guidance && !attempt && travel?.currentId &&
    travel.places?.some(p => p.id === travel.currentId) ? JSON.stringify(['project', travel.currentId]) : undefined;
  const read = survey?.nearby?.read;
  const error = survey?.error;
  const enabled = !!journey && !!owner && owner.actor.id === work?.currentActorId;
  const pending = enabled && automatic && !paused && !current;
  useLayoutEffect(() => {
    if (!pending) return;
    const blocked = () => guide({ id, phase: 'blocked' });
    if (!actor || !home || error) return blocked();
    if (!value) {
      if (survey?.value || !read) blocked();
      return;
    }
    const go = (to: string) => guide({ id, phase: 'walking', course: { to, ...(via && { via }) }, ...(room && { room }) });
    if (!path) return go(home);
    if (!read || value.source || value.checkoutId !== actor.checkout?.id || value.branch !== actor.checkout.branch)
      return blocked();
    const controller = new AbortController();
    const { signal } = controller;
    void locateStreet(path, value, read, signal).then(street => {
      if (signal.aborted) return;
      if (!street) return blocked();
      enterStreet.current(street.page, street.query, street.parents);
      go(JSON.stringify(['path', value.checkoutId, path]));
    }).catch(() => { if (!signal.aborted) blocked(); });
    return () => controller.abort();
  }, [id, pending, error, read, value, survey?.value, path, home, actor?.id, via]);

  if (!enabled || !automatic) return;
  const phase = paused ? 'paused' : current?.phase ?? 'finding';
  const name = actor ? actorLabel(actor, names) : 'resident';
  return {
    name, reason, phase, target, path,
    course: phase === 'walking' ? current?.course : undefined,
    destination: !paused ? current?.course?.to : undefined,
    room: phase === 'arrived' ? current?.room : undefined,
    cancel() { pause(true); },
    resume() { retry(n => n + 1); pause(false); },
    finish(success: boolean) {
      guide(before => before?.id === id && before.phase === 'walking'
        ? { ...before, phase: success ? 'arrived' : 'blocked' } : before);
    },
  };
}
