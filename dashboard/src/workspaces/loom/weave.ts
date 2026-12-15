import type {
  JourneyEvent, JourneyLane, JourneyProjection, JourneyRelation, SceneWindow,
} from '../../viz/temporal/types.ts';
import { fittedWindow } from './tracks.ts';

/** A child's end inside a parent's lifetime proves neither delivery nor return. */
export function supportedJourney(page: JourneyProjection): JourneyProjection {
  return {
    ...page,
    relations: page.relations.filter(link =>
      link.kind === 'spawn' || link.grade === 'exact' || link.grade === 'explicit'),
    gaps: page.gaps.map(gap => gap.kind === 'handoff_unavailable'
      ? { ...gap, detail: 'No session-bound handoff or result was served. Overlapping lifetimes do not establish a return.' }
      : gap),
  };
}

export function datedStops(page: JourneyProjection) {
  return page.events
    .filter((event): event is JourneyEvent & { time: number } => event.time !== null)
    .sort((a, b) => a.time - b.time || (a.laneId === b.laneId ? a.sequence - b.sequence : 0));
}

export interface Thread {
  lane: JourneyLane;
  fork: JourneyRelation | undefined;
  rank: number;
  home: number;
}

/** Keep the largest measured delegation close to the centre. All ranks and
 * curves depend on the loaded page, never on how far replay has advanced. */
export function weaveThreads(page: JourneyProjection): Thread[] {
  const forks = new Map<string, JourneyRelation>();
  const children = new Map<string, number>();
  for (const link of page.relations) {
    if (link.kind !== 'spawn' || link.grade === 'ambiguous') continue;
    forks.set(link.toLaneId, link);
    children.set(link.fromLaneId, (children.get(link.fromLaneId) ?? 0) + 1);
  }
  const span = (lane: JourneyLane) => (lane.end ?? lane.start) - lane.start;
  const lanes = [...page.lanes].sort((a, b) =>
    Number(span(b) > 0) - Number(span(a) > 0)
    || (children.get(b.id) ?? 0) - (children.get(a.id) ?? 0)
    || span(b) - span(a));
  const centre = lanes[0]?.id;
  // Neighbours on the first few tiers are actual branches of this session.
  const near = (lane: JourneyLane) => lane.id === centre ? 2 : Number(forks.get(lane.id)?.fromLaneId === centre);
  lanes.sort((a, b) => near(b) - near(a));
  const threads = lanes.map((lane, rank) => ({ lane, rank, fork: forks.get(lane.id), home: .5 }));
  // Give each family a band. Earlier long runs peel to the outside, leaving
  // space on both sides of the parent for subsequent forks.
  const families = new Map<string, Thread[]>();
  for (const thread of threads) {
    if (!thread.fork) continue;
    const parent = thread.fork.fromLaneId;
    const family = families.get(parent) ?? [];
    family.push(thread);
    families.set(parent, family);
  }
  const placed = new Set<string>();
  const order: Thread[] = [];
  function place(thread: Thread) {
    if (placed.has(thread.lane.id)) return;
    placed.add(thread.lane.id);
    const siblings = families.get(thread.lane.id) ?? [];
    // Among near-simultaneous starts, keep short runs close to the spine.
    const priority = (t: Thread) => t.lane.start - span(t.lane) * .18;
    siblings.sort((a, b) => priority(a) - priority(b));
    for (let i = 0; i < siblings.length; i += 2) place(siblings[i]!);
    order.push(thread);
    for (const sibling of siblings.filter((_, i) => i % 2 === 1).reverse()) place(sibling);
  }
  for (const thread of threads) if (!thread.fork) place(thread);
  for (const thread of threads) place(thread); // Orphans and cyclic records
  const weight = (t: Thread) => t.rank < 3 ? 3 : 1;
  const total = order.reduce((sum, thread) => sum + weight(thread), 0);
  let offset = 0;
  for (const thread of order) {
    thread.home = .03 + .94 * (offset + weight(thread) / 2) / total;
    offset += weight(thread);
  }
  return threads;
}

/** Start along the parent's tangent and settle onto the child's own curve.
 * Only Y is interpolated. Every event retains its measured X coordinate. */
export function forkCurve(parent: (x: number) => number, child: (x: number) => number,
  origin: number, join: number) {
  const y = parent(origin);
  const slope = parent(origin + .5) - parent(origin - .5);
  // Bound extrapolation when the parent is itself midway through a steep fork.
  const tangent = Math.sign(slope) * Math.min(Math.abs(slope) * (join - origin), 120);
  return (x: number) => {
    if (x >= join) return child(x);
    const t = Math.max(0, (x - origin) / (join - origin));
    const blend = t * t * (3 - 2 * t);
    return y + (child(x) - y) * blend + tangent * t * (1 - t) ** 2;
  };
}

/** Frame a delegation when a page covers days but its work lasted minutes.
 * The user can always return to the whole loaded extent or override the lens. */
export function threadWindow(threads: Thread[], id: string | null, full: SceneWindow): SceneWindow {
  const subject = id ? threads.find(t => t.lane.id === id) : threads[0];
  if (!subject) return full;
  let { start, end } = subject.lane;
  for (const thread of threads) {
    if (thread.fork?.fromLaneId !== subject.lane.id) continue;
    start = Math.min(start, thread.fork.time ?? thread.lane.start);
    end = Math.max(end ?? start, thread.lane.end ?? thread.lane.start);
  }
  if (end == null || end <= start) return full;
  const margin = (end - start) * .08;
  const focus = fittedWindow({ start: start - margin, end: end + margin });
  return focus.end - focus.start < .8 * (full.end - full.start) ? focus : full;
}

export function panToTime(view: SceneWindow, time: number | null): SceneWindow {
  if (time == null || (time >= view.start && time <= view.end)) return view;
  const half = (view.end - view.start) / 2;
  return { start: time - half, end: time + half };
}
