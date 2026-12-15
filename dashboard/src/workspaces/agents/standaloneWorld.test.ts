import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CodeIndexWorktreeFreshnessV1, StrataMeasurementV1 } from '../../contracts/generated.ts';
import type { DashboardScope } from '../../data/scope/store.ts';
import { fixtureEnvelope } from '../../test/fixtureEnvelope.ts';
import { makeStandaloneProjectWork } from './standaloneWorld.ts';
import type { MapQuery } from './squad/model.ts';
import { locateStreet } from './squad/village/threadTravel.ts';
import { surveySize } from './squad/village/coastalDistrict.ts';
import { worldMap } from './squad/village/worldmap.ts';

const scope = { kind: 'project', projectId: 'project/a', activation: 'active', label: 'Project A' } as const;
const prefix = '/api/projects/project%2Fa';
const freshnessPath = prefix + '/code-index/freshness';
const strataPath = prefix + '/plugins/graph/strata';
const generation = 'graph-generation';
const observed = 1_765_600_000_000;
const root = { directory: '', offset: 0, branches: false } satisfies MapQuery;
const paths = ['build.rs', 'src/nested/other.rs', 'src/start.rs', 'src-long/start.rs', 'no-symbols.rs'];

function envelope(payload: unknown, overrides = {}) {
  return {
    ...fixtureEnvelope(payload),
    scope: { project_id: scope.projectId, storage_mode: 'local', store_root: '/store/a' },
    authorization: { outcome: 'authorized' },
    freshness: { state: 'fresh', observed_at_micros: observed * 1000, watermark: null },
    ...overrides,
  };
}

function strata(files = paths, overrides = {}) {
  const measurement: StrataMeasurementV1 = {
    graph_generation: generation,
    granularity: 'file',
    dependency_edge_kinds: ['calls', 'uses'],
    algorithm: 'tarjan_scc_then_longest_path',
    cluster_ordering: 'dsm_boundary_edges_desc_then_file_count_desc',
    clusters: [],
    files: files.map(path => ({ path, depth: 1, scc_size: 2, chain: ['build.rs', 'src/start.rs'] })),
    scan: { cache_scope: 'graph_generation', cache_state: 'hit', files_examined: files.length, dependency_edges_examined: 1 },
    ideal_depth: 2,
    max_depth: 1,
  };
  return envelope({ status: 'measured', measurement }, {
    version: { entity_version: null, graph_version: generation },
    ...overrides,
  });
}

function freshness(overrides: Partial<CodeIndexWorktreeFreshnessV1> = {}, envelopeOverrides = {}) {
  const worktree: CodeIndexWorktreeFreshnessV1 = {
    coverage: 'complete', latest_generation_id: generation, code_graph_serving: { state: 'ready' },
    hook_hint_count: null, last_reconcile_micros: null, parked: null, progress: null,
    rebuild_in_flight: false, repository_id: 'repository', sealed_at_micros: null,
    snapshot_content_identity: null, source_reference: 'refs/heads/feature/actual',
    source_revision: 'source-revision', staleness_state: 'fresh', worktree_id: 'worktree',
    worktree_root: '/workspace/a', ...overrides,
  };
  return envelope({ note: 'Mounted index', worktrees: [worktree] }, envelopeOverrides);
}

function serve({ index = freshness(), graph = strata(), graphStatus = 200 }: {
  index?: unknown;
  graph?: unknown;
  graphStatus?: number;
} = {}) {
  const fetch = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url === strataPath) return Response.json(graph, { status: graphStatus });
    if (url === freshnessPath) return Response.json(index);
    throw new Error('Unexpected URL ' + url);
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

const signal = () => new AbortController().signal;
const work = () => makeStandaloneProjectWork(scope)!;

afterEach(() => vi.unstubAllGlobals());

describe('standalone indexed project survey', () => {
  it('creates readers only with an explicit active project and fetches only on survey', () => {
    const fetch = serve();
    const inactive: DashboardScope[] = [
      { kind: 'all' },
      { ...scope, activation: 'selected' },
      { ...scope, activation: 'unresolved' },
      { ...scope, activation: 'absent' },
    ];
    for (const selection of inactive) expect(makeStandaloneProjectWork(selection)).toBeUndefined();
    expect(work().readMap).toBeTypeOf('function');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('projects only scoped indexed paths and their directory prefixes into doors', async () => {
    const fetch = serve();
    const { readMap } = work();
    const requestSignal = signal();
    const survey = await readMap!(root, requestSignal);
    expect(survey).toMatchObject({
      source: 'indexed', projectId: scope.projectId, generation, checkoutId: 'worktree', branch: 'feature/actual', head: 'source-revision',
      count: 5, total: 4, observedAt: observed, partial: true, tips: [], changes: [],
    });
    expect(survey.entries.map(({ path, folder, files }) => [path, folder, files])).toEqual([
      ['build.rs', false, 1], ['no-symbols.rs', false, 1], ['src', true, 2], ['src-long', true, 1],
    ]);
    expect(fetch.mock.calls.map(([url, init]) => [url, init?.signal])).toEqual([
      [freshnessPath, requestSignal], [strataPath, requestSignal],
    ]);
    const folder = await readMap!({ ...root, directory: 'src' }, signal());
    expect(folder.entries.map(({ path }) => path)).toEqual(['src/nested', 'src/start.rs']);
    const street = await readMap!({ ...root, directory: 'src', filesOnly: true, offset: 1 }, signal());
    expect(street.entries.map(({ path }) => path)).toEqual(['src/start.rs']);
    const search = await readMap!({ ...root, search: 'NESTED' }, signal());
    expect(search.entries.map(({ path }) => path)).toEqual(['src/nested', 'src/nested/other.rs']);
    await expect(readMap!({ ...root, directory: 'missing' }, signal())).rejects.toThrow('absent');
  });

  it('locates the actual page of a nested file using the manual page order', async () => {
    const files = Array.from({ length: surveySize * 3 }, (_, i) => 'src/file-' + String(i).padStart(3, '0'));
    serve({ graph: strata([...files, 'src/deeper/file', 'other/file'].reverse()) });
    const { readMap } = work();
    const survey = await readMap!(root, signal());
    const path = files[surveySize * 2 + 1]!;
    const located = await locateStreet(path, survey, readMap!, signal());
    expect(located?.query).toEqual({ directory: 'src', offset: surveySize * 2, branches: false });
    expect(located?.page.entries).toHaveLength(surveySize);
    expect(located?.page.entries[2]).toMatchObject({ path, ordinal: surveySize * 2 + 2 });
    expect(located?.page).toEqual(await readMap!(located!.query, signal()));
    for (const locate of ['other/file', 'src/deeper', 'src/deeper/file', 'src/missing']) {
      await expect(readMap!({ ...root, directory: 'src', locate }, signal())).rejects.toThrow('absent');
    }
  });

  it('rejects a new index generation or project during a file visit even at the same HEAD', async () => {
    serve();
    const { readMap } = work();
    const survey = await readMap!(root, signal());
    const path = 'src/start.rs';
    const page = await readMap!({ ...root, directory: 'src', locate: path }, signal());
    if (page.source !== 'indexed') throw new Error('Expected an indexed street');
    for (const changed of [{ generation: 'new-index' }, { projectId: 'other' }]) {
      expect(await locateStreet(path, survey, async () => ({ ...page, ...changed }), signal())).toBeUndefined();
    }
  });

  it('omits unsafe paths and reports a measured empty index distinctly from refusal', async () => {
    serve({ graph: strata(['../escape.ts', '/other.ts', 'a/.git/config', 'a\\wrong.ts', 'local/ok.ts']) });
    const { readMap } = work();
    expect((await readMap!(root, signal())).entries.map(entry => entry.path)).toEqual(['local']);
    serve({ graph: strata([]) });
    expect(await readMap!(root, signal())).toMatchObject({ entries: [], count: 0, total: 0, partial: true });
    serve({ graph: strata(['a', 'a/b']) });
    await expect(readMap!(root, signal())).rejects.toThrow('conflicting');
  });

  it('shows only indexed streets when the ready generation documents omitted sources', async () => {
    serve({ index: freshness({
      coverage: 'partial_omitted_sources',
      omitted_sources: { count: 1, sources: [{
        display_path: 'withheld/file.json', git_path_bytes: [], reason: { kind: 'privacy_withheld', detail: 'withheld' },
      }] },
    }) });
    const { readMap } = work();
    const page = await readMap!(root, signal());
    expect(page).toMatchObject({ partial: true, omitted: 1, count: paths.length });
    expect(JSON.stringify(page)).not.toContain('withheld');
    await expect(readMap!({ ...root, directory: 'withheld' }, signal())).rejects.toThrow('absent');
  });

  it.each([
    ['undocumented omissions', { index: freshness({ coverage: 'partial_omitted_sources' }) }],
    ['wrong project graph', { graph: strata(paths, { scope: { project_id: 'wrong', storage_mode: 'local', store_root: '/store/a' } }) }],
    ['wrong project index', { index: freshness({}, { scope: { project_id: 'wrong', storage_mode: 'local', store_root: '/store/a' } }) }],
    ['denied graph', { graph: strata(paths, { authorization: { outcome: 'denied' } }) }],
    ['stale graph', { graph: strata(paths, { freshness: { state: 'stale', observed_at_micros: observed * 1000, watermark: null } }) }],
    ['an unavailable index', { index: envelope({ note: 'No index', worktrees: [] }, { domain_state: 'unknown' }) }],
    ['a stale index', { index: freshness({ staleness_state: 'stale' }) }],
    ['a different generation', { index: freshness({ latest_generation_id: 'later-generation' }) }],
    ['a different project store', { index: freshness({}, { scope: { project_id: scope.projectId, storage_mode: 'local', store_root: '/store/b' } }) }],
    ['incomplete worktree coverage', { index: freshness({ coverage: 'partial_source_verification' }) }],
    ['missing worktree provenance', { index: freshness({ worktree_id: null }) }],
    ['a graph refusal', { graph: envelope({ status: 'unmeasured', reason: 'graph_authority_unavailable', detail: 'Verified graph unavailable' }), graphStatus: 503 }],
    ['a gateway refusal', { graph: { status: 'not_found', project_id: scope.projectId }, graphStatus: 404 }],
  ])('withholds doors after %s', async (_name, responses) => {
    const { readMap, readGraph } = work();
    serve();
    const initial = await readMap!(root, signal());
    serve(responses);
    await expect(readMap!(root, signal())).rejects.toThrow();
    await expect(readGraph!({ ...initial, paths: ['src'] }, signal())).rejects.toThrow('does not match');
  });

  it('keeps a generation-addressed directory when the index has no source revision', async () => {
    serve({ index: freshness({ source_revision: null }) });
    const { readMap, readGraph } = work();
    const survey = await readMap!(root, signal());
    expect(survey).toMatchObject({ head: null, generation, partial: true });
    const graph = await readGraph!({ ...survey, paths: ['build.rs'] }, signal());
    expect(graph.coverage.limitations).toContain('Source revision unavailable.');
    expect(worldMap(survey.entries, survey, graph).routes).toEqual([]);
  });

  it('exposes the route limitation without interpreting dependency chains as edges', async () => {
    const fetch = serve();
    const { readMap, readGraph, readIssues } = work();
    const survey = await readMap!(root, signal());
    const query = { checkoutId: survey.checkoutId, head: survey.head, paths: ['build.rs', 'src'] };
    const graph = await readGraph!(query, signal());
    expect(graph.state).toBe('unavailable');
    expect(graph.coverage.limitations).toEqual([expect.stringContaining('edge authority')]);
    expect(worldMap(survey.entries, survey, graph).routes).toEqual([]);
    await expect(readGraph!({ ...query, checkoutId: 'other' }, signal())).rejects.toThrow('does not match');
    expect(readIssues).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('discards a delayed authorized survey after a newer request loses access', async () => {
    const { readMap, readGraph } = work();
    const fetch = serve();
    const first = await readMap!(root, signal());
    let release!: (response: Response) => void;
    fetch.mockImplementationOnce(() => new Promise<Response>(resolve => { release = resolve; }));
    const pending = readMap!(root, signal());
    serve({ graph: strata(paths, { authorization: { outcome: 'denied' } }) });
    await expect(readMap!(root, signal())).rejects.toThrow('no authority');
    release(Response.json(freshness()));
    await expect(pending).rejects.toThrow('superseded');
    await expect(readGraph!({ ...first, paths: ['src'] }, signal())).rejects.toThrow('does not match');
    serve();
    await expect(readMap!(root, signal())).resolves.toEqual(first);
  });

  it('preserves cancellation and skips unsupported branch reads', async () => {
    const fetch = serve();
    const controller = new AbortController();
    controller.abort();
    const { readMap } = work();
    await expect(readMap!(root, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    await expect(readMap!({ ...root, branches: true }, signal())).rejects.toThrow('Branch browsing is unavailable');
    expect(fetch).not.toHaveBeenCalled();
  });
});

it('limits warnings to the current checkout, generation and review without inventing routes', async () => {
  const fetch = serve();
  const { readMap, readGraph } = work();
  const survey = await readMap!(root, signal());
  const query = { ...survey, paths: ['src'] };
  const report = (graph_generation: string) => Response.json(envelope({ status: 'measured', measurement: {
    graph_generation, limitations: ['Partial'],
    candidates: [{ id: 'exact', name: 'render', path: 'src/start.rs', line: 19 }],
    unmounted: [{ path: 'src/nested/other.rs', manifest: 'Cargo.toml', package: 'app', ecosystem: 'cargo' }],
  } }, { version: { graph_version: generation, entity_version: null } }));
  fetch.mockClear();
  fetch.mockImplementation(async () => report(generation));
  expect((await readGraph!(query, signal())).unused).toBeUndefined();
  const check = { ...query, reviewUnused: true };
  await expect(readGraph!({ ...check, checkoutId: 'other' }, signal())).rejects.toThrow('does not match');
  expect(fetch).not.toHaveBeenCalled();
  const evidence = await readGraph!(check, signal());
  expect(evidence.unused?.candidates[0]?.startLine).toBe(19);
  expect(evidence.unused?.unmounted?.[0]?.path).toBe('src/nested/other.rs');
  expect(evidence.edges).toEqual([]);
  await readGraph!({ ...check, paths: ['src/start.rs'] }, signal());
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0]![0]).toBe(prefix + '/plugins/graph/reachability');
  await readGraph!(query, signal());
  fetch.mockImplementation(async () => report('g2'));
  await expect(readGraph!(check, signal())).rejects.toThrow('index changed');
  expect(fetch).toHaveBeenCalledTimes(2);
});
