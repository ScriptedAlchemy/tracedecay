import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ProjectTravel, TravelPlace } from '../model.ts';
import { landRows, type LandClaim } from './landClaims.ts';
import { claimLand, estateOf, regionTable, sharedRegions, type RegionTable } from './worldPlan.ts';

// A host with shared claims is the only authority on where a project stands.
// Without one, the plan lasts as long as this page and depends on the projects
// alone. This page's copies carry the world across a remount. Nothing is saved
// in the browser, where two devices would disagree.
const retired = ['tracedecay.bramblewick.land', 'tracedecay.bramblewick.regions'];
const plans = new Map<string, RegionTable>();
const claims = new Map<string, ReadonlyMap<string, LandClaim>>();
const maxScopes = 16;
const listeners = new Set<() => void>();
function watch(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function retain<T>(store: Map<string, T>, scope: string, value: T) {
  store.delete(scope);
  store.set(scope, value);
  if (store.size > maxScopes) store.delete(store.keys().next().value!);
  for (const listener of listeners) listener();
}
export function forgetRegions() {
  plans.clear();
  claims.clear();
}

const retryDelay = 10_000, deliveryDelay = 400, readers = 4;
/** Another repository can take over a checkout's place inside a project, and gets land of its own. A project keeps its land. */
const tenant = (place: TravelPlace) => place.within === undefined ? undefined : place.generation;
const noClaims: ReadonlyMap<string, LandClaim> = new Map();

export function useRegionLand(places: readonly TravelPlace[] | undefined, activeId: string,
  readLand: ProjectTravel['readLand'], homeRows: number) {
  // Land belongs to the registry. Scoping it to the active project would move every gate on a switch.
  const scope = JSON.stringify([...new Set(places?.map(place => place.group))].sort());
  const shared = !!readLand;
  const plan = useSyncExternalStore(watch, () => plans.get(scope));
  const known = useSyncExternalStore(watch, () => claims.get(scope)) ?? noClaims;
  const ids = JSON.stringify((places ?? []).map(place => place.id).sort());
  const generations = JSON.stringify((places ?? []).map(place => [place.id, tenant(place), !!place.closed]).sort());
  const listed = !!places?.some(place => place.id === activeId);
  // The projects whose place the host last failed to return, as one stable string.
  const [refused, setRefused] = useState('[]');
  const table = useMemo(() => {
    const members: string[] = JSON.parse(ids);
    if (shared) return sharedRegions(members.flatMap(id => known.has(id) ? [[id, known.get(id)!] as const] : []),
      (JSON.parse(refused) as string[]).filter(id => members.includes(id)));
    const planned = regionTable(members, plan);
    return listed ? claimLand(planned, activeId, homeRows) : planned;
  }, [shared, known, refused, plan, ids, listed, activeId, homeRows]);
  useLayoutEffect(() => {
    if (!shared && table !== plan && table.gates.size) retain(plans, scope, table);
  }, [shared, table, plan, scope]);
  useEffect(() => {
    try {
      for (const key of retired) window.localStorage.removeItem(key);
    } catch {
      // Private browsing never held a plan.
    }
  }, []);

  const read = useRef(readLand);
  useLayoutEffect(() => { read.current = readLand; });
  const ask = useRef<(id: string) => void>(() => {});
  // Annexes asked for and not answered yet, with the rows owned then. They outlive a lost request and a new list.
  const wanting = useRef(new Map<string, { rows: number; tenant: string | undefined }>());
  const answered = useRef({ scope: '', ids: new Map<string, string | undefined>() });
  const placed = useRef(places);
  useLayoutEffect(() => { placed.current = places; });
  useEffect(() => {
    if (!shared) return;
    const controller = new AbortController();
    const { signal } = controller;
    // A settled place never moves, so a longer list only asks for the places it adds.
    const listed = new Map(placed.current?.map(place => [place.id, tenant(place)]));
    const settled = new Map(answered.current.scope === scope
      ? [...answered.current.ids].filter(([id, generation]) => listed.has(id) && listed.get(id) === generation) : []);
    // A repository that takes over a place has land of its own. The old claim would place its doors where
    // the last one stood, and they would jump when the new claim arrives.
    const taken = new Set([...(answered.current.scope === scope ? answered.current.ids : [])]
      .filter(([id, generation]) => listed.has(id) && listed.get(id) !== generation).map(([id]) => id));
    const held = claims.get(scope);
    if (held && [...taken].some(id => held.has(id))) retain(claims, scope, new Map([...held].filter(([id]) => !taken.has(id))));
    answered.current = { scope, ids: settled };
    // A closed entrance leads to no streets, so it needs no land.
    const closed = new Set(placed.current?.flatMap(place => place.closed ? [place.id] : []));
    for (const [id, { tenant }] of wanting.current)
      if (!listed.has(id) || listed.get(id) !== tenant) wanting.current.delete(id);
    const queue = [...listed.keys()].filter(id => (!settled.has(id) || wanting.current.has(id)) && !closed.has(id))
      .map(id => ({ id, more: false }));
    // Request land for the active project first. On a new coast it then gets the place nearest the quay.
    // Checkouts inside a project come after every project.
    const inner = new Set(placed.current?.flatMap(place => place.within === undefined ? [] : [place.id]));
    queue.sort((a, b) => Number(b.id === activeId) - Number(a.id === activeId) || Number(inner.has(a.id)) - Number(inner.has(b.id)));
    const missed = new Set<string>();
    // One request per place at a time, so an older claim can never follow a newer one.
    const reading = new Set<string>();
    let running = 0, limit = 1, timer: ReturnType<typeof setTimeout> | undefined;
    // Every published claim restarts the streets around the walker, so those of many small checkouts arrive together.
    const arrived = new Map<string, LandClaim>();
    let delivery: ReturnType<typeof setTimeout> | undefined;
    function deliver() {
      clearTimeout(delivery);
      delivery = undefined;
      const before = claims.get(scope) ?? noClaims;
      const changed = [...arrived].filter(([id, claim]) => JSON.stringify(before.get(id)) !== JSON.stringify(claim));
      arrived.clear();
      if (changed.length) retain(claims, scope, new Map([...before, ...changed]));
    }
    async function next() {
      const [request] = queue.splice(queue.findIndex(({ id }) => !reading.has(id)), 1);
      const { id, more } = request!;
      running++;
      reading.add(id);
      try {
        const claim = await read.current!(id, more ? { more } : {}, signal);
        if (signal.aborted) return;
        missed.delete(id);
        if (claim.land.length) settled.set(id, listed.get(id));
        arrived.set(id, claim);
        const wanted = wanting.current.get(id);
        // A lost reply can follow a granted annex. Only a claim that did not grow asks for one.
        if (more || (wanted && landRows(claim.land) > wanted.rows)) wanting.current.delete(id);
        else if (wanted) queue.push({ id, more: true });
        if (inner.has(id) && !more) delivery ??= setTimeout(deliver, deliveryDelay);
        else deliver();
      } catch {
        if (signal.aborted) return;
        missed.add(id);
        timer ??= setTimeout(() => {
          timer = undefined;
          for (const id of missed) queue.push({ id, more: false });
          pump();
        }, retryDelay);
      } finally {
        running--;
        reading.delete(id);
        limit = readers;
      }
      setRefused(JSON.stringify([...missed].sort()));
      pump();
    }
    function pump() {
      while (running < limit && queue.some(({ id }) => !reading.has(id))) void next();
    }
    ask.current = id => {
      // A read of the same place that is queued, under way or waiting to be retried asks for the annex when it is answered.
      if (reading.has(id) || missed.has(id) || queue.some(request => request.id === id)) return;
      queue.push({ id, more: true });
      pump();
    };
    pump();
    return () => {
      controller.abort();
      clearTimeout(timer);
      if (delivery) deliver();
      ask.current = () => {};
    };
  }, [shared, scope, generations, activeId]);

  const asked = useRef(new Map<string, number>());
  const settled = !shared || !listed || !!table.land.get(activeId)?.length;
  return {
    table,
    shared,
    /** The active project has its permanent place. Until then no door of it may be drawn. */
    settled,
    /** A reply may place only the gate. No street can be reached on that claim. */
    unplaced: !settled && known.has(activeId),
    failed: shared && (JSON.parse(refused) as string[]).includes(activeId),
    /** Changes when a claim does, so placed streets can follow it. */
    stamp: useMemo(() => shared ? JSON.stringify([...table.land]) : '', [shared, table]),
    latest: (id: string) => shared ? estateOf(table, id) : (plans.get(scope) ?? table).land.get(id),
    /** Secure land before a page is placed. The estate a project already owns never moves. */
    claim(id: string, rows: number): RegionTable {
      if (!places?.some(place => place.id === id)) return table;
      if (!shared) {
        const before = regionTable(places.map(place => place.id), plans.get(scope));
        const next = claimLand(before, id, rows);
        if (next !== plans.get(scope)) retain(plans, scope, next);
        return next;
      }
      const owned = landRows(table.land.get(id) ?? []);
      // An unread census may become readable. A refused annex is not asked for twice.
      if (table.land.has(id) && owned < rows && (!owned || asked.current.get(id) !== owned)) {
        asked.current.set(id, owned);
        wanting.current.set(id, { rows: owned, tenant: tenant(places.find(place => place.id === id)!) });
        ask.current(id);
      }
      return table;
    },
  };
}
