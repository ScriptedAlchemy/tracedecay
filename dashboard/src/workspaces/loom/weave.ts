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
  fork?: JourneyRelation;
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
  return lanes.map((lane, rank) => ({
    lane, rank, fork: forks.get(lane.id),
    home: rank === 0 ? .46 : rank === 1 ? .72 : rank === 2 ? .22
      : .1 + ((rank * .618034) % 1) * .8,
  }));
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
