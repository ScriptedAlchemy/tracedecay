import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { navigationNotice, actorLabel, sessionDiscriminators, type Actor, type AttentionRequest, type ProjectTravel, type RepositoryEntry, type RepositorySurvey,
  type Squad, type TravelPlace } from '../model.ts';
import { agentWord, agentWork, requestWords } from '../agentState.ts';
import { gateAddress, type DistrictSite } from './coastalDistrict.ts';
import { currentHomes } from './history.ts';
import { residentPosts, type ResidentPost } from './residentTravel.ts';
import { working, type Resident } from './residents.ts';
import type { useRegionWalk } from './RegionWalk.tsx';
import type { TownRoster } from './townFacts.ts';
import { callText } from './workState.ts';

/** One neighbor is read at a time, and each no more often than this. */
export const lifeInterval = 10_000;
const waitingInterval = 2_000, refusedInterval = 60_000, rosterLimit = 8;

function squadResidents(squad: Squad): Resident[] {
  const homes = currentHomes(squad.actors), { work } = agentWork(squad);
  return squad.actors.map(actor => {
    const { active, requests } = work.get(actor.id)!;
    return { actor, home: homes.get(actor.id)!, place: 0, active, requests: requests.length,
      ...(requests[0] && { asked: requests[0].at, wants: requestWords(requests[0]).wants }) };
  });
}

function distinct(requests: readonly AttentionRequest[]) {
  return [...new Map(requests.map(row => [JSON.stringify([row.owner.threadId, row.owner.requestId]), row])).values()];
}

/** What a neighbour's gate may count, given how much of its roster was read. */
export function squadRoster({ squad, people }: Pick<Roster, 'squad' | 'people'>): TownRoster | undefined {
  const { actors, requests } = squad.coverage;
  if (actors === 'unavailable') return;
  return { people, partial: actors === 'partial', partialRequests: requests === 'partial',
    requests: requests === 'unavailable' ? undefined : distinct(squad.requests).length };
}

type Neighbor = { project: TravelPlace; key: string; survey: RepositorySurvey; sites: DistrictSite[] };
type Roster = { revision: number; squad: Squad; people: Resident[]; live: boolean };
/** `unavailable` means this host cannot supply the project's agents. */
type Held = Roster | 'unavailable';
type Reader = NonNullable<ProjectTravel['readRegionSquad']>;

const projectKey = ({ id, generation }: TravelPlace) => JSON.stringify([id, generation]);

export type RegionLife = ReturnType<typeof useRegionLife>;

/**
 * Agents of the projects whose streets are loaded around the walker. Losing a
 * street, a project or its authorization drops the agents and the pending read.
 * Hidden agents are still read, because a denied read is what withdraws a project's streets.
 */
export function useRegionLife(read: Reader | undefined, region: Pick<ReturnType<typeof useRegionWalk>, 'directories' | 'withdraw'>,
  shown: boolean, town: RefObject<HTMLElement | null>) {
  const { directories } = region;
  const neighbors = useMemo(() => {
    const found = new Map<string, Neighbor>();
    for (const { site, street, survey } of directories.values()) {
      const near = found.get(street.project.id);
      if (near) near.sites.push(site);
      else found.set(street.project.id, { project: street.project, key: projectKey(street.project), survey, sites: [site] });
    }
    return found;
  }, [directories]);
  const visited = JSON.stringify([...neighbors.values()].map(({ project, key }) => [project.id, key]).sort());
  const [held, hold] = useState<{ read: Reader | undefined; rosters: ReadonlyMap<string, Held> }>({ read, rosters: new Map() });
  const rosters = useRef(held.rosters);
  const due = useRef<{ read: Reader | undefined; at: Map<string, number> }>({ read, at: new Map() });
  const withdraw = useRef(region.withdraw);
  useEffect(() => { withdraw.current = region.withdraw; });
  useEffect(() => {
    const places = JSON.parse(visited) as [string, string][];
    if (due.current.read !== read) due.current = { read, at: new Map() };
    const { at } = due.current;
    const near = new Set(places.map(([, key]) => key));
    function publish(next: ReadonlyMap<string, Held>) {
      rosters.current = next;
      hold({ read, rosters: next });
    }
    // Nothing about a project outlives its streets or the reader that disclosed it.
    const kept = held.read === read ? [...rosters.current].filter(([key]) => near.has(key)) : [];
    if (kept.length !== rosters.current.size || held.read !== read) publish(new Map(kept));
    if (!read || !places.length || !town.current) return;
    const doc = town.current.ownerDocument;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let busy = false;
    function save(key: string, roster?: Held) {
      const next = new Map(rosters.current);
      if (roster) next.set(key, roster);
      else next.delete(key);
      publish(next);
    }
    async function next() {
      clearTimeout(timer);
      if (busy || signal.aborted || doc.hidden) return;
      const [id, key] = places.reduce((a, b) => (at.get(b[1]) ?? 0) < (at.get(a[1]) ?? 0) ? b : a);
      const wait = (at.get(key) ?? 0) - Date.now();
      if (wait > 0) {
        timer = setTimeout(next, wait);
        return;
      }
      busy = true;
      const last = rosters.current.get(key), known = last === 'unavailable' ? undefined : last;
      const reply = await read!(id, known?.revision, signal).catch(() => ({ state: 'waiting' } as const));
      busy = false;
      if (signal.aborted) return;
      at.set(key, Date.now() + (reply.state === 'waiting' ? waitingInterval
        : reply.state === 'denied' || reply.state === 'unavailable' ? refusedInterval : lifeInterval));
      if (reply.state === 'ready') save(key, { ...reply, people: squadResidents(reply.squad), live: !reply.squad.coverage.stale });
      else if (reply.state === 'denied') {
        save(key);
        withdraw.current(id);
      } else if (reply.state === 'unavailable') save(key, 'unavailable');
      else if (known) save(key, { ...known, live: reply.state === 'unchanged' && !known.squad.coverage.stale });
      void next();
    }
    const resume = () => void next();
    doc.addEventListener('visibilitychange', resume);
    void next();
    return () => {
      controller.abort();
      clearTimeout(timer);
      doc.removeEventListener('visibilitychange', resume);
    };
  }, [read, visited, town]);

  return useMemo(() => {
    const posts: ResidentPost[] = [];
    const projects = new Map<string, Neighbor & { roster: Held | undefined; posts: ResidentPost[] }>();
    if (read && shown) for (const [id, neighbor] of neighbors) {
      const roster = held.read === read ? held.rosters.get(neighbor.key) : undefined;
      const own = roster && roster !== 'unavailable' && roster.live ? residentPosts(roster.people, neighbor.sites, neighbor.survey, id) : [];
      posts.push(...own);
      projects.set(id, { ...neighbor, roster, posts: own });
    }
    return { posts, projects };
  }, [read, shown, neighbors, held]);
}

/** Each running call on its own line. A call that names no file is never given a place. One that waits for a request says what is asked. */
export function RunningWork({ row }: { row: Resident }) {
  if (row.requests) return row.wants && <small>{row.wants}</small>;
  return row.active.map(call => <small key={call.id}>{callText(call)}</small>);
}

const urgency = (row: Resident) => row.requests ? 3 : row.actor.status === 'failed' ? 2 : working(row) ? 1 : 0;

/** The agents of a visited project, at its gate or at one of its file doors. */
export function RegionAgents({ life, project, door, entry, walk, open, openSource, openRequest }: {
  life: RegionLife; project: TravelPlace; door: string; walk: (key: string) => void; open: ((id: string) => void) | undefined;
  /** The file or folder behind this door. */
  entry?: RepositoryEntry | undefined;
  openSource?: ProjectTravel['openSource']; openRequest?: ProjectTravel['openRequest'];
}) {
  const [opening, setOpening] = useState<'pending' | { message: string }>();
  // T3 shows the file or request over this world, and gives focus back to the button it was opened from.
  const latest = useRef(0);
  async function over(show: () => Promise<void>) {
    const attempt = ++latest.current;
    setOpening('pending');
    // A later choice replaces one that is still opening. Only the last one reports.
    try {
      await show();
      if (attempt === latest.current) setOpening(undefined);
    } catch (cause) {
      if (attempt !== latest.current) return;
      const message = navigationNotice(cause, 'T3 could not open it. Try again.');
      setOpening(message ? { message } : undefined);
    }
  }
  const near = life.projects.get(project.id);
  if (!near) return;
  const { roster, posts } = near;
  if (!roster) return <small role="status">Reading agents…</small>;
  if (roster === 'unavailable') return <small>Agents unavailable for this project.</small>;
  if (!roster.live) return <small role="status">The agents shown here are out of date. Reading again…</small>;
  const { squad, people } = roster;
  const atGate = door === gateAddress(project.id);
  const visits = new Map(posts.map(({ row, visit }) => [row.actor.id, visit]));
  const names = sessionDiscriminators(squad.actors);
  const rows = people.filter(row => atGate ? !row.actor.retained : visits.get(row.actor.id)?.key === door)
    .sort((a, b) => urgency(b) - urgency(a) || (a.actor.id < b.actor.id ? -1 : 1));
  const { work, unowned } = agentWork(squad);
  const unattributed = atGate ? unowned : [];
  const file = entry && !entry.folder ? entry.path : undefined;
  // T3 opens a file through a thread that works in the same checkout.
  const reads = ({ actor }: Resident) => !actor.retained && !!actor.threadId && !!actor.checkout?.digest &&
    actor.checkout.id === near.survey.checkoutId;
  const reader = file && openSource ? (rows.find(reads) ?? people.find(reads))?.actor : undefined;
  if (!rows.length && !unattributed.length && !file) return atGate ? <small>No agents in this project yet.</small> : undefined;
  const fileButton = (actor: Actor, path: string) => openSource && <button type="button"
    onClick={() => void over(() => openSource(project.id, actor, path))}>Open {path}</button>;
  const request = (asked: AttentionRequest) => {
    const { owner } = asked, { wants, about } = requestWords(asked);
    return <div key={JSON.stringify([owner.threadId, owner.requestId])}>
    <small>{[wants, about].filter(Boolean).join(' · ')}</small>
    {openRequest && <button type="button"
      onClick={() => void over(() => openRequest(owner))}>Open request</button>}
  </div>;
  };
  return <div className="td-region-life" role="group" aria-label={'Agents in ' + project.label}>
    {file && openSource && (reader ? fileButton(reader, file)
      : <small>No thread works in this checkout, so T3 cannot open its files.</small>)}
    {rows.slice(0, rosterLimit).map(row => {
      const { actor } = row, visit = visits.get(actor.id), name = actorLabel(actor, names);
      return <div key={actor.id} role="group" aria-label={name}>
        <b>{[name, agentWord(row)].filter(Boolean).join(' · ')}</b>
        <small>{[actor.checkout?.branch, visit ? visit.reason + ' · ' + visit.path : 'Work location not shown here'].filter(Boolean).join(' · ')}</small>
        {!row.requests && <RunningWork row={row} />}
        {work.get(actor.id)!.requests.map(request)}
        {visit && visit.key !== door && <button type="button" onClick={() => walk(visit.key)}>Walk to {visit.path}</button>}
        {visit?.path && visit.path !== file && reads(row) && fileButton(actor, visit.path)}
      </div>;
    })}
    {rows.length > rosterLimit && <small>{rows.length - rosterLimit} more in this project’s workspace</small>}
    {unattributed.length > 0 && <small>{unattributed.length} {unattributed.length === 1 ? 'request needs' : 'requests need'} you, from no known agent</small>}
    {openRequest && unattributed.slice(0, rosterLimit).map(request)}
    {squad.coverage.actors !== 'complete' && <small>More agents may exist</small>}
    {opening === 'pending' && <small role="status">Opening in T3…</small>}
    {opening && opening !== 'pending' && <small role="alert">{opening.message}</small>}
    {!openSource && <small>T3 opens this project’s source and requests from its own workspace.</small>}
    {!openSource && !atGate && open && <button type="button" onClick={() => open(project.id)}>Open workspace · {project.label}</button>}
  </div>;
}
