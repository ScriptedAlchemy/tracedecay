import type { StrataMeasurementV1, ReachabilityMeasurementV1 } from '../../contracts/generated';
import type { MapQuery, ProjectWork, RepositoryEntry, RepositorySurvey } from './squad/model';

const extension = (path: string) => path.match(/\.[^./]+$/)?.[0].toLowerCase() ?? '';
const order = (a: RepositoryEntry, b: RepositoryEntry) =>
  Number(b.folder) - Number(a.folder) || a.path.localeCompare(b.path);

// Derive addresses from the same file census as Code. There is no Git
// authority here, so the survey supplies no history, actors or branch tips.
export function indexSurvey(project: string, map: Pick<StrataMeasurementV1, 'files' | 'graph_generation'>, observedAt: number) {
  const checkoutId = JSON.stringify([project, map.graph_generation]);
  const files = map.files.map(({ path }) => ({
    path, folder: false, files: 1, changed: 0, extension: extension(path),
  })).sort(order);
  const directories = new Map<string, RepositoryEntry[]>();
  function directory(name: string, prefix: string) {
    const cached = directories.get(name);
    if (cached) return cached;
    const entries = new Map<string, RepositoryEntry>();
    for (const file of files) {
      if (!file.path.startsWith(prefix)) continue;
      const end = file.path.indexOf('/', prefix.length);
      if (end < 0) entries.set(file.path, file);
      else {
        const path = file.path.slice(0, end);
        const previous = entries.get(path);
        entries.set(path, { path, folder: true, files: (previous?.files ?? 0) + 1, changed: 0, extension: '' });
      }
    }
    const children = [...entries.values()].sort(order);
    directories.set(name, children);
    return children;
  }
  function survey(query: MapQuery): RepositorySurvey {
    const prefix = query.directory ? query.directory + '/' : '';
    const search = query.search?.toLowerCase();
    const rows = query.branches ? [] : search ? files.filter(row => row.path.toLowerCase().includes(search))
      : query.filesOnly ? files.filter(row => row.path.startsWith(prefix)) : directory(query.directory, prefix);
    return {
      source: 'index', checkoutId, branch: null, head: null, baseline: null, shallow: false,
      count: rows.reduce((total,row) => total + row.files, 0), total: rows.length,
      partial: true, observedAt, tips: [], changes: [],
      entries: rows.slice(query.offset, query.offset + 12),
      largest: query.offset ? [] : rows.filter(row => row.folder).sort((a,b) => b.files - a.files || order(a,b)).slice(0, 6),
    };
  }
  function graph(load: () => Promise<ReachabilityMeasurementV1>): NonNullable<ProjectWork['readGraph']> {
    // One bounded scan serves all folder pages in a review. Always read
    // again on the next opt-in, even if the graph generation is unchanged.
    let lastReview = 0;
    let snapshot: ReachabilityMeasurementV1 | undefined;
    return async (query, signal) => {
      signal.throwIfAborted();
      const same = query.checkoutId === checkoutId && query.head === null;
      if (!query.reviewUnused) snapshot = undefined;
      let report: ReachabilityMeasurementV1 | undefined;
      if (same && query.reviewUnused) {
        report = snapshot && Date.now() - lastReview < 60_000 ? snapshot : await load();
      }
      signal.throwIfAborted();
      const verified = report && report.graph_generation === map.graph_generation ? report : undefined;
      if (verified && snapshot !== verified) {
        snapshot = verified;
        lastReview = Date.now();
      }
      return {
        checkoutId, head: null, observedAt, generation: verified?.graph_generation ?? null,
        state: verified ? 'partial' : same && !report ? 'unavailable' : 'stale',
        nodes: [], edges: [],
        coverage: {
          filesListed: files.length, filesIndexed: files.length, unresolved: 0, truncated: false,
          limitations: verified?.limitations ?? ['No connections are projected on this map.'],
        },
        ...(verified && { unused: {
          candidates: verified.candidates.map(({ line, ...row }) => ({ ...row, startLine: line })),
          unmounted: verified.unmounted, limited: false,
        } }),
      };
    };
  }
  return { survey, graph };
}
