/**
 * CORTEX contour encoding: coupling ratio (internal ÷ boundary).
 *
 * Area already carries file mass and elevation already carries dependency
 * depth. The ring channel therefore carries coupling: how closed is the
 * region relative to its boundary. A zero boundary with internal edges is
 * sealed (unbounded coupling), drawn as one heavy ring rather than a
 * fabricated ratio.
 */
export const CONTOUR_INTERVAL = 0.5;
/** Rings a region can carry before the interior stops being readable. */
export const MAX_DRAWN_CONTOURS = 9;

interface ContourSample {
  readonly internalEdges: number;
  readonly boundaryEdges: number;
}

type ContourSketch =
  | { readonly kind: 'none' }
  | { readonly kind: 'sealed' }
  | { readonly kind: 'lines'; readonly lines: number; readonly value: number };

function intervalLines(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(MAX_DRAWN_CONTOURS, Math.floor(value / CONTOUR_INTERVAL));
}

export function sketchContour(sample: ContourSample): ContourSketch {
  if (sample.internalEdges <= 0) return { kind: 'none' };
  if (sample.boundaryEdges <= 0) return { kind: 'sealed' };
  const value = sample.internalEdges / sample.boundaryEdges;
  return { kind: 'lines', lines: intervalLines(value), value };
}

export function contourCaption(sample: ContourSample): string {
  const sketch = sketchContour(sample);
  switch (sketch.kind) {
    case 'none':
      return 'no relief';
    case 'sealed':
      return 'sealed';
    case 'lines':
      return `${sketch.value.toFixed(2)} i/b`;
    default: {
      const unhandled: never = sketch;
      return unhandled;
    }
  }
}
