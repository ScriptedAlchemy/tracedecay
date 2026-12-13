/**
 * The contour channel is one encoding: coupling ratio, internal ÷ boundary.
 * These tests state that contract directly. The comparison that chose it is
 * finished, so the rejected sketches are gone and nothing here re-runs it.
 */
import { describe, expect, it } from 'vitest';

import {
  CONTOUR_INTERVAL,
  MAX_DRAWN_CONTOURS,
  contourCaption,
  sketchContour,
} from './cortexContours.ts';

describe('coupling ratio contours', () => {
  it('counts one ring per interval of internal edges per boundary edge', () => {
    const sketch = sketchContour({ internalEdges: 80, boundaryEdges: 20 });
    expect(sketch).toEqual({ kind: 'lines', lines: 8, value: 4 });
    expect(sketch.kind === 'lines' && sketch.lines).toBe(Math.floor(4 / CONTOUR_INTERVAL));
    expect(contourCaption({ internalEdges: 80, boundaryEdges: 20 })).toBe('4.00 i/b');
  });

  it('separates equal internal edges that differ only in their boundary', () => {
    const leaky = sketchContour({ internalEdges: 80, boundaryEdges: 80 });
    const closed = sketchContour({ internalEdges: 80, boundaryEdges: 10 });
    expect(leaky.kind === 'lines' && leaky.lines).not.toBe(closed.kind === 'lines' && closed.lines);
    expect(contourCaption({ internalEdges: 80, boundaryEdges: 80 })).toBe('1.00 i/b');
    expect(contourCaption({ internalEdges: 80, boundaryEdges: 10 })).toBe('8.00 i/b');
  });

  it('states a sealed region rather than inventing a ratio', () => {
    const sample = { internalEdges: 8, boundaryEdges: 0 };
    expect(sketchContour(sample)).toEqual({ kind: 'sealed' });
    expect(contourCaption(sample)).toBe('sealed');
  });

  it('states no relief rather than drawing a ratio over zero internal edges', () => {
    const sample = { internalEdges: 0, boundaryEdges: 12 };
    expect(sketchContour(sample)).toEqual({ kind: 'none' });
    expect(contourCaption(sample)).toBe('no relief');
  });

  it('caps the ring count at the readable maximum and keeps the true ratio', () => {
    const sample = { internalEdges: 1000, boundaryEdges: 1 };
    expect(sketchContour(sample)).toEqual({ kind: 'lines', lines: MAX_DRAWN_CONTOURS, value: 1000 });
    expect(contourCaption(sample)).toBe('1000.00 i/b');
  });

  it('draws an open region below one interval with no rings, not as absent', () => {
    const sample = { internalEdges: 1, boundaryEdges: 4 };
    expect(sketchContour(sample)).toEqual({ kind: 'lines', lines: 0, value: 0.25 });
    expect(contourCaption(sample)).toBe('0.25 i/b');
  });
});
