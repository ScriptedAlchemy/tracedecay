import { describe, expect, it } from 'vitest';
import { codeHits } from './model.ts';
import { rankWindow, reading } from './optics.ts';

describe('Explorer optics', () => {
  it('keeps the focused stop reachable as the rail narrows and the result moves', () => {
    for (const width of [154, 340, 735]) {
      for (const index of [0, 8, 49]) {
        const { start, count, gap } = rankWindow(width, 50, index);
        expect(start).toBeGreaterThanOrEqual(0);
        expect(start).toBeLessThanOrEqual(index);
        expect(start + count).toBeGreaterThan(index);
        expect(start + count).toBeLessThanOrEqual(50);
        expect(gap).toBeGreaterThanOrEqual(44);
        expect(count * gap).toBeLessThanOrEqual(width);
      }
    }
    expect(rankWindow(320, 0, 0).count).toBe(0);
  });

  it('keeps empty, partial, filtered, pending and denied readings distinct on the glass', () => {
    const read = {
      lane: 'code', state: 'ready', hits: [], reportedTotal: null,
      unreadableRows: 0, hasMore: null, freshness: 'unknown', watermark: null,
    } as const;
    const track = { read, rows: [], index: 0 };
    expect(reading(track)).toBe('Served empty');
    expect(reading({ ...track, read: { ...read, unreadableRows: 1 } })).toContain('Partial');
    expect(reading({ ...track, read: {
      ...read, state: 'partial', detail: null, errorCode: null,
    } })).toContain('Partial');
    expect(reading({ ...track, read: {
      ...read, hits: codeHits([{ id: 'symbol' }], []),
    } })).toBe('0 shown · 1 loaded');
    expect(reading({ ...track, read: { lane: 'code', state: 'pending' } })).toBe('Reading');
    expect(reading({ ...track, read: { lane: 'code', state: 'denied' } })).toBe('denied');
  });
});
