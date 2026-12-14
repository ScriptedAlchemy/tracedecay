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
  const scale = 0.8 + 0.2 * Math.min(1, Math.log2(Math.max(1, entry.files)) / 12);
  const stage = entry.files >= 100 ? 3 : entry.files >= 25 ? 2 : entry.files >= 5 ? 1 : 0;
  return { role, ...signature, scale, stage, plan: folderPlan(entry.files) } as const;
}

// Each tier keeps everything the smaller tiers have. Tower heights are fractions of the tallest.
const tiers = [
  { min: 2000, tier: 'metropolis', towers: [1, 0.72, 0.58, 0.46], annexes: 2, terraces: 2, podium: 2, wings: 2, footprint: 3.44 },
  { min: 400, tier: 'quarter', towers: [1, 0.62], annexes: 2, terraces: 2, podium: 1, wings: 1, footprint: 3.44 },
  { min: 100, tier: 'complex', towers: [1], annexes: 2, terraces: 1, podium: 0, wings: 0, footprint: 3.44 },
  { min: 25, tier: 'hall', towers: [], annexes: 1, terraces: 1, podium: 0, wings: 0, footprint: 3.36 },
  { min: 5, tier: 'workshop', towers: [], annexes: 1, terraces: 0, podium: 0, wings: 0, footprint: 3.13 },
  { min: 0, tier: 'shed', towers: [], annexes: 0, terraces: 0, podium: 0, wings: 0, footprint: 2.81 },
] as const;

export type FolderTier = (typeof tiers)[number]['tier'];

// The plan depends only on the folder's tracked file count. Footprints, floor counts and
// structure counts never shrink as a folder grows, and all of them reach a fixed limit.
export function folderPlan(files: number) {
  const { tier, towers, annexes, terraces, podium, wings, footprint } = tiers.find(({ min }) => files >= min)!;
  // Density grows into a village quarter instead of a modern high-rise skyline.
  // Keep the same monotonic, bounded file-count mapping and structure thresholds.
  const tallest = files < 100 ? 0 : Math.min(8, Math.round(3 + Math.log2(files / 100)));
  return {
    tier,
    floors: towers.map((share) => Math.max(3, Math.round(tallest * share))),
    annexes,
    terraces,
    podium,
    wings,
    footprint,
  } as const;
}
