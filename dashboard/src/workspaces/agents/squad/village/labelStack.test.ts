import { expect, it } from 'vitest';
import { labelRises, placeLabels } from './labelStack.ts';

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

it('lifts a label off the edge of a panel and leaves out one that belongs behind it', () => {
  // The measured file card at 460 px, with a label that touches its edge and one in its middle.
  const card = { left: 68, bottom: 678, width: 382, height: 174 };
  const edge = { left: 260, bottom: 520, width: 118, height: 50 }, inside = { left: 250, bottom: 625, width: 118, height: 50 };
  expect(labelRises([edge, inside], [card])).toEqual([18, undefined]);
  // The raised label also keeps clear of its neighbor, and a hidden one takes no room.
  expect(labelRises([edge, { ...edge, bottom: 500 }, inside], [card])).toEqual([18, 50, undefined]);
  expect(labelRises([{ ...edge, left: 460 }, inside], [{ ...card, width: 150 }])).toEqual([0, 0]);
});

it('keeps a raised name out of the top edge when a navigation button occupies the remaining space', () => {
  const label = { left: 120, bottom: 104, width: 90, height: 48 };
  const button = { left: 148, bottom: 52, width: 110, height: 36 };
  expect(labelRises([label, label], [button])).toEqual([0, undefined]);
});

it.each([320, 360, 390, 460])('finds room beside a busy door at %ipx without covering controls', width => {
  const player = { left: width / 2 - 40, bottom: 126, width: 80, height: 48 };
  const resident = { ...player, bottom: 145, height: 94 };
  const controls = [
    { left: 0, bottom: 48, width, height: 48 },
    { left: 0, bottom: 210, width: 115, height: 60 },
    { left: width - 115, bottom: 210, width: 115, height: 60 },
  ];
  expect(labelRises([player, resident], controls)[0]).toBeUndefined();
  const [name, busy] = placeLabels([player, resident], controls, width, 600, 0);
  expect(busy).toEqual(resident);
  expect(name!.bottom).toBe(player.bottom);
  expect(name!.left >= resident.left + resident.width || name!.left + name!.width <= resident.left).toBe(true);
  expect(name!.left).toBeGreaterThanOrEqual(0);
  expect(name!.left + name!.width).toBeLessThanOrEqual(width);
});

it('keeps the player beside a tall resident instead of above the whole stack', () => {
  const player = { left: 115, bottom: 300, width: 90, height: 45 };
  const busy = { ...player, bottom: 310, height: 160 };
  const controls = [{ left: 0, bottom: 400, width: 320, height: 88 }];
  const [name] = placeLabels([player, busy], controls, 320, 400, 0);
  expect(name!.bottom).toBe(player.bottom);
  expect(Math.abs(name!.left - player.left)).toBe(player.width + 2);
});
