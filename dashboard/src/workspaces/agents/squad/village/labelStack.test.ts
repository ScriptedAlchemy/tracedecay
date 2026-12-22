import { expect, it } from 'vitest';
import { labelRises } from './labelStack.ts';

it('raises labels that share a door above each other and leaves the rest alone', () => {
  // The measured boxes of a crowded door: the player, two threads beside it, and one down the street.
  const boxes = [
    { left: 592, bottom: 575, width: 96, height: 37 }, { left: 706, bottom: 633, width: 118, height: 50 },
    { left: 650, bottom: 673, width: 118, height: 50 }, { left: 255, bottom: 521, width: 118, height: 50 }];
  const rises = labelRises(boxes);
  expect(rises[2], 'the lowest label stays').toBe(0);
  expect(rises[3]).toBe(0);
  expect(rises[1]).toBeGreaterThan(0);
  const drawn = boxes.map((box, i) => ({ ...box, bottom: box.bottom - rises[i]! }));
  for (const [i, a] of drawn.entries()) for (const b of drawn.slice(i + 1))
    expect(a.left >= b.left + b.width || b.left >= a.left + a.width || a.bottom <= b.bottom - b.height || b.bottom <= a.bottom - a.height).toBe(true);
  expect(labelRises([boxes[0]!, boxes[0]!, boxes[0]!])).toEqual([0, 39, 78]);
});
