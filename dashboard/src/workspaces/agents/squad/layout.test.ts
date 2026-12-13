import { expect, it } from 'vitest';
import { assignSlots, mapSlots, slotPosition } from './layout.ts';

it('gives the same initial roster unique positions regardless of observation order', () => {
  const ids = Array.from({ length: 200 }, (_, index) => `agent-${index}`);
  const slots = assignSlots('scope', ids, new Map());
  const reordered = assignSlots('scope', [...ids].reverse(), new Map());
  expect(reordered).toEqual(slots);

  const positions = [...slots.values()].map(slotPosition);
  expect(new Set(positions.map(({ page, x, y }) => `${page}:${x}:${y}`)).size).toBe(ids.length);
});

it.each([10, 50, 200])('reuses expired reservations while a stable agent keeps its place among %i', size => {
  let slots: ReadonlyMap<string, number> = new Map();
  let anchor: number | undefined;
  const capacity = Math.max(32, size) + size + 1;
  for (let generation = 0; generation < 100; generation++) {
    const ids = ['anchor', ...Array.from({ length: size - 1 }, (_, i) => `${generation}:${i}`)];
    slots = assignSlots('scope', ids, slots);
    anchor ??= slots.get('anchor');
    expect(slots.get('anchor')).toBe(anchor);
    expect(slots.size).toBeLessThanOrEqual(capacity);
    expect(Math.max(...slots.values())).toBeLessThan(capacity);
    const displayed = mapSlots('scope', ids, slots);
    const positions = ids.map(id => slotPosition(displayed.get(id)!));
    expect(new Set(positions.map(({ page, x, y }) => `${page}:${x}:${y}`)).size).toBe(size);
    if (size === 10) expect(positions.every(({ page }) => page === 0)).toBe(true);
  }
});
