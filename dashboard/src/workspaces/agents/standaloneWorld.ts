import { standaloneReview } from './standaloneReview.ts';
import { useMemo } from 'react';
import {
  CodeIndexFreshnessPayloadV1Schema,
  StructureReadV12Schema,
  type DashboardEnvelopeV1,
} from '../../contracts/generated.ts';
import { fetchEnvelope, type EnvelopeResult } from '../../data/query/envelope.ts';
import { scopedUrl, type DashboardScope } from '../../data/scope/store.ts';
import type { MapQuery, RepositoryEntry, RepositorySurvey, SquadViewProps } from './squad/model.ts';
import { surveySize } from './squad/village/coastalDistrict.ts';

const STRATA = '/api/plugins/graph/strata';
const FRESHNESS = '/api/code-index/freshness';
const ROAD_LIMITATION = 'Verified code routes are unavailable because the dashboard graph omits edge authority.';

type IndexedSurvey = Extract<RepositorySurvey, { source: 'indexed' }>;
type ProjectScope = Extract<DashboardScope, { kind: 'project' }>;

function currentReading<T>(scope: ProjectScope, result: EnvelopeResult<T>): DashboardEnvelopeV1<T> {
  if (result.outcome === 'transport') {
    throw new Error(result.detail ?? `Indexed repository read: ${result.state}`);
  }
  const { envelope } = result;
  if (envelope.scope.project_id !== scope.projectId || envelope.authorization.outcome !== 'authorized') {
    throw new Error('The reading has no authority for this project.');
  }
  if (envelope.domain_state !== 'ready' || envelope.freshness.state !== 'fresh') {
    throw new Error(envelope.coverage.omission_reasons[0] ?? 'The indexed repository reading is unavailable or stale.');
  }
  return envelope;
}

function safePath(path: string) {
  // The village's addresses are project-local logical paths.
  return path === path.trim() && !/[\\:\x00-\x1f\x7f]/.test(path) && path.split('/').every(
    (part) => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git',
  );
}

function indexedEntries(paths: readonly string[]) {
  const entries = new Map<string, RepositoryEntry>();
  for (const path of new Set(paths.filter(safePath))) {
    const parts = path.split('/');
    const name = parts.at(-1)!;
    const dot = name.lastIndexOf('.');
    if (entries.has(path)) throw new Error('The indexed paths contain conflicting file and directory identities.');
    entries.set(path, { path, files: 1, folder: false, changed: 0, extension: dot > 0 ? name.slice(dot) : '' });
    let directory = '';
    for (const part of parts.slice(0, -1)) {
      directory = directory ? directory + '/' + part : part;
      const existing = entries.get(directory);
      if (existing && !existing.folder) throw new Error('The indexed paths contain conflicting file and directory identities.');
      entries.set(directory, { path: directory, files: (existing?.files ?? 0) + 1, folder: true, changed: 0, extension: '' });
    }
  }
  if (paths.length && !entries.size) throw new Error('The index does not contain usable repository paths.');
  return entries;
}

function surveyEntries(entries: ReadonlyMap<string, RepositoryEntry>, { directory, filesOnly, search }: MapQuery) {
  const prefix = directory ? directory + '/' : '';
  if (directory && !entries.get(directory)?.folder) throw new Error('This directory is absent from the current index.');
  const needle = search?.toLowerCase();
  let count = 0;
  const matching: RepositoryEntry[] = [];
  for (const entry of entries.values()) {
    if (!entry.path.startsWith(prefix) || entry.path === directory) continue;
    if (!entry.folder) count++;
    if (filesOnly && entry.folder) continue;
    if (needle && !entry.path.toLowerCase().includes(needle)) continue;
    if (!needle && !filesOnly && entry.path.slice(prefix.length).includes('/')) continue;
    matching.push(entry);
  }
  matching.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return { count, matching };
}

function pageOffset(matching: readonly RepositoryEntry[], query: MapQuery) {
  if (query.locate === undefined) return query.offset;
  const index = matching.findIndex(entry => !entry.folder && entry.path === query.locate);
  if (index < 0 || query.filesOnly || query.search) {
    throw new Error('The requested file is absent from this directory page sequence.');
  }
  return index - index % surveySize;
}

export function makeStandaloneProjectWork(scope: DashboardScope): SquadViewProps['projectWork'] {
  // Only the dashboard's active state mounts verified graph admission and projection.
  if (scope.kind !== 'project' || scope.activation !== 'active' || !scope.projectId) return undefined;
  const review = standaloneReview(scope);
  const strataUrl = scopedUrl(scope, STRATA);
  const freshnessUrl = scopedUrl(scope, FRESHNESS);
  let current: { survey: IndexedSurvey; entries: ReadonlyMap<string, RepositoryEntry> } | undefined;
  let request = 0;

  return {
    startOnFoot: true,
    async readMap(query, signal): Promise<IndexedSurvey> {
      signal.throwIfAborted();
      if (query.branches) throw new Error('Branch browsing is unavailable for a TraceDecay code index.');
      if (!Number.isSafeInteger(query.offset) || query.offset < 0) throw new Error('Invalid repository street offset.');
      const reading = ++request;
      try {
        const [indexResult, graphResult] = await Promise.all([
          fetchEnvelope(freshnessUrl, CodeIndexFreshnessPayloadV1Schema, { signal }),
          fetchEnvelope(strataUrl, StructureReadV12Schema, { signal }),
        ]);
        signal.throwIfAborted();
        // A newer read may have lost project access while these requests were in flight.
        if (reading !== request) throw new Error('A newer project survey superseded this request.');
        const graph = currentReading(scope, graphResult);
        if (graph.payload.status !== 'measured') throw new Error(graph.payload.detail);
        const measured = graph.payload.measurement;
        const index = currentReading(scope, indexResult);
        const [worktree] = index.payload.worktrees;
        const generation = graph.version.graph_version;
        // Match CodeIndexFreshnessCoverageV1::covers_indexable_sources. A
        // sealed graph may explicitly omit sources it cannot represent.
        const omitted = worktree?.coverage === 'partial_omitted_sources' ? (worktree.omitted_sources?.count ?? 0) : 0;
        if (!worktree || index.payload.worktrees.length !== 1 || index.payload.refusal || index.payload.mount_failure ||
            graph.scope.store_root !== index.scope.store_root || graph.scope.storage_mode !== index.scope.storage_mode ||
            (worktree.coverage !== 'complete' && omitted <= 0) ||
            worktree.staleness_state !== 'fresh' || worktree.code_graph_serving?.state !== 'ready' ||
            !worktree.worktree_id || !generation || measured.graph_generation !== generation ||
            worktree.latest_generation_id !== generation || measured.granularity !== 'file' ||
            graph.freshness.observed_at_micros === null) {
          throw new Error('The graph and worktree do not identify the same current index generation.');
        }
        const entries = indexedEntries(measured.files.map(({ path }) => path));
        const { count, matching } = surveyEntries(entries, query);
        const offset = pageOffset(matching, query);
        const survey: IndexedSurvey = {
          source: 'indexed',
          projectId: scope.projectId,
          generation,
          checkoutId: worktree.worktree_id,
          branch: worktree.source_reference?.startsWith('refs/heads/') ? worktree.source_reference.slice('refs/heads/'.length) : null,
          head: worktree.source_revision,
          observedAt: graph.freshness.observed_at_micros / 1000,
          baseline: null,
          shallow: false,
          partial: true,
          ...(omitted > 0 && { omitted }),
          count,
          total: matching.length,
          entries: matching.slice(offset, offset + surveySize)
            .map((entry, index) => ({ ...entry, ordinal: offset + index })),
          largest: [],
          tips: [],
          changes: [],
        };
        current = { survey, entries };
        return survey;
      } catch (error) {
        if (reading === request && !signal.aborted) current = undefined;
        throw error;
      }
    },
    async readGraph(query, signal) {
      signal.throwIfAborted();
      const reading = current;
      if (!reading || reading.survey.checkoutId !== query.checkoutId || reading.survey.head !== query.head) {
        throw new Error('The graph request does not match the indexed worktree survey.');
      }
      if (query.paths.some(path => !reading.entries.has(path))) {
        throw new Error('A graph address is absent from the indexed survey.');
      }
      const findings = await review(!!query.reviewUnused, reading.survey.generation, signal);
      signal.throwIfAborted();
      if (reading !== current) throw new Error('Directory changed while checking code warnings.');
      return {
        checkoutId: reading.survey.checkoutId,
        head: reading.survey.head,
        observedAt: reading.survey.observedAt,
        generation: findings?.generation ?? null,
        state: findings ? 'partial' : 'unavailable',
        ...(findings && { unused: findings.unused }),
        nodes: [],
        edges: [],
        coverage: {
          filesListed: 0, filesIndexed: 0, unresolved: 0, truncated: true,
          limitations: [ROAD_LIMITATION, ...(findings?.limitations ?? []),
            ...(!reading.survey.head ? ['Source revision unavailable.'] : [])],
        },
      };
    },
    source: 'indexed',
  };
}

export function useStandaloneProjectWork(scope: DashboardScope): SquadViewProps['projectWork'] {
  return useMemo(() => makeStandaloneProjectWork(scope), [scope]);
}
