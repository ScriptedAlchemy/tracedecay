import { squadHash } from '../layout.ts';
import type { Entrance, Neighbourhood, RepositoryEntry } from '../model.ts';

// A folder is the ground its files stand on. Everything here follows from its
// path, so a neighbourhood looks the same on every device and in any checkout.

type FolderRole = 'source' | 'tests' | 'docs' | 'config' | 'assets' | 'generated';
export const roleNames: Record<FolderRole, string> = {
  assets: 'Assets', config: 'Configuration and tooling', docs: 'Documentation',
  generated: 'Generated files', source: 'Source', tests: 'Tests',
};
const folderNames: readonly [RegExp, FolderRole][] = [
  [/^(?:generated|gen|dist|out|vendor|node_modules)$/, 'generated'],
  [/^(?:__tests__|tests?|specs?|e2e|bench(?:es|marks)?|benchmark_data|testing|fixtures)$/, 'tests'],
  [/^(?:docs?|documentation|guides?|handbook)$/, 'docs'],
  [/^(?:configs?|\.(?:config|github|cargo|vscode)|settings)$/, 'config'],
  [/^(?:assets?|icons?|images?|fonts?|media|static|public|mockups)$/, 'assets'],
];
const extensions: readonly [RegExp, FolderRole][] = [
  [/^\.(?:mdx?|rst|adoc|txt)$/, 'docs'],
  [/^\.(?:jsonc?|toml|ya?ml|ini|cfg|lock)$/, 'config'],
  [/^\.(?:png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|mp[34]|wav|ogg)$/, 'assets'],
];
/** A naming convention, never a claim about the code. The deepest telling name wins, then the commonest file type. */
export function folderRole({ path, extension }: Pick<RepositoryEntry, 'path' | 'extension'>): FolderRole {
  return path.toLowerCase().split('/').reverse()
    .map(part => folderNames.find(([pattern]) => pattern.test(part))?.[1]).find(Boolean) ??
    extensions.find(([pattern]) => pattern.test(extension.toLowerCase()))?.[1] ?? 'source';
}

/** The folder whose files stand on a lane, and the package around it. */
export type Quarter = { readonly folder: string; readonly district: string };

/** What a folder's entrance shows. `signpost` marks the checkout's own street, `wayside` a folder whose streets are not surveyed. */
export type Gateway = {
  readonly kind: 'gate' | 'signpost' | 'wayside';
  readonly begins: readonly string[];
  readonly civic: boolean;
  /** Subfolders, with the way each one lies from here. */
  readonly ways: readonly Way[];
  readonly further: number;
  readonly beside: Neighbourhood['beside'];
  /** Known only from another street. Its own page has not been read. */
  readonly glimpse?: true;
};
export type Way = { readonly path: string; readonly entrance: Entrance; readonly key: string; readonly x: number; readonly z: number };

const paints = [
  { trim: '#2f5d62', cloth: '#3f8f8a', bloom: '#7fd0c0' }, { trim: '#7a3b2e', cloth: '#c4573a', bloom: '#ffb08e' },
  { trim: '#46406f', cloth: '#7468b5', bloom: '#c5b3f0' }, { trim: '#5b5a24', cloth: '#a8a03c', bloom: '#f3e27a' },
  { trim: '#7b2f4b', cloth: '#c14f7c', bloom: '#ffabc8' }, { trim: '#2c5080', cloth: '#4c86c6', bloom: '#a9d4ff' },
  { trim: '#3c6436', cloth: '#6aa353', bloom: '#d9efa0' }, { trim: '#81521f', cloth: '#d9912f', bloom: '#ffdc8a' },
] as const;
/** Kerbs, and the tint laid over the shared paving. */
const stones = [
  { edging: ['#c7a47f', '#ba9271', '#a18d79', '#ddbd91'], paving: '#ffffff' },
  { edging: ['#9aa3a8', '#7f8b93', '#b5bcbd', '#6f7a83'], paving: '#d3dde6' },
  { edging: ['#b8674c', '#a4533d', '#cf8462', '#8f4a37'], paving: '#f2c9b4' },
  { edging: ['#cfc6a4', '#b9ad84', '#ded7bd', '#a59a74'], paving: '#f6f0d4' },
] as const;
const lamps = ['lantern', 'crook', 'brazier'] as const;
const gates = ['timber', 'stone', 'iron', 'hedge'] as const;
const hedges = ['shrub', 'fence', 'wall'] as const;

export type QuarterStyle = ReturnType<typeof quarterStyle>;
/**
 * A district shares its colours, so nested folders read as part of it. Paving,
 * lamps, hedges and the gate itself change from one neighbourhood to the next.
 */
export function quarterStyle({ folder, district }: Quarter) {
  const family = squadHash(district || folder.split('/')[0]!), own = squadHash(folder + '/');
  return {
    ...paints[family % paints.length]!, stone: stones[own % stones.length]!, stoneIndex: own % stones.length,
    lamp: lamps[(own >>> 4) % lamps.length]!, gate: gates[(own >>> 8) % gates.length]!, hedge: hedges[(own >>> 12) % hedges.length]!,
    /** How many folders lie between this one and its district's gate. */
    depth: folder.split('/').length - (district ? district.split('/').length : 1),
  };
}
export const pavingTints = stones.map(({ paving }) => paving);

/** Facts for the gate, the map and the card. A count of zero means the reader did not count. */
export function folderFacts({ files, changed }: Pick<RepositoryEntry, 'files' | 'changed'>) {
  return [files ? files + (files === 1 ? ' file' : ' files') : '', changed ? changed + ' changed' : ''].filter(Boolean);
}
