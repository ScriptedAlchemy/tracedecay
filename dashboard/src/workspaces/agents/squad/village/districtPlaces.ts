import { squadHash } from '../layout.ts';
import type { RepositorySurvey } from '../model.ts';
import { type WorldMap, worldSlots } from './worldmap.ts';

type Home = [path: string, slot: number, observedAt: number];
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
        Array.isArray(h) && h.length === 3 && id(h[0]) && valid(h[1]) && valid(h[2])));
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

function relocate(homes: Map<string, Home>, survey: RepositorySurvey, visible: readonly string[]) {
  const moves = new Map<string, string | null>();
  const present = new Set([...visible, ...survey.entries.map(e => e.path), ...survey.largest.map(e => e.path)]);
  for (const { from, to, before } of survey.changes) {
    const source = opaqueKey(from);
    const home = homes.get(source);
    if (!home) continue;
    if (before === undefined && present.has(from)) continue;
    if (before === null || (before !== undefined && home[2] >= before && home[2] < before + gitTimestampPrecisionMs)) {
      moves.delete(source);
    } else if (before === undefined || home[2] < before) {
      moves.set(source, to === null ? null : opaqueKey(to));
    }
  }
  if (!moves.size) return homes;
  const next = new Map<string, Home>();
  for (const [id, home] of homes) {
    const target = moves.get(id);
    if (target === undefined) next.set(id, home);
    else if (target && !next.has(target) && (!homes.has(target) || moves.has(target))) {
      next.set(target, [target, home[1], survey.observedAt]);
    }
  }
  return next;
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
  let homes = new Map(prior?.homes.map(home => [home[0], home]));
  if (live && survey.changes.length) homes = relocate(homes, survey, world.order);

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
    if (home?.[2] !== survey.observedAt) homes.set(id, [id, home?.[1] ?? slots.get(path)!, survey.observedAt]);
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
