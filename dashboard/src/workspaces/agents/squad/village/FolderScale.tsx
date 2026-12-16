import type { RepositoryEntry } from '../model.ts';
import { folderLandmark } from './estateLayout.ts';
import { houseNames } from './history.ts';

const silhouettes = {
  shed: 'Single roof', workshop: 'Side bay', hall: 'Long hall',
  complex: 'One tower', quarter: 'Twin towers', metropolis: 'Four towers',
};

export function FolderScale({ entry, partial }: { entry: RepositoryEntry; partial: boolean }) {
  const { plan, style } = folderLandmark(entry);
  return (
    <details>
      <summary>
        {entry.files} reported {entry.files === 1 ? 'file' : 'files'} · {silhouettes[plan.tier]}
        {partial && ' · Partial survey'}
      </summary>
      <small>{houseNames[style]} styling follows path and extension conventions.</small>
      <small>Reported file counts add bays and towers up to a fixed limit. They don’t measure code complexity.</small>
    </details>
  );
}
