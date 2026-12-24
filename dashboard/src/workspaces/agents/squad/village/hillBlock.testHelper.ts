import type { RepositoryEntry } from '../model.ts';
import { districtPlaces, surveySize, type HomeGate } from './coastalDistrict.ts';
import { bandLanes, landShape, type RegionTable } from './worldPlan.ts';

export const table: RegionTable = { gates: new Map([['app', 0]]), land: new Map([['app', [{ band: 1, bands: 2, width: 3 }]]]) };
export const cells = 6;
// One hill lies over the second and third avenue of the first band, another over the last of the second.
export const hills = [[1, 3, 12], [5, 6, 7]] as const;

/** One street in every cell of a two by three block. The survey can arrive in any order. */
export function hillBlock(order: (entries: RepositoryEntry[]) => RepositoryEntry[] = entries => entries, homes: HomeGate[] = []) {
  const entries = Array.from({ length: cells }, (_, cell) => [0, 4, 7].flatMap(row => [0, 1, 11].map((door): RepositoryEntry => ({
    path: `cell-${cell}-${row}-${door}.ts`, extension: '.ts', files: 1, changed: 0, folder: false,
    parcel: (cell * bandLanes + row) * surveySize + door,
  })))).flat();
  return {
    sites: districtPlaces([], { checkoutId: 'tree', entries: order(entries), total: entries.length, largest: [], hills }, 0, homes, table, 'app'),
    land: landShape(table, new Map([['app', hills]])),
  };
}
