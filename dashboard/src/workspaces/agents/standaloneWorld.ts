import {
  StructureReadV17Schema as VerifiedFileSchema,
  StructureReadV18Schema as VerifiedDirectorySchema,
  type DashboardEnvelopeV1,
  type VerifiedDirectoryFileV1,
  type VerifiedFileMeasurementV1,
} from '../../contracts/generated.ts';
import { fetchEnvelope, type EnvelopeResult } from '../../data/query/envelope.ts';
import { scopedUrl, type DashboardScope } from '../../data/scope/store.ts';
import type {
  GraphQuery, IndexedAddress, IndexedSurvey, MapQuery, ProjectWork, RepositoryEntry, RepositoryGraph,
} from './squad/model.ts';
import { SourceVerificationError, SupersededReadError } from './squad/model.ts';
import { standaloneReview } from './standaloneReview.ts';
import { districtSurvey, inStreetOrder, neighbourhood, type DistrictSurvey } from '../../../scripts/bramblewick-index/districts.mjs';
import { surveySize } from './squad/village/coastalDistrict.ts';

const directoryRoute = '/api/plugins/graph/verified-directory';
const fileRoute = '/api/plugins/graph/verified-file';
const maxDirectoryPages = 64;
const graphFilesPerPlot = 2;
const staticCalls = new Set(['syntax_exact', 'name_resolved', 'compiler_or_lsp_resolved']);

type ProjectScope = Extract<DashboardScope, { kind: 'project' }>;
type IndexIdentity = {
  worktree_id: string;
  revision: string;
  graph_generation: string;
};
type Catalog = {
  identity: IndexIdentity;
  scope: DashboardEnvelopeV1<unknown>['scope'];
  files: Map<string, VerifiedDirectoryFileV1>;
  observedAt: number;
  branch: string | null;
  truncated: boolean;
  omitted: number;
};

function currentReading<T>(scope: ProjectScope, result: EnvelopeResult<T>): DashboardEnvelopeV1<T> {
  if (result.outcome === 'transport') throw new Error(result.detail ?? 'Indexed repository read ' + result.state);
  const { envelope } = result;
  if (envelope.scope.project_id !== scope.projectId || envelope.authorization.outcome !== 'authorized') {
    throw new Error('The reading has no authority for this project.');
  }
  if ((envelope.domain_state !== 'ready' && envelope.domain_state !== 'partial') ||
      envelope.freshness.state !== 'fresh' || envelope.freshness.observed_at_micros === null) {
    throw new Error(envelope.coverage.omission_reasons[0] ?? 'The indexed repository reading is unavailable or stale.');
  }
  return envelope;
}

const sameIndex = (a: IndexIdentity, b: IndexIdentity) =>
  a.worktree_id === b.worktree_id && a.revision === b.revision && a.graph_generation === b.graph_generation;

function checkIdentity(envelope: DashboardEnvelopeV1<unknown>, identity: IndexIdentity, catalog?: Catalog) {
  if (!identity.worktree_id || !identity.revision || !identity.graph_generation ||
      identity.graph_generation !== envelope.version.graph_version ||
      (catalog && (catalog.identity.worktree_id !== identity.worktree_id ||
        catalog.identity.revision !== identity.revision || catalog.identity.graph_generation !== identity.graph_generation ||
        catalog.scope.store_root !== envelope.scope.store_root || catalog.scope.storage_mode !== envelope.scope.storage_mode))) {
    throw new Error('The checkout or graph generation changed during the read.');
  }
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
  // Files first. Without permanent lots the page order is also the order of the doors.
  matching.sort((a, b) => Number(a.folder) - Number(b.folder) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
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

async function readCatalog(scope: ProjectScope, directory: string, signal: AbortSignal) {
  if (directory && !safePath(directory)) throw new Error('Invalid repository directory.');
  const params = new URLSearchParams({ directory });
  let catalog: Catalog | undefined;
  const seen = new Set<string>();
  for (let page = 0; page < maxDirectoryPages; page++) {
    const url = scopedUrl(scope, directoryRoute) + '?' + params;
    const result = await fetchEnvelope(url, VerifiedDirectorySchema, { signal, cache: 'no-store' });
    signal.throwIfAborted();
    const envelope = currentReading(scope, result);
    if (envelope.payload.status !== 'measured') throw new Error(envelope.payload.detail);
    const value = envelope.payload.measurement;
    checkIdentity(envelope, value, catalog);
    const next = value.next_after;
    if (value.directory !== directory || value.files.length > 100 ||
        !Number.isSafeInteger(value.omitted_sources) || value.omitted_sources < 0 ||
        (catalog && catalog.omitted !== value.omitted_sources) ||
        (next === null ? envelope.domain_state !== 'ready' || envelope.coverage.completeness !== 'complete'
          : !next || value.files.at(-1)?.path !== next || envelope.domain_state !== 'partial' ||
            envelope.coverage.omission_reasons.join() !== 'directory_has_more')) {
      throw new Error('The repository directory page is incomplete or inconsistent.');
    }
    const branch = value.source_reference?.startsWith('refs/heads/') ? value.source_reference.slice(11) : null;
    catalog ??= {
      identity: value, scope: envelope.scope, branch, files: new Map(), truncated: false,
      omitted: value.omitted_sources,
      observedAt: envelope.freshness.observed_at_micros! / 1000,
    };
    if (catalog.branch !== branch) throw new Error('The branch changed during the directory read.');
    for (const file of value.files) {
      if (seen.has(file.path) || (directory && !file.path.startsWith(directory + '/'))) {
        throw new Error('A directory page repeated a file or returned a different directory.');
      }
      seen.add(file.path);
      if (!safePath(file.path) || ['deleted', 'renamed', 'ignored'].includes(file.disposition)) continue;
      if (file.disposition === 'present' && (!file.file_occurrence_id || !file.content_digest)) {
        throw new Error('The file is missing a verified identity.');
      }
      catalog.files.set(file.path, file);
    }
    if (next === null) return catalog;
    params.set('after', next);
    params.set('worktree_id', value.worktree_id);
    params.set('graph_generation', value.graph_generation);
  }
  catalog!.truncated = true;
  return catalog!;
}

async function readFile(scope: ProjectScope, catalog: Catalog, row: VerifiedDirectoryFileV1, source: boolean, signal: AbortSignal) {
  const params = new URLSearchParams({ path: row.path, include_source: String(source) });
  const result = await fetchEnvelope(scopedUrl(scope, fileRoute) + '?' + params,
    VerifiedFileSchema, { signal, cache: 'no-store' });
  signal.throwIfAborted();
  const envelope = currentReading(scope, result);
  if (envelope.payload.status !== 'measured') throw new Error(envelope.payload.detail);
  const file = envelope.payload.measurement;
  checkIdentity(envelope, file, catalog);
  if (file.path !== row.path || file.file_occurrence_id !== row.file_occurrence_id ||
      file.content_digest !== row.content_digest) {
    throw new Error('The file no longer matches the verified directory.');
  }
  return { file, limitations: envelope.coverage.omission_reasons };
}

async function sourceDigest(source: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source));
  return 'sha256:' + Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

function projectGraph(catalog: Catalog, files: VerifiedFileMeasurementV1[], limitations: Set<string>): RepositoryGraph {
  const nodes: RepositoryGraph['nodes'][number][] = [];
  const edges: RepositoryGraph['edges'][number][] = [];
  const paths = new Map<string, string>();
  let unresolved = 0;
  for (const file of files) {
    const missing = new Map<string, number>();
    for (const call of file.unresolved_calls) {
      const id = call.from_occurrence_id;
      missing.set(id, (missing.get(id) ?? 0) + 1);
      unresolved++;
    }
    for (const symbol of file.symbols) {
      const id = symbol.occurrence_id;
      if (!id || paths.has(id)) throw new Error('Ambiguous symbol occurrence.');
      paths.set(id, file.path);
      nodes.push({ id, path: file.path, kind: symbol.kind, unresolved: missing.get(id) ?? 0 });
    }
  }
  for (const file of files) {
    for (const call of file.calls) {
      const { from_occurrence_id: source, to_occurrence_id: target, kind, authority, evidence_span } = call;
      if (kind !== 'calls' || !staticCalls.has(authority) || paths.get(source) !== file.path ||
          !call.target_path || paths.get(target) !== call.target_path) {
        limitations.add('Calls outside the verified files or without static endpoints are omitted.');
        continue;
      }
      edges.push({ id: JSON.stringify([source, target, kind, evidence_span.start_byte, evidence_span.end_byte]),
        source, target, kind, authority });
    }
  }
  return {
    checkoutId: catalog.identity.worktree_id, head: catalog.identity.revision,
    generation: catalog.identity.graph_generation, observedAt: catalog.observedAt,
    state: 'partial', nodes, edges,
    coverage: {
      filesListed: catalog.files.size, filesIndexed: files.length, unresolved,
      truncated: limitations.size > 0 || files.length < catalog.files.size, limitations: [...limitations],
    },
  };
}

export function makeStandaloneProjectWork(scope: DashboardScope) {
  if (scope.kind !== 'project' || !scope.projectId ||
      (scope.activation !== 'active' && scope.activation !== 'selected')) return undefined;
  const { projectId } = scope;
  const review = standaloneReview(scope);
  let current: Catalog | undefined;
  let plan: { checkout: string; revision: string; survey: DistrictSurvey } | undefined;
  // Reads overlap. `settled` is the newest one that has answered.
  let request = 0, settled = 0;

  function match(query: GraphQuery | IndexedAddress) {
    if (!current || current.identity.worktree_id !== query.checkoutId || current.identity.revision !== query.head ||
        query.projectId !== projectId ||
        current.identity.graph_generation !== query.generation) {
      throw new SourceVerificationError('The graph request does not match the indexed worktree survey.');
    }
    return current;
  }

  return {
    startOnFoot: true,
    source: 'indexed',
    async readMap(query, signal) {
      signal.throwIfAborted();
      if (query.branches) throw new Error('Branch browsing is unavailable for a TraceDecay code index.');
      if (!Number.isSafeInteger(query.offset) || query.offset < 0) throw new Error('Invalid repository street offset.');
      const reading = ++request;
      try {
        const catalog = await readCatalog(scope, query.directory, signal);
        signal.throwIfAborted();
        const entries = indexedEntries([...catalog.files.keys()]);
        const { count, matching } = surveyEntries(entries, query);
        const revision = JSON.stringify([catalog.identity.worktree_id, catalog.identity.revision, catalog.identity.graph_generation]);
        // An older read still counts when the newer answer described the same index.
        if (reading < settled && !(current && sameIndex(current.identity, catalog.identity)))
          throw new SupersededReadError('Directory read superseded.');
        if (!query.directory) {
          const checkout = catalog.identity.worktree_id;
          const previous = plan?.checkout === checkout ? plan.survey : undefined;
          plan = { checkout, revision, survey: districtSurvey(catalog.files.keys(), { previous }) };
        }
        // A truncated catalog can still supply deep searches. Never invent
        // global lots from one subtree or mix two generations on a street.
        const land = !query.filesOnly && !query.search && plan?.revision === revision &&
          matching.every(({ folder, path }) => (folder ? plan!.survey.entrances : plan!.survey.parcels).has(path)) ? plan.survey : undefined;
        if (land) inStreetOrder(land, matching);
        const offset = pageOffset(matching, query);
        const quarter = land && neighbourhood(land, query.directory);
        const survey: IndexedSurvey = {
          source: 'indexed', projectId: scope.projectId, generation: catalog.identity.graph_generation,
          checkoutId: catalog.identity.worktree_id, head: catalog.identity.revision,
          branch: catalog.branch, observedAt: catalog.observedAt,
          baseline: null, shallow: false, partial: true, count, total: matching.length,
          ...(catalog.omitted > 0 && { omitted: catalog.omitted }),
          entries: matching.slice(offset, offset + surveySize).map((entry, index) => ({ ...entry, ordinal: offset + index,
            ...(land && (entry.folder ? { entrance: land.entrances.get(entry.path)! } : { parcel: land.parcels.get(entry.path)! })) })),
          ...(land?.entrances.has(query.directory) && { entrance: land.entrances.get(query.directory)! }),
          ...(land && { hills: land.hills }),
          ...(quarter && { neighbourhood: { ...quarter, files: count, changed: 0, extension: '' } }),
          largest: [], tips: [], changes: [],
        };
        current = catalog;
        settled = Math.max(settled, reading);
        return survey;
      } catch (error) {
        if (reading > settled && !signal.aborted) {
          settled = reading;
          current = undefined;
        }
        throw error;
      }
    },
    async readGraph(query, signal) {
      signal.throwIfAborted();
      const catalog = match(query);
      const files: VerifiedFileMeasurementV1[] = [];
      const limitations = new Set<string>();
      if (catalog.truncated) limitations.add('Only the first part of this directory is listed.');
      const selected = new Set<VerifiedDirectoryFileV1>();
      for (const path of new Set(query.paths.slice(0, surveySize))) {
        let count = 0;
        for (const file of catalog.files.values()) {
          if (file.path !== path && !file.path.startsWith(path + '/')) continue;
          if (file.disposition !== 'present') {
            limitations.add('Some files have no indexed symbols.');
          } else if (++count <= graphFilesPerPlot) selected.add(file);
          else {
            limitations.add('Only some files in each directory were checked for calls.');
            break;
          }
        }
      }
      const rows = [...selected];
      for (let start = 0; start < rows.length; start += 4) {
        const group = await Promise.all(rows.slice(start, start + 4).map(row => readFile(scope, catalog, row, false, signal)));
        signal.throwIfAborted();
        if (catalog !== current) throw new Error('Directory changed while checking connections.');
        for (const item of group) {
          files.push(item.file);
          for (const reason of item.limitations) limitations.add(reason);
        }
      }
      const findings = await review(!!query.reviewUnused, catalog.identity.graph_generation, signal);
      signal.throwIfAborted();
      if (catalog !== current) throw new Error('Directory changed while checking connections.');
      for (const reason of findings?.limitations ?? []) limitations.add(reason);
      const graph = projectGraph(catalog, files, limitations);
      return findings ? { ...graph, unused: findings.unused } : graph;
    },
    async readSource(query, signal) {
      signal.throwIfAborted();
      const catalog = match(query);
      const row = catalog.files.get(query.path);
      if (!row || row.disposition !== 'present') {
        throw new Error(row ? 'Source unavailable for this file (' + row.disposition + ').' : 'File absent from the directory.');
      }
      let file, limitations;
      try {
        ({ file, limitations } = await readFile(scope, catalog, row, true, signal));
        if (file.source === null || await sourceDigest(file.source) !== row.content_digest) {
          throw new Error('Source bytes no longer match the verified directory.');
        }
        signal.throwIfAborted();
        if (catalog !== current) throw new Error('Source changed during the read.');
      } catch (error) {
        signal.throwIfAborted();
        if (catalog === current) current = undefined;
        throw new SourceVerificationError(error instanceof Error ? error.message : 'Unable to verify source.');
      }
      if (file.source.includes('\0')) throw new Error('Files containing NUL bytes cannot be displayed as text.');
      const unlocated = file.unresolved_calls.length > 0 || file.calls.some(call => !call.target_path);
      return {
        path: file.path, digest: file.content_digest, generation: file.graph_generation,
        source: file.source,
        limitations: unlocated ? [...limitations, 'Some call targets have no verified location in this checkout.'] : limitations,
        symbols: file.symbols.map(symbol => ({
          id: symbol.identity, occurrence: symbol.occurrence_id,
          name: symbol.qualified_name, kind: symbol.kind,
          // The graph counts rows from zero. SourceDirectory shows one-based, inclusive lines.
          line: symbol.start_line + 1, endLine: symbol.start_line + symbol.line_span,
        })),
      };
    },
  } satisfies ProjectWork;
}
