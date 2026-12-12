import { expect, it } from 'vitest';
import { assignSlots, slotPosition } from './layout.ts';

it('gives the same initial roster unique positions regardless of observation order', () => {
  const ids = Array.from({ length: 200 }, (_, index) => `agent-${index}`);
  const slots = assignSlots('scope', ids, new Map());
  const reordered = assignSlots('scope', [...ids].reverse(), new Map());
  expect(reordered).toEqual(slots);

  const positions = [...slots.values()].map(slotPosition);
  expect(new Set(positions.map(({ page, x, y }) => `${page}:${x}:${y}`)).size).toBe(ids.length);
});
