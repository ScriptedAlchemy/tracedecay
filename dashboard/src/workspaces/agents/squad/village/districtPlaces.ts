import { squadHash } from '../layout.ts';
import type { RepositorySurvey } from '../model.ts';
import { type WorldMap, worldSlots } from './worldmap.ts';

type Home = [path: string, slot: number, observedAt: number, origin?: string];
type Edition = { checkout: string; head: string; observedAt: number; homes: Home[] };
const storageKey = 'tracedecay.districtPlaces.v1';
const maxEditions = 8, maxHomes = 256;
const gitTimestampPrecisionMs = 1000;
let history: Edition[] | undefined;

function opaqueKey(value: string) {
  return squadHash(value).toString(36) + '.' + squadHash('#' + value).toString(36);
}

function restore(): Edition[] {
  try {
    const data = window.localStorage.getItem(storageKey);
    if (!data || data.length > 128 * 1024) return [];
    const editions: unknown = JSON.parse(data);
    if (!Array.isArray(editions) || editions.length > maxEditions) return [];
    const id = (value: unknown) => typeof value === 'string' && /^[a-z0-9]{1,7}\.[a-z0-9]{1,7}$/.test(value);
    const valid = (value: number) => Number.isSafeInteger(value) && value >= 0;
    return editions.filter(e => e && Object.keys(e).length === 4 && id(e.checkout) && id(e.head) && valid(e.observedAt) &&
      Array.isArray(e.homes) && e.homes.length <= maxHomes && e.homes.every((h: unknown) =>
        Array.isArray(h) && (h.length === 3 || (h.length === 4 && id(h[3]))) &&
        id(h[0]) && valid(h[1]) && valid(h[2])));
  } catch {
    return [];
  }
}

function remember(edition: Edition) {
  history = [edition, ...(history ?? []).filter(e => e.checkout !== edition.checkout || e.head !== edition.head)]
    .slice(0, maxEditions);
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(history));
  } catch {
  }
}

function reservation(id: string, slot: number, at: number, origin?: string | null): Home {
  return origin ? [id, slot, at, origin] : [id, slot, at];
}

function relocate(homes: Map<string, Home>, survey: RepositorySurvey, visible: readonly string[]) {
  const moves = new Map<string, string | null>();
  const redirects = new Map<string, string | null | undefined>();
  const origins = new Map<string, string | null>();
  const present = new Set([...visible, ...survey.entries.map(e => e.path), ...survey.largest.map(e => e.path)].map(opaqueKey));
  for (const { from, to, before } of survey.changes) {
    const source = opaqueKey(from);
    const target = to === null ? null : opaqueKey(to);
    const unique = !redirects.has(source) && before === undefined && !present.has(source);
    redirects.set(source, unique ? target : undefined);
    if (target) origins.set(target, origins.has(target) ? null : source);

    const home = homes.get(source);
    if (!home || (before === undefined && present.has(source))) continue;
    if (before === null || (before !== undefined && home[2] >= before && home[2] < before + gitTimestampPrecisionMs)) {
      moves.delete(source);
    } else if (before === undefined || home[2] < before) {
      moves.set(source, target);
    }
  }
  // Working diffs always start at HEAD. Only follow a prior destination for a one-to-one move.
  for (const [target, source] of origins) {
    if (source && redirects.get(source) !== target) origins.set(target, null);
  }
  for (const [id, slot, at, origin] of homes.values()) {
    if (!origin || !redirects.has(origin) || origins.get(id) === origin) continue;
    const target = redirects.get(origin);
    if (!redirects.has(id) && !homes.has(origin) && !present.has(id) &&
        (target === null || (target && origins.get(target) === origin))) {
      moves.set(id, target);
    } else {
      homes.set(id, [id, slot, at]);
    }
  }
  if (!moves.size) return { homes, origins };
  const next = new Map<string, Home>();
  for (const [id, home] of homes) {
    const target = moves.get(id);
    if (target === undefined) next.set(id, home);
    else if (target && !next.has(target) && (!homes.has(target) || moves.has(target))) {
      next.set(target, reservation(target, home[1], survey.observedAt, origins.get(target)));
    }
  }
  return { homes: next, origins };
}

export function districtPlaces(scope: string, survey: RepositorySurvey, world: WorldMap,
  snapshot?: 'saved' | 'historical', provisional = false,
  anchor?: { plot: { key: string }; slot: number }): ReadonlyMap<string, number> {
  history ??= restore();
  const checkout = opaqueKey(JSON.stringify([scope, survey.checkoutId, survey.branch]));
  const head = opaqueKey(JSON.stringify(survey.head));
  const exact = history.find(e => e.checkout === checkout && e.head === head);
  const latest = history.find(e => e.checkout === checkout);
  const live = !snapshot && (!latest || latest.observedAt <= survey.observedAt);
  const prior = exact ?? (live ? latest : undefined);
  const previousHomes = new Map<string, Home>();
  for (const home of prior?.homes ?? []) {
    previousHomes.set(home[0], exact || !home[3] ? home : [home[0], home[1], home[2]]);
  }
  const { homes, origins } = live && survey.changes.length
    ? relocate(previousHomes, survey, world.order) : { homes: previousHomes, origins: undefined };

  const paths = new Map(world.order.map(path => [opaqueKey(path), path]));
  const capacity = Math.max(6, world.order.length);
  const previous = new Map<string, number>(), used = new Set<number>(), reserved = new Set<number>();
  if (anchor && anchor.slot < capacity) {
    previous.set(anchor.plot.key, anchor.slot);
    used.add(anchor.slot);
    reserved.add(anchor.slot);
  }
  for (const [id, slot] of homes.values()) {
    reserved.add(slot);
    const path = paths.get(id);
    if (path && !previous.has(path) && !used.has(slot)) {
      previous.set(path, slot);
      used.add(slot);
    }
  }
  if (reserved.size > used.size) {
    let vacant = 0;
    for (const [id, path] of paths) {
      if (homes.has(id)) continue;
      while (reserved.has(vacant)) vacant++;
      if (vacant >= capacity) break;
      previous.set(path, vacant++);
    }
  }
  const slots = worldSlots(world, capacity, previous);
  if (!live || provisional) return slots;
  for (const [id, path] of paths) {
    const home = homes.get(id);
    const origin = origins?.has(id) ? origins.get(id) : home?.[3];
    if (home?.[2] !== survey.observedAt || home?.[3] !== (origin ?? undefined)) {
      homes.set(id, reservation(id, home?.[1] ?? slots.get(path)!, survey.observedAt, origin));
    }
  }
  const unchanged = exact && exact === history[0] && exact.observedAt === survey.observedAt &&
      homes.size === exact.homes.length && exact.homes.every(home => homes.get(home[0]) === home);
  if (unchanged) return slots;
  if (homes.size > maxHomes) {
    const oldest = [...homes.values()].filter(([id]) => !paths.has(id)).sort((a, b) => a[2] - b[2]);
    for (const [id] of oldest.slice(0, homes.size - maxHomes)) homes.delete(id);
  }
  remember({ checkout, head, observedAt: survey.observedAt, homes: [...homes.values()].slice(-maxHomes) });
  return slots;
}
