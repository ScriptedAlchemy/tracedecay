import { useLayoutEffect, useRef } from 'react';
import { useScopedRef, useScopedState } from '../scopedState.ts';
import type { MapQuery, ProjectWork, RepositorySurvey, ProjectTravel, TravelPlace } from '../model.ts';
import { actorLabel } from '../model.ts';
import type { Resident } from './residents.ts';
import { residentThread } from './walkPeople.ts';
import type { CoastalSurvey } from './CoastalWalk.tsx';
import { fileAddress } from './coastalDistrict.ts';
import { ownerOf } from './members.ts';
import { locateStreet, observedDestination, surveyAuthority, type Course, type Journey, type RoomAddress } from './threadTravel.ts';

type Visit = { actor: string; file: string | undefined; at: number | undefined };
type Guidance = {
  id: string;
  phase: 'walking' | 'arrived' | 'blocked';
  checkedAt: number | undefined;
  course?: Course;
  room?: RoomAddress;
  failure?: RouteFailure;
};

/** Every reason a file route can fail. Only these words are shown, never an error's own text. */
export const routeFailures = {
  survey: 'The street survey could not be read.',
  lookup: 'The file lookup could not be read.',
  timeout: 'The file lookup took too long.',
  denied: 'Access to this checkout was withdrawn.',
  changed: 'The checkout changed during the lookup.',
  missing: 'No file at this path in the checkout.',
  unverified: 'The file’s door could not be verified.',
  unsupported: 'These streets have no file lookup.',
  resident: 'This resident has no known door.',
  road: 'No footpath reaches this door yet.',
} as const;
export type RouteFailure = keyof typeof routeFailures;

// A busy checkout can fail one survey and answer the next. The streets and the
// census already read again, so one lost lookup must not end the search.
const lookupDelays = [400, 1600];
export const pause = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});
async function lookUp(path: string, root: RepositorySurvey, read: NonNullable<ProjectWork['readMap']>, signal: AbortSignal) {
  const authority = surveyAuthority(root);
  for (let tries = 0; ; tries++) {
    let page: RepositorySurvey | undefined;
    try {
      const street = await locateStreet(path, root, async (query, signal) => page = await read(query, signal), signal);
      if (street) return { street };
      const failure: RouteFailure = !page ? 'missing'
        : surveyAuthority(page) !== authority ? 'changed'
        : page.entries.some(entry => !entry.folder && entry.path === path) ? 'unverified' : 'missing';
      return { failure };
    } catch (error) {
      signal.throwIfAborted();
      const code = error instanceof Error && (error.cause as { code?: unknown } | undefined)?.code;
      if (code === 'forbidden' || code === 'invalid-scope') return { failure: 'denied' as const };
      const delay = lookupDelays[tries];
      if (delay === undefined) return { failure: code === 'deadline' ? 'timeout' as const : 'lookup' as const };
      await pause(delay, signal);
      signal.throwIfAborted();
    }
  }
}
type Input = {
  /** Counts the threads handed to this world. Each one is a journey of its own. */
  leg?: number;
  journey?: Journey | undefined;
  destination?: string | undefined;
  following: string | undefined;
  thread: string | undefined;
  followDigest: string | undefined;
  people: readonly Resident[];
  suspended: boolean;
  /** The door where the walker stands. */
  standing: () => string | undefined;
  work: ProjectWork | undefined;
  owner: Resident | undefined;
  neighbors: readonly Resident[];
  survey: CoastalSurvey | undefined;
  value: RepositorySurvey | undefined;
  travel: ProjectTravel | undefined;
  names: ReadonlyMap<string, string>;
  homes: ReadonlyMap<string, string> | undefined;
  enter: (page: RepositorySurvey, query: MapQuery) => void;
  /** Load the street of a file in another checkout of this project, and return its door. */
  find: (place: TravelPlace, path: string, signal: AbortSignal) => Promise<string | undefined>;
};

export function useThreadTravel({ leg = 0, journey, destination, following, thread, followDigest, people, suspended, standing, work, owner, neighbors, survey, value,
  travel, names, homes, enter, find }: Input) {
  const explicit = following !== undefined;
  const reader = survey?.nearby?.reader;
  const portable = !!value && !survey && value === work?.residentSurvey;
  const withoutMap = explicit && !work?.readMap && !survey && !portable;
  const stay = String(leg);
  const signal = work?.operator;
  const lastWork = owner && observedDestination(owner, value?.head);
  // The tab displaced on arrival is a starting point. Newer observed work
  // takes precedence, even if the old file is still open behind the game.
  function displaced(): Visit | undefined {
    if (work?.followFile && owner) return { actor: owner.actor.id, file: work.followFile, at: lastWork?.at };
  }
  const [visit, setVisit] = useScopedState(stay, displaced);
  // Until the first roster arrives there is no resident to start from.
  const arriving = !!work?.arriving;
  const [waiting, wait] = useScopedState(stay, () => arriving);
  if (waiting && !arriving) {
    wait(false);
    setVisit(displaced());
  }
  const [paused, pause] = useScopedState(stay, () => false);
  const [guidance, guide] = useScopedState<Guidance | undefined>(stay, () => undefined);
  const [attempt, retry] = useScopedState(stay, () => 0);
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
    // Whoever opens the file of the house they are in stays in its room.
    if (paused && (!file || !value || standing() !== fileAddress(value.checkoutId, file))) resume();
  }, [journey, owner?.actor.id, subagent, file]);

  // A missing or archived resident must never redirect the player to the host.
  const target = explicit ? people.find(r => r.actor.id === following && !!thread && residentThread(r) === thread &&
    r.actor.checkout?.digest === followDigest && !r.actor.retained)
    : !visit || visit.actor === owner?.actor.id ? owner : neighbors.find(r => r.actor.id === visit.actor);
  const actor = target?.actor;
  const observation = target === owner ? lastWork : target && observedDestination(target, value?.head);
  const selected = destination || (!explicit && visit?.at === observation?.at && visit?.file);
  const observationAt = !selected && observation?.path ? observation.at : undefined;
  const refresh = survey?.refresh;
  const latest = useRef({ enter, find, observationAt, refresh });
  useLayoutEffect(() => { latest.current = { enter, find, observationAt, refresh }; });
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
  const initial = useScopedRef(stay, () => targetId);
  if (waiting) initial.current = targetId;
  const automatic = !!(explicit || destination || journey?.switched || visit || initial.current !== targetId || attempt);
  // A refresh may replace the checkout or remove a working file without a new observation.
  // Revalidate an existing course without turning the initial survey into an automatic visit.
  const id = JSON.stringify([targetId, value && surveyAuthority(value)]);
  const hasSurvey = !!survey?.value;
  // A path inside a member checkout is that checkout's file, even when this one has the same path.
  const inner = path && value && (destination || !mismatch) ? ownerOf(travel?.places, travel?.currentId, path, value.checkoutId) : undefined;
  const present = !path || !!inner || value?.entries.some(entry => (!entry.folder || entry.repository) && entry.path === path);
  const freshAfterBlock = guidance?.phase === 'blocked' && observationAt !== undefined &&
    (guidance.checkedAt === undefined || observationAt > guidance.checkedAt);
  const current = guidance?.id === id && !freshAfterBlock && (!guidance.course || present) ? guidance : undefined;
  const via = !explicit && journey?.projectChanged && !guidance && !attempt && travel?.currentId &&
    travel.places?.some(p => p.id === travel.currentId) ? JSON.stringify(['project', travel.currentId]) : undefined;
  const error = survey?.error;
  const enabled = explicit || !!destination || (!!journey && !!owner && owner.actor.id === work?.currentActorId);
  const unknown = explicit && !target;
  const pending = !unknown && !suspended && enabled && automatic && !paused && !current;
  // Replaced survey pages with the same authority must leave the retry timer running.
  useLayoutEffect(() => {
    if (unknown) {
      guide(undefined);
      return;
    }
    if (!pending) return;
    const checkedAt = latest.current.observationAt;
    const blocked = (failure: RouteFailure) => guide({ id, checkedAt, phase: 'blocked', failure });
    const go = (to: string) => guide({ id, checkedAt, phase: 'walking', course: { to, ...(via && { via }) }, ...(room && { room }) });
    if (error) return blocked('survey');
    if (deniedLocation || (!destination && (!actor || (!explicit && !home)))) return blocked('resident');
    // With no map service an assigned home is all we can offer. Never use
    // that fallback to conceal a denied, stale, or mismatched lookup.
    if (withoutMap) return local && home ? go(home) : blocked('resident');
    if (!value) {
      if (hasSurvey) blocked('changed');
      else if (!reader) blocked('unsupported');
      return;
    }
    if (inner) {
      if (inner.place.closed) return blocked('missing');
      const controller = new AbortController();
      const { signal } = controller;
      void latest.current.find(inner.place, inner.path, signal).then(door => {
        if (!signal.aborted) door ? go(door) : blocked('missing');
      }, () => { if (!signal.aborted) blocked('lookup'); });
      return () => controller.abort();
    }
    if (!destination && (explicit || path) && (value.source || mismatch)) return blocked(mismatch ? 'changed' : 'unsupported');
    if (!path) return home ? go(home) : blocked('resident');
    if (portable) return present ? go(fileAddress(value.checkoutId, path)) : blocked('missing');
    if (!reader || value.source === 'workspace') return blocked('unsupported');
    const controller = new AbortController();
    const { signal } = controller;
    void lookUp(path, value, reader.read, signal).then(({ street, failure }) => {
      if (signal.aborted) return;
      if (!street) {
        blocked(failure);
        // A newer survey starts the search again from the checkout as it is now.
        if (failure === 'changed') latest.current.refresh?.();
        return;
      }
      latest.current.enter(street.page, street.query);
      go(fileAddress(value.checkoutId, path));
    }, () => { if (!signal.aborted) blocked('lookup'); });
    return () => controller.abort();
  }, [id, pending, unknown, error, deniedLocation, reader, destination, hasSurvey, path, home, actor?.id, via, portable, present,
    inner?.place.id, inner?.place.closed, inner?.path]);

  if (!enabled || !automatic) return;
  const phase = paused ? 'paused' : unknown ? 'unknown' : current?.phase ?? 'finding';
  const name = destination || (actor ? actorLabel(actor, names) : 'resident');
  return {
    name, reason, phase, problem, explicit, failure: phase === 'blocked' ? current?.failure : undefined,
    target: destination ? undefined : target, path,
    course: phase === 'walking' ? current?.course : undefined,
    destination: phase === 'walking' || phase === 'arrived' ? current?.course?.to : undefined,
    room: phase === 'arrived' ? current?.room : undefined,
    cancel() { pause(true); },
    resume,
    finish(success: boolean) {
      guide(before => before?.id === id && before.phase === 'walking'
        ? { ...before, phase: success ? 'arrived' : 'blocked', ...(!success && { failure: 'road' as const }) } : before);
    },
  };
}
