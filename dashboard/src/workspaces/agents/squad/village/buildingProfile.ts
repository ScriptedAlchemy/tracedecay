import { squadHash } from '../layout.ts';
import type { RepositoryEntry, RepositoryGraph } from '../model.ts';
import type { HomeStyle } from './architecture.ts';
import type { GraphEdge } from './worldmap.ts';

/** Static structure in the admitted source sample. Counts never imply execution. */
export interface BuildingProfile {
  /** Native graph counts are unique links, not syntax occurrences. */
  readonly basis?: 'graph';
  readonly declarations: number;
  readonly functions: number;
  readonly classes: number;
  readonly methods: number;
  readonly types: number;
  readonly fields: number;
  readonly imports: number;
  readonly calls: number;
  readonly branches: number;
  readonly loops: number;
  readonly awaits: number;
  readonly writes: number;
  readonly exports: number;
  readonly shape: number;
}

type Member = { path: string; plot: string | undefined; kind: string };

// The graph can be partial even for a single visible owner. Only facts that
// survived the same identity and authority checks as roads contribute here.
export function buildingProfiles(
  entries: readonly RepositoryEntry[], nodes: ReadonlyMap<string, Member>,
  links: readonly GraphEdge[], buildings: RepositoryGraph['buildings'],
) {
  const profiles = new Map<string, BuildingProfile>();
  const kinds = new Map<string, string[]>();
  for (const { plot, kind } of nodes.values()) {
    if (!plot || kind === 'file') continue;
    const list = kinds.get(plot) ?? [];
    list.push(kind.toLowerCase());
    kinds.set(plot, list);
  }
  for (const [plot, list] of kinds) {
    const count = (...names: string[]) => list.filter(item => names.includes(item)).length;
    const outgoing = links.filter(edge => nodes.get(edge.source)?.plot === plot);
    const calls = new Set(outgoing.filter(edge => edge.kind === 'calls')
      .map(edge => JSON.stringify([edge.source, edge.target]))).size;
    const imports = new Set(outgoing.filter(edge => edge.kind === 'imports')
      .map(edge => JSON.stringify([nodes.get(edge.source)?.path, nodes.get(edge.target)?.path]))).size;
    profiles.set(plot, {
      basis: 'graph',
      declarations: list.length, functions: count('function', 'fn'), classes: count('class', 'struct'),
      methods: count('method', 'constructor'), types: count('type', 'type_alias', 'interface', 'trait', 'enum'),
      fields: count('field', 'property'), imports, calls,
      branches: 0, loops: 0, awaits: 0, writes: 0, exports: 0,
      shape: squadHash(JSON.stringify([list.sort(), calls, imports])),
    });
  }
  // A worker summary covers the exact file before the graph's display limit.
  // Never inflate it with a second count of those same declarations and calls.
  for (const { path, ...profile } of buildings ?? []) {
    if (entries.some(entry => !entry.folder && entry.path === path)) profiles.set(path, profile);
  }
  return profiles;
}

export function profileStyle(profile: BuildingProfile): HomeStyle {
  const { types, classes, methods, functions, fields, loops, branches, awaits, imports, writes, calls } = profile;
  const scores: [HomeStyle, number][] = [
    ['library', types * 3], ['observatory', awaits * 3 + classes * 2],
    ['forge', methods + writes + fields], ['mill', loops * 3 + branches + functions],
    ['glasshouse', imports + Math.ceil(calls / 4)], ['cottage', 1],
  ];
  const highest = Math.max(...scores.map(([, score]) => score));
  const options = scores.filter(([, score]) => score === highest);
  const style = options[profile.shape % options.length]![0];
  // A cottage is an agent's home and never a file. A file with nothing to tell of keeps its papers in a library.
  return style === 'cottage' ? 'library' : style;
}

export function buildingDescription(p: BuildingProfile) {
  const graph = p.basis === 'graph';
  const details = [
    [p.classes, graph ? 'class or struct' : 'class', graph ? 'classes or structs' : 'classes'],
    [p.methods, 'method'], [p.functions, 'function'],
    [p.types, 'type'], [p.loops, 'loop'], [p.awaits, 'await'], [p.writes, 'write'],
    [p.calls, graph ? 'call link' : 'call'], [p.imports, graph ? 'import link' : 'import'],
    [p.fields, 'field'], [p.branches, 'branch', 'branches'],
  ] as const;
  const text = details.filter(([count]) => count > 0).slice(0, 4)
    .map(([count, label, plural]) => count + ' ' + (count === 1 ? label : plural ?? label + 's'));
  return text.length ? (graph ? 'Verified static graph · runtime behavior not shown · ' : 'Source sample · ') + text.join(' · ') : undefined;
}
