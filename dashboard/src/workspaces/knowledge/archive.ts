import type {
  MemoryFactRowV1,
  MemoryGraphPayloadV1,
  MemoryReadStatusV1,
} from '../../contracts/generated.ts';
import { accessWord, relationStyle } from './factScene.ts';
import { ledgerDay, shortFactId } from './ledger.ts';

export interface ArchiveLayer {
  id: string;
  title: string;
  note: string;
  tone: 'glass' | 'amber' | 'violet';
  /** A single notch for each loaded claim on this plate. */
  marks?: number;
  target?: string;
}

export function canDrawRead(read?: MemoryReadStatusV1): boolean {
  return !read || read.state === 'ready' || read.state === 'partial' || read.state === 'complete_zero_findings';
}

function claimText(row: MemoryFactRowV1) {
  const identity = shortFactId(row.fact_id);
  if (row.payload_access !== 'eligible') return `${accessWord(row.payload_access)} · ${identity}`;
  return row.content?.trim() || identity;
}

// Group only the rows in this search result. The store census has a different
// denominator and can contain categories with no inspectable rows here.
export function archiveCategories(rows: readonly MemoryFactRowV1[], graph: MemoryGraphPayloadV1 | null) {
  const groups = new Map<string | null, ArchiveLayer[]>();
  const disputed = new Set<string>();
  if (graph) {
    const roots = new Map(graph.nodes.flatMap(node =>
      node.kind === 'fact' ? [[node.id, node.fact_id] as const] : [],
    ));
    for (const edge of graph.edges) {
      if (edge.kind !== 'contradicts') continue;
      const from = roots.get(edge.source);
      const to = roots.get(edge.target);
      if (from && to) {
        disputed.add(from);
        disputed.add(to);
      }
    }
  }
  for (const row of rows) {
    const claims = groups.get(row.category) ?? [];
    const conflict = disputed.has(row.fact_id);
    claims.push({
      id: `claim:${row.fact_id}`,
      title: claimText(row),
      note: [conflict ? 'Disputed' : '', row.source_label, ledgerDay(row.created_at, '')]
        .filter(Boolean).join(' · ') || shortFactId(row.fact_id),
      tone: conflict ? 'violet' : 'glass',
      target: row.fact_id,
    });
    groups.set(row.category, claims);
  }
  return Array.from(groups, ([category, claims]) => {
    const conflicts = claims.filter(claim => claim.tone === 'violet').length;
    const layer: ArchiveLayer = {
      id: `category:${JSON.stringify(category)}`,
      title: category?.trim() || 'Uncategorized',
      note: `${claims.length} ${claims.length === 1 ? 'fact' : 'facts'}${conflicts ? ` · ${conflicts} disputed` : ''}`,
      marks: claims.length,
      tone: conflicts ? 'violet' : 'glass',
    };
    return { layer, claims };
  }).sort((a, b) => b.claims.length - a.claims.length || a.layer.title.localeCompare(b.layer.title));
}

const incoming = {
  contradicts: 'Contradicted by',
  supersedes: 'Superseded by',
  supports: 'Supported by',
  derived_from: 'Used to derive',
  mentions: 'Mentioned by',
  active_assertion: 'Active assertion',
  evidence_anchor: 'Evidence anchor',
};

export function evidenceLayers(row: MemoryFactRowV1, graph: MemoryGraphPayloadV1 | null): ArchiveLayer[] {
  const layers: ArchiveLayer[] = [
    { id: 'content', title: claimText(row), note: shortFactId(row.fact_id), tone: 'glass' },
    {
      id: 'source',
      title: row.source_label ? `Source · ${row.source_label}` : 'No source label recorded',
      note: row.created_at == null ? 'Creation date unavailable' : `Created ${ledgerDay(row.created_at, 'date unavailable')}`,
      tone: 'amber',
    },
  ];
  if (row.superseded_by) {
    layers.push({
      id: 'replacement', title: shortFactId(row.superseded_by), note: 'Superseded by',
      tone: 'amber', target: row.superseded_by,
    });
  }
  if (!graph) return layers;
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const root = graph.nodes.find(node => node.kind === 'fact' && node.fact_id === row.fact_id);
  if (!root) return layers;
  const links: ArchiveLayer[] = [];
  // An anchor belongs to the active assertion, one hop beyond the fact.
  const assertions = new Set(graph.edges.flatMap(edge => {
    const node = nodes.get(edge.target);
    return edge.kind === 'active_assertion' && edge.source === root.id &&
      node?.kind === 'assertion' && node.fact_id === row.fact_id ? [node.id] : [];
  }));
  for (const edge of graph.edges) {
    const out = edge.source === root.id || (
      edge.kind === 'evidence_anchor' && assertions.has(edge.source) && nodes.get(edge.target)?.kind === 'retrieval_anchor'
    );
    if (!out && edge.target !== root.id) continue;
    const other = nodes.get(out ? edge.target : edge.source);
    if (!other || other.id === root.id) continue;
    if (other.kind === 'fact' && !out && edge.kind === 'supersedes' && row.superseded_by === other.fact_id) continue;
    const target = other.kind === 'fact' ? other.fact_id : undefined;
    const title = other.kind === 'fact' && other.payload_access !== 'eligible'
      ? `${accessWord(other.payload_access)} · ${shortFactId(other.fact_id)}`
      : other.label;
    links.push({
      id: JSON.stringify([edge.kind, other.id, out, links.length]),
      title,
      note: out ? relationStyle(edge.kind).label : incoming[edge.kind],
      tone: edge.kind === 'contradicts' ? 'violet' : 'amber',
      target,
    });
  }
  // Put explicit conflicts ahead of mentions even on the smallest display.
  return layers.concat(links.sort((a, b) => Number(b.tone === 'violet') - Number(a.tone === 'violet')));
}
