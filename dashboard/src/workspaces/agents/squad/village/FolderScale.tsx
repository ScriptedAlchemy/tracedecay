import type { RepositoryEntry } from '../model.ts';
import { folderLandmark } from './estateLayout.ts';
import { houseNames } from './history.ts';

const silhouettes = {
  shed: 'Single roof', workshop: 'Side bay', hall: 'Long hall',
  complex: 'One tower', quarter: 'Twin towers', metropolis: 'Four towers',
};

const roles = {
  assets: 'Assets', config: 'Configuration and tooling', docs: 'Documentation',
  generated: 'Generated files', source: 'Source', tests: 'Tests',
};

export function FolderScale({ entry, partial }: { entry: RepositoryEntry; partial: boolean }) {
  const { plan, role, style } = folderLandmark(entry);
  return (
    <details>
      <summary>
        {entry.files} reported {entry.files === 1 ? 'file' : 'files'} · {silhouettes[plan.tier]}
        {partial && ' · Partial survey'}
      </summary>
      <small>{roles[role]} · {houseNames[style]}. This role follows path and extension conventions.</small>
      <small>Reported file counts add bays and towers up to a fixed limit. Counts alone can’t establish
        complexity, importance, ownership or verification.</small>
    </details>
  );
}
