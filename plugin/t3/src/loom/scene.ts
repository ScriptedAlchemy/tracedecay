import { DEFAULT_DENSE_LANE_THRESHOLD, fittedWindowFor, layoutTemporalScene } from '../../../../dashboard/src/viz/temporal/layout.ts';
import { layoutSpindle } from '../../../../dashboard/src/viz/temporal/spindle.ts';
import type { JourneyEvent, JourneyProjection } from '../../../../dashboard/src/viz/temporal/types.ts';

const branches = { collapsed: new Set<string>(), expanded: new Set<string>() };

export function threadScene(projection: JourneyProjection, width: number, selectedLaneId: string | null,
  stop: JourneyEvent | null) {
  const options = {
    selectedLaneId, selectedEventId: stop?.id ?? null,
    reveal: stop && { time: stop.time, laneId: stop.laneId, sequence: stop.sequence },
  };
  const base = layoutTemporalScene(projection, {
    ...options, branches, denseLaneThreshold: DEFAULT_DENSE_LANE_THRESHOLD,
    viewport: { width, left: 0, right: 0, window: fittedWindowFor(projection.extent) },
  });
  return layoutSpindle(projection, base, options);
}
