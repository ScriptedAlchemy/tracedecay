import { squadHash } from '../layout.ts';
import type { RepositoryEntry } from '../model.ts';
import type { HomeStyle } from './architecture.ts';
import { workshop } from './history.ts';

export function estateSlots(
  paths: readonly string[],
  capacity: number,
  previous: ReadonlyMap<string, number> = new Map(),
) {
  const unique = [...new Set(paths)].sort();
  capacity = Math.max(capacity, unique.length);
  const slots = new Map<string, number>();
  const occupied = new Set<number>();
  for (const path of unique) {
    const slot = previous.get(path);
    if (slot !== undefined && slot < capacity) {
      slots.set(path, slot);
      occupied.add(slot);
    }
  }
  for (const path of unique) {
    if (slots.has(path)) continue;
    let slot = (squadHash(path) >>> 8) % capacity;
    while (occupied.has(slot)) slot = (slot + 1) % capacity;
    slots.set(path, slot);
    occupied.add(slot);
  }
  return slots;
}

const signatures = {
  tests: { style: 'observatory', label: 'TEST', height: 1 },
  docs: { style: 'library', label: 'DOCS', height: 1 },
  config: { style: 'cottage', label: 'CFG', height: 1 },
  assets: { style: 'glasshouse', label: 'ART', height: 0.76 },
  generated: { style: 'forge', label: 'GEN', height: 0.63 },
} as const satisfies Record<string, { style: HomeStyle; label: string; height: number }>;

type FolderRole = keyof typeof signatures;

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

export function folderLandmark(entry: RepositoryEntry) {
  const extension = entry.extension.toLowerCase();
  const namedRole = entry.path.toLowerCase().split('/').reverse()
    .map((part) => folderNames.find(([pattern]) => pattern.test(part))?.[1])
    .find(Boolean);
  const role = namedRole ?? extensions.find(([pattern]) => pattern.test(extension))?.[1] ?? 'source';
  const signature = role === 'source'
    ? { style: workshop(entry.path + '/item' + extension, 0), label: 'CODE', height: 1 }
    : signatures[role];
  const scale = 0.78 + 0.4 * Math.min(1, Math.log2(Math.max(1, entry.files)) / 12);
  const stage = entry.files >= 100 ? 3 : entry.files >= 25 ? 2 : entry.files >= 5 ? 1 : 0;
  return { role, ...signature, scale, stage } as const;
}
