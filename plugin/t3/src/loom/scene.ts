import { DEFAULT_DENSE_LANE_THRESHOLD, fittedWindowFor, layoutTemporalScene } from '../../../../dashboard/src/viz/temporal/layout.ts';
import { layoutSpindle } from '../../../../dashboard/src/viz/temporal/spindle.ts';
import type { JourneyEvent, JourneyEventKind, JourneyProjection } from '../../../../dashboard/src/viz/temporal/types.ts';

const branches = { collapsed: new Set<string>(), expanded: new Set<string>() };
const hiddenKinds = new Set<JourneyEventKind>();

export function threadScene(projection: JourneyProjection, width: number, selectedLaneId: string | null,
  stop: JourneyEvent | null) {
  const options = {
    selectedLaneId, selectedEventId: stop?.id ?? null, hiddenKinds,
    reveal: stop && { time: stop.time, laneId: stop.laneId, sequence: stop.sequence },
  };
  const base = layoutTemporalScene(projection, {
    ...options, branches, zoom: 'event', denseLaneThreshold: DEFAULT_DENSE_LANE_THRESHOLD,
    viewport: { width, left: 0, right: 0, window: fittedWindowFor(projection.extent) },
  });
  return layoutSpindle(projection, base, options);
}
