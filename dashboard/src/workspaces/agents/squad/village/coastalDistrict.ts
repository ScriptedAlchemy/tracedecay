import type { Checkout, RepositoryEntry, RepositorySurvey } from '../model.ts';
import type { Address } from './coastalRoutes.ts';
import { folderLandmark } from './estateLayout.ts';
import { fileWorkshop } from './history.ts';

export const districtAddresses = [
  'forge', 'mill', 'library', 'cottage', 'observatory', 'glasshouse',
] as const satisfies readonly Address[];

export type DistrictAddress = typeof districtAddresses[number];
export type CoastalDistrict = Readonly<Partial<Record<DistrictAddress, RepositoryEntry>>>;

const pageSize = districtAddresses.length;
const windowSize = 12;

export function coastalPage(page: number) {
  const at = page * pageSize;
  return { offset: at - at % windowSize, first: at % windowSize };
}

export function matchesCheckout(
  value: RepositorySurvey | undefined,
  checkout: Pick<Checkout, 'id' | 'branch'> | undefined,
): value is RepositorySurvey {
  return !!value && !!checkout && value.checkoutId === checkout.id && value.branch === checkout.branch;
}

export function coastalDistrict(value?: RepositorySurvey, overview = false, first = 0): CoastalDistrict {
  if (!value) return {};
  const entries = overview
    ? value.largest.filter(entry => entry.folder).sort((a, b) =>
      b.files - a.files || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)).slice(0, pageSize)
    : value.entries.slice(first, first + pageSize);
  const district: Partial<Record<DistrictAddress, RepositoryEntry>> = {};
  const spill: RepositoryEntry[] = [];
  for (const entry of entries) {
    const site = entry.folder ? folderLandmark(entry).style : fileWorkshop(entry.path);
    if (district[site]) spill.push(entry);
    else district[site] = entry;
  }
  for (const site of districtAddresses) {
    if (!district[site] && spill.length) district[site] = spill.shift()!;
  }
  return district;
}
