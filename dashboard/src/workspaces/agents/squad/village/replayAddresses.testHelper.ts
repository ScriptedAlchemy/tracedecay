import { v } from './models.ts';
import type { Resident } from './residents.ts';

/** Separate house and gate positions for tests of a resident's walk inside their own yard. */
export function replayAddress({ lot = 0, place }: Pick<Resident, 'lot' | 'place'>) {
  const side = place % 2 ? 1 : -1;
  const house = v(24 * lot + side * 4.7, 0, place < 2 ? -8.4 : 4.9);
  return { house, at: v(house.x - side * .94, 0, house.z + 3.7), direction: side };
}
