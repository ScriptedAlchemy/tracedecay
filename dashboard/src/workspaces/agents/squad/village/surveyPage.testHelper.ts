import { districtSurvey, neighbourhood } from '../../../../../scripts/bramblewick-index/districts.mjs';
import type { RepositoryEntry, RepositorySurvey } from '../model.ts';
import { surveySize } from './coastalDistrict.ts';

/** Directory pages of a checkout as the engine writes them, from the real plan. */
export function surveyPages(id: string, paths: readonly string[]) {
  const plan = districtSurvey(paths), files = new Set(paths);
  const page = (directory: string, offset = 0): RepositorySurvey => {
    const prefix = directory && directory + '/', children = new Map<string, number>();
    let count = 0;
    for (const path of paths) {
      if (!path.startsWith(prefix)) continue;
      const child = prefix + path.slice(prefix.length).split('/')[0];
      children.set(child, (children.get(child) ?? 0) + 1);
      count++;
    }
    const rows = [...children].map(([path, inside]): RepositoryEntry => ({ path, files: inside, folder: !files.has(path), changed: 0, extension: '.ts',
      ...(files.has(path) ? { parcel: plan.parcels.get(path)! } : { entrance: plan.entrances.get(path)! }) }))
      .sort((a, b) => Number(a.folder) - Number(b.folder) || a.path.localeCompare(b.path));
    const quarter = neighbourhood(plan, directory);
    return { checkoutId: id + '-tree', branch: 'main', head: 'head', baseline: null, shallow: false, partial: false,
      observedAt: 1, tips: [], largest: [], changes: [], count, total: rows.length, directoryRevision: directory, hills: plan.hills,
      entries: rows.slice(offset, offset + surveySize), entrance: plan.entrances.get(directory)!,
      ...(quarter && { neighbourhood: { ...quarter, files: count, changed: 0, extension: '.ts' } }) };
  };
  return { plan, page };
}
