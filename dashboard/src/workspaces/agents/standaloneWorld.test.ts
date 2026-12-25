import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fixtureEnvelope } from '../../test/fixtureEnvelope.ts';
import { makeStandaloneProjectWork } from './standaloneWorld.ts';
import { SourceVerificationError, SupersededReadError, type MapQuery } from './squad/model.ts';
import { locateStreet } from './squad/village/threadTravel.ts';
import { surveySize } from './squad/village/coastalDistrict.ts';
import { worldMap } from './squad/village/worldmap.ts';

const scope = { kind: 'project', projectId: 'project/a', activation: 'active', label: 'Checkout' } as const;
const second = { ...scope, activation: 'selected', projectId: 'project/b' } as const;
const identity = { worktree_id: 'worktree', revision: 'revision', graph_generation: 'graph-generation' };
const observed = 1_765_600_000_000;
const root = { directory: '', offset: 0, branches: false } satisfies MapQuery;
const paths = ['build.rs', 'no-symbols.rs', 'src-long/start.rs', 'src/nested/other.rs', 'src/start.rs'];
const signal = () => new AbortController().signal;
const work = () => makeStandaloneProjectWork(scope)!;
const span = { start_byte: 0, end_byte: 4 };
const call = {
  from_occurrence_id: 'build.rs#1', to_occurrence_id: 'src/start.rs#1', target_path: 'src/start.rs',
  kind: 'calls', authority: 'name_resolved', evidence_span: span,
};

function envelope(measurement: unknown, overrides = {}, omissions: string[] = []) {
  const fixture = fixtureEnvelope({ status: 'measured', measurement }, omissions.length ? 'partial' : 'ready');
  return {
    ...fixture,
    scope: { project_id: scope.projectId, storage_mode: 'local', store_root: '/store/a' },
    authorization: { outcome: 'authorized' },
    version: { entity_version: null, graph_version: identity.graph_generation },
    freshness: { state: 'fresh', observed_at_micros: observed * 1000, watermark: null },
    coverage: {
      ...fixture.coverage as object, completeness: omissions.length ? 'partial' : 'complete', omission_reasons: omissions,
    },
    ...overrides,
  };
}

function text(path: string) {
  return '// ' + path + '\nfn run() {\n}\n';
}

function row(path: string, source = text(path)) {
  const digest = 'sha256:' + createHash('sha256').update(source).digest('hex');
  return { path, disposition: 'present', content_digest: digest, file_occurrence_id: 'file-' + path };
}

function directory(files = paths, overrides = {}, extra = {}, next: string | null = null) {
  return envelope({
    ...identity, directory: '', omitted_sources: 0, source_reference: 'refs/heads/feature/actual',
    files: files.map(path => row(path)), next_after: next, ...overrides,
  }, extra, next ? ['directory_has_more'] : []);
}

function file(path: string, include: boolean, overrides = {}, extra = {}) {
  const { disposition: _, ...indexed } = row(path);
  return envelope({
    ...identity, ...indexed,
    symbols: [{
      identity: 'stable-' + path, occurrence_id: path + '#1', kind: 'function',
      qualified_name: path + '::run', source_span: span, start_line: 1, line_span: 2,
    }],
    calls: path === 'build.rs' ? [call] : [],
    unresolved_calls: [], source: include ? text(path) : null, ...overrides,
  }, extra);
}

function serve(files = paths, handler?: (url: URL) => unknown) {
  const fetch = vi.fn(async (path: string, _init?: RequestInit) => {
    const url = new URL(path, 'http://local');
    const result = await handler?.(url);
    if (result !== undefined) return result instanceof Response ? result : Response.json(result);
    const params = url.searchParams;
    if (url.pathname.endsWith('/verified-directory')) {
      const dir = params.get('directory')!;
      return Response.json(directory(files.filter(path => !dir || path.startsWith(dir + '/')), { directory: dir }));
    }
    if (url.pathname.endsWith('/verified-file')) {
      return Response.json(file(params.get('path')!, params.get('include_source') === 'true'));
    }
    throw new Error('Unexpected URL ' + path);
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

afterEach(() => vi.unstubAllGlobals());

describe('verified standalone project survey', () => {
  it('reads both registered scopes on demand and keeps a second checkout’s same-named files separate', async () => {
    const fetch = serve(paths, url => url.pathname.includes('project%2Fb')
      ? directory(paths, { worktree_id: 'other' }, {
          scope: { project_id: second.projectId, storage_mode: 'local', store_root: '/store/b' },
        }) : undefined);
    expect(makeStandaloneProjectWork({ kind: 'all' })).toBeUndefined();
    for (const activation of ['unresolved', 'absent'] as const) {
      expect(makeStandaloneProjectWork({ ...scope, activation })).toBeUndefined();
    }
    const first = work(), other = makeStandaloneProjectWork(second)!;
    expect(fetch).not.toHaveBeenCalled();
    const original = await first.readMap(root, signal());
    expect(await other.readMap(root, signal())).toMatchObject({ checkoutId: 'other', projectId: second.projectId });
    await expect(other.readSource({ ...original, path: 'build.rs' }, signal())).rejects.toThrow('does not match');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('follows the server cursor within one generation and uses the same order for folders and search', async () => {
    const fetch = serve(paths, url => {
      if (url.searchParams.get('directory') !== '') return;
      if (!url.searchParams.has('after')) return directory(paths.slice(0, 2), {}, {}, paths[1]);
      return directory(paths.slice(2));
    });
    const { readMap } = work();
    const requestSignal = signal();
    const survey = await readMap(root, requestSignal);
    expect(survey).toMatchObject({
      source: 'indexed', projectId: scope.projectId, generation: identity.graph_generation, checkoutId: 'worktree',
      branch: 'feature/actual', head: 'revision', count: 5, total: 4, observedAt: observed, partial: true, tips: [], changes: [],
    });
    // Files first, then folders, each in the order they stand on the street.
    expect(survey.entries.map(({ folder }) => folder)).toEqual([false, false, true, true]);
    expect(survey.entries.map(({ path, folder, files }) => [path, folder, files]).sort()).toEqual([
      ['build.rs', false, 1], ['no-symbols.rs', false, 1], ['src', true, 2], ['src-long', true, 1],
    ]);
    const prefix = '/api/projects/project%2Fa/plugins/graph/verified-directory?directory=';
    expect(fetch.mock.calls.map(([url, init]) => [url, init?.signal])).toEqual([
      [prefix, requestSignal], [prefix + '&after=no-symbols.rs&worktree_id=worktree&graph_generation=graph-generation', requestSignal],
    ]);
    const folder = await readMap({ ...root, directory: 'src' }, signal());
    // A folder's own files stand before its subfolders. Files have lots, and folders have entrances.
    expect(folder.entries.map(({ path }) => path)).toEqual(['src/start.rs', 'src/nested']);
    const entries = [...survey.entries, ...folder.entries];
    expect(entries.every(entry => entry.folder ? entry.entrance && entry.parcel === undefined : entry.parcel !== undefined)).toBe(true);
    const lots = entries.flatMap(entry => entry.parcel ?? []);
    expect(new Set(lots).size).toBe(3);
    expect(folder.entrance).toEqual(survey.entries.find(entry => entry.path === 'src')!.entrance);
    expect(folder.neighbourhood).toMatchObject({ begins: ['src'], files: 2, ways: [{ path: 'src/nested' }] });
    const street = await readMap({ ...root, directory: 'src', filesOnly: true, offset: 1 }, signal());
    expect(street.entries.map(({ path }) => path)).toEqual(['src/start.rs']);
    const search = await readMap({ ...root, search: 'NESTED' }, signal());
    expect(search.entries.map(({ path }) => path)).toEqual(['src/nested/other.rs', 'src/nested']);
    await expect(readMap({ ...root, directory: 'missing' }, signal())).rejects.toThrow('absent');
  });

  const place = ({ parcel, entrance }: { parcel?: number; entrance?: { row: number } }) => parcel ?? 'row ' + entrance!.row;
  it('retains parcels across a larger catalog only for the same worktree', async () => {
    const read = work();
    const files = [...paths];
    let checkout = identity.worktree_id;
    const fetch = serve(files, url => {
      const page = url.searchParams.has('after') ? files.slice(100) : files.slice(0, 100);
      return directory(page, { worktree_id: checkout, revision: String(files.length) }, {},
        page.length === 100 ? page.at(-1)! : null);
    });
    const lots = async () => new Map((await read.readMap(root, signal())).entries.map(e => [e.path, place(e)]));
    const before = await lots();
    files.push('aaa/early.ts', 'a.ts', ...Array.from({ length: 110 }, (_, i) => 'src/' + i + '.ts'));
    const grown = await lots();
    for (const [name, parcel] of before) expect(grown.get(name), name).toBe(parcel);
    expect(new Set(grown.values()).size).toBe(grown.size);
    checkout = 'unrelated';
    const other = await lots();
    const fresh = await work().readMap(root, signal());
    expect(other).toEqual(new Map(fresh.entries.map(e => [e.path, place(e)])));
    expect(other).not.toEqual(grown);
    expect(fetch).toHaveBeenCalledTimes(7);
  });

  it('locates the actual page of a nested file in the order its doors stand', async () => {
    const files = Array.from({ length: surveySize * 3 }, (_, i) => 'src/file-' + String(i).padStart(3, '0'));
    serve([...files, 'src/deeper/file', 'other/file'].reverse());
    const { readMap } = work();
    const survey = await readMap(root, signal());
    const path = files[surveySize * 2 + 1]!;
    const located = await locateStreet(path, survey, readMap, signal());
    expect(located?.query).toMatchObject({ directory: 'src', branches: false });
    const at = located!.page.entries.findIndex(entry => entry.path === path);
    expect(located!.page.entries[at]!.ordinal).toBe(located!.query.offset + at);
    expect(located?.page).toEqual(await readMap(located!.query, signal()));
    for (const locate of ['other/file', 'src/deeper', 'src/deeper/file', 'src/missing']) {
      await expect(readMap({ ...root, directory: 'src', locate }, signal())).rejects.toThrow('absent');
    }
  });

  it('rejects a new index generation or project during a file visit even at the same HEAD', async () => {
    serve();
    const { readMap } = work();
    const survey = await readMap(root, signal());
    const path = 'src/start.rs';
    const page = await readMap({ ...root, directory: 'src', locate: path }, signal());
    if (page.source !== 'indexed') throw new Error('Expected an indexed street');
    for (const changed of [{ generation: 'new-index' }, { projectId: 'other' }]) {
      expect(await locateStreet(path, survey, async () => ({ ...page, ...changed }), signal())).toBeUndefined();
    }
  });

  it('excludes unsafe paths and distinguishes empty, unsupported and conflicting files', async () => {
    serve(['../escape.ts', '/other.ts', 'a/.git/config', 'a\\wrong.ts', 'local/ok.ts']);
    const { readMap, readSource } = work();
    expect((await readMap(root, signal())).entries.map(entry => entry.path)).toEqual(['local']);
    serve([]);
    expect(await readMap(root, signal())).toMatchObject({ entries: [], count: 0, total: 0, partial: true });
    const fetch = serve([], () => directory([], { files: [{
      path: 'photo.png', disposition: 'binary', file_occurrence_id: null, content_digest: null,
    }] }));
    const survey = await readMap(root, signal());
    expect(survey.entries[0]?.path).toBe('photo.png');
    await expect(readSource({ ...survey, path: 'photo.png' }, signal())).rejects.toThrow('binary');
    expect(fetch).toHaveBeenCalledTimes(1);
    serve(['a', 'a/b']);
    await expect(readMap(root, signal())).rejects.toThrow('conflicting');
  });

  it('reports omitted sources without inventing a street or exposing withheld paths', async () => {
    serve(paths, url => {
      const prefix = url.searchParams.get('directory')!;
      return directory(paths.filter(path => !prefix || path.startsWith(prefix + '/')), { omitted_sources: 1, directory: prefix });
    });
    const { readMap } = work();
    const page = await readMap(root, signal());
    expect(page).toMatchObject({ partial: true, omitted: 1, count: paths.length });
    expect(JSON.stringify(page)).not.toContain('withheld');
    await expect(readMap({ ...root, directory: 'withheld' }, signal())).rejects.toThrow('absent');
  });

  it.each([
    ['wrong project', directory(paths, {}, { scope: { project_id: 'wrong', storage_mode: 'local', store_root: '/store/a' } })],
    ['denied response', directory(paths, {}, { authorization: { outcome: 'denied' } })],
    ['stale reading', directory(paths, {}, { freshness: { state: 'stale', observed_at_micros: observed, watermark: null } })],
    ['unavailable reading', directory(paths, {}, { domain_state: 'unknown' })],
    ['different generation', directory(paths, { graph_generation: 'later' })],
    ['incomplete coverage', directory(paths, {}, { domain_state: 'partial' })],
    ['missing worktree', directory(paths, { worktree_id: '' })],
    ['missing revision', directory(paths, { revision: '' })],
    ['different directory', directory(paths, { directory: 'other' })],
    ['gateway refusal', new Response(null, { status: 404 })],
  ])('withdraws the earlier graph after %s', async (_name, response) => {
    const { readMap, readGraph } = work();
    serve();
    const initial = await readMap(root, signal());
    serve([], () => response);
    await expect(readMap(root, signal())).rejects.toThrow();
    await expect(readGraph({ ...initial, paths: ['src'] }, signal())).rejects.toThrow('does not match');
  });

  it.each([
    directory(paths.slice(1), { omitted_sources: 1 }),
    directory(paths.slice(1), { worktree_id: 'other' }),
    directory(paths.slice(1), { revision: 'other' }),
    directory(paths.slice(1), { graph_generation: 'other' }, { version: { entity_version: null, graph_version: 'other' } }),
    directory(paths.slice(1), {}, { scope: { project_id: scope.projectId, storage_mode: 'local', store_root: '/other' } }),
    directory(paths),
  ])('rejects a mismatched or replayed continuation %#', async continuation => {
    serve([], url => url.searchParams.has('after') ? continuation : directory(['build.rs'], {}, {}, 'build.rs'));
    await expect(work().readMap(root, signal())).rejects.toThrow();
  });

  it('draws only a verified directed call and requests source bytes for explicit inspection only', async () => {
    const fetch = serve(paths, url => url.searchParams.get('path') === 'build.rs'
      ? file('build.rs', url.searchParams.get('include_source') === 'true', {
          calls: [call, { ...call, authority: 'heuristic_candidate' }, { ...call, target_path: null },
            { ...call, target_path: 'src/nested/other.rs' }, { ...call, kind: 'uses' }],
          unresolved_calls: [{ from_occurrence_id: call.from_occurrence_id, evidence_span: span }],
        }) : undefined);
    const { readMap, readGraph, readSource } = work();
    const survey = await readMap(root, signal());
    const graph = await readGraph({ ...survey, paths: ['src', 'build.rs'] }, signal());
    expect(graph.edges).toEqual([expect.objectContaining({
      source: 'build.rs#1', target: 'src/start.rs#1', kind: 'calls', authority: 'name_resolved',
    })]);
    expect(graph.coverage.unresolved).toBe(1);
    expect(graph.coverage.limitations.join()).toContain('omitted');
    expect(worldMap(survey.entries, survey, graph).routes).toMatchObject([{ from: 'build.rs', to: 'src' }]);
    expect(fetch.mock.calls.every(([url]) => !url.includes('include_source=true'))).toBe(true);
    const source = await readSource({ ...survey, path: 'src/start.rs' }, signal());
    expect(source).toMatchObject({
      digest: row('src/start.rs').content_digest, source: '// src/start.rs\nfn run() {\n}\n',
      symbols: [{ id: 'stable-src/start.rs', occurrence: 'src/start.rs#1', name: 'src/start.rs::run', line: 2, endLine: 3 }],
    });
    expect(fetch.mock.lastCall?.[0]).toContain('path=src%2Fstart.rs&include_source=true');
  });

  it('keeps non-text source out of the viewer without withdrawing other files', async () => {
    const source = '\0\ufffd\0\x01';
    const binary = row('opaque.rs', source);
    serve([], url => url.pathname.endsWith('/verified-directory')
      ? directory([], { files: [row('build.rs'), binary] })
      : url.searchParams.get('path') === binary.path
        ? file(binary.path, true, { content_digest: binary.content_digest, source, symbols: [] })
        : undefined);
    const { readMap, readSource } = work();
    const page = await readMap(root, signal());
    expect(page.entries.map(entry => entry.path)).toContain(binary.path);
    await expect(readSource({ ...page, path: binary.path }, signal())).rejects.toThrow('NUL');
    await expect(readSource({ ...page, path: 'build.rs' }, signal())).resolves.toMatchObject({ source: text('build.rs') });
  });

  it('identifies unverified call targets without inventing a destination', async () => {
    serve(paths, url => url.pathname.endsWith('/verified-file')
      ? file('build.rs', true, { calls: [{ ...call, target_path: null }] }) : undefined);
    const { readMap, readSource } = work();
    const page = await readMap(root, signal());
    const source = await readSource({ ...page, path: 'build.rs' }, signal());
    expect(source.limitations.join()).toContain('no verified location');
  });

  it('maps row zero of a verified declaration to the first line of the source', async () => {
    const sourceText = 'fn run() {}\r\n// café\r\n';
    const entry = row('build.rs', sourceText);
    serve([], url => url.pathname.endsWith('/verified-file') ? file('build.rs', true, {
      content_digest: entry.content_digest, source: sourceText,
      symbols: [{
        identity: 'run', occurrence_id: 'build.rs#1', kind: 'function',
        qualified_name: 'run', source_span: { start_byte: 0, end_byte: 11 }, start_line: 0, line_span: 1,
      }],
    }) : directory([], { files: [entry] }));
    const { readMap, readSource } = work();
    const page = await readMap(root, signal());
    const source = await readSource({ ...page, path: 'build.rs' }, signal());
    expect(source.symbols).toMatchObject([{ line: 1, endLine: 1 }]);
  });

  it.each([
    file('build.rs', true, { source: '// different bytes with unchanged metadata' }),
    file('build.rs', true, { content_digest: 'new-bytes' }),
    file('build.rs', true, { file_occurrence_id: 'other' }),
    file('build.rs', true, { path: 'other.rs' }),
    file('build.rs', true, { worktree_id: 'other' }),
    file('build.rs', true, { graph_generation: 'other' }, { version: { graph_version: 'other', entity_version: null } }),
    new Response(null, { status: 403 }),
  ])('revokes the catalog after a same-HEAD file mismatch or refusal %#', async stale => {
    const { readMap, readGraph, readSource } = work();
    serve();
    const survey = await readMap(root, signal());
    serve([], () => stale);
    await expect(readSource({ ...survey, path: 'build.rs' }, signal())).rejects.toBeInstanceOf(SourceVerificationError);
    await expect(readGraph({ ...survey, paths: ['src'] }, signal())).rejects.toThrow('does not match');
  });

  it('does not release an old graph or file after a replacement survey', async () => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    serve(paths, url => url.pathname.endsWith('/verified-file') ? pending : undefined);
    const { readMap, readGraph, readSource } = work();
    const survey = await readMap(root, signal());
    const graph = readGraph({ ...survey, paths: ['src', 'build.rs'] }, signal());
    const source = readSource({ ...survey, path: 'build.rs' }, signal());
    const replacement = await readMap(root, signal());
    release();
    await expect(graph).rejects.toThrow('Directory changed');
    await expect(source).rejects.toBeInstanceOf(SourceVerificationError);
    await expect(readSource({ ...replacement, path: 'build.rs' }, signal())).resolves.toMatchObject({ path: 'build.rs' });
  });

  it.each(['older', 'newer'])('answers two overlapping surveys of one index when the %s one arrives first', async first => {
    const releases: (() => void)[] = [];
    serve(paths, () => new Promise<void>(resolve => { releases.push(resolve); }));
    const { readMap } = work();
    const reads = [readMap(root, signal()), readMap({ ...root, directory: 'src' }, signal())];
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    const order = first === 'older' ? [0, 1] : [1, 0];
    for (const index of order) {
      releases[index]!();
      await reads[index];
    }
    const [survey, folder] = await Promise.all(reads);
    expect(survey!.count).toBe(5);
    expect(folder!.count).toBe(2);
  });

  it('discards a delayed survey of an older index after a newer one arrived', async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const fetch = serve(paths, () => held);
    const { readMap } = work();
    const older = readMap(root, signal());
    fetch.mockImplementationOnce(async () => Response.json(directory(paths, { revision: 'next' })));
    await expect(readMap(root, signal())).resolves.toMatchObject({ head: 'next' });
    release();
    await expect(older).rejects.toBeInstanceOf(SupersededReadError);
  });

  it('discards a delayed authorized survey after a newer request loses access', async () => {
    const { readMap, readGraph } = work();
    const fetch = serve();
    const first = await readMap(root, signal());
    let release!: (value: Response) => void;
    fetch.mockImplementationOnce(() => new Promise<Response>(resolve => { release = resolve; }));
    const pending = readMap(root, signal());
    serve([], () => directory([], {}, { authorization: { outcome: 'denied' } }));
    await expect(readMap(root, signal())).rejects.toThrow('no authority');
    release(Response.json(directory()));
    await expect(pending).rejects.toThrow('superseded');
    await expect(readGraph({ ...first, paths: ['src'] }, signal())).rejects.toThrow('does not match');
    serve();
    await expect(readMap(root, signal())).resolves.toEqual(first);
  });

  it('requires the exact generation and rejects another project even when file paths and HEAD agree', async () => {
    const { readMap, readGraph, readSource } = work();
    const fetch = serve();
    const original = await readMap(root, signal());
    const { checkoutId, head, generation } = original;
    await expect(readGraph({ checkoutId, head, paths: ['src'] }, signal())).rejects.toThrow('does not match');
    await expect(readGraph({ checkoutId, head, generation, paths: ['src'] }, signal())).rejects.toThrow('does not match');
    for (const wrong of [{ ...original, projectId: 'another' }, { ...original, generation: 'old' }]) {
      await expect(readGraph({ ...wrong, paths: ['src'] }, signal())).rejects.toThrow('does not match');
      await expect(readSource({ ...wrong, path: 'build.rs' }, signal())).rejects.toThrow('does not match');
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('preserves cancellation and skips unsupported branch reads', async () => {
    const fetch = serve();
    const controller = new AbortController();
    controller.abort();
    const { readMap } = work();
    await expect(readMap(root, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    await expect(readMap({ ...root, branches: true }, signal())).rejects.toThrow('Branch browsing is unavailable');
    expect(fetch).not.toHaveBeenCalled();
    const blocked = new AbortController();
    serve(paths, () => blocked.abort());
    await expect(readMap(root, blocked.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });
});

it('adds warnings to verified links only for the current checkout, generation and review', async () => {
  let generation = identity.graph_generation;
  const reviews = vi.fn(() => envelope({
    graph_generation: generation, limitations: ['Only declared roots were checked.'],
    candidates: [{ id: 'exact', name: 'render', path: 'src/start.rs', line: 19 }],
    unmounted: [{ path: 'src/nested/other.rs', manifest: 'Cargo.toml', package: 'app', ecosystem: 'cargo' }],
  }));
  serve(paths, url => url.pathname.endsWith('/reachability') ? reviews() : undefined);
  const { readMap, readGraph } = work();
  const survey = await readMap(root, signal());
  const query = { ...survey, paths: ['build.rs', 'src'] };
  const ordinary = await readGraph(query, signal());
  expect(ordinary.unused).toBeUndefined();
  expect(ordinary.edges).toHaveLength(1);
  const check = { ...query, reviewUnused: true };
  await expect(readGraph({ ...check, checkoutId: 'other' }, signal())).rejects.toThrow('does not match');
  expect(reviews).not.toHaveBeenCalled();
  const evidence = await readGraph(check, signal());
  expect(evidence.unused?.candidates[0]?.startLine).toBe(19);
  expect(evidence.unused?.unmounted?.[0]?.path).toBe('src/nested/other.rs');
  expect(evidence.coverage.limitations).toContain('Only declared roots were checked.');
  expect(evidence.edges).toEqual(ordinary.edges);
  await readGraph({ ...check, paths: ['src/start.rs'] }, signal());
  expect(reviews).toHaveBeenCalledTimes(1);
  await readGraph(query, signal());
  generation = 'other';
  await expect(readGraph(check, signal())).rejects.toThrow('index changed');
  expect(reviews).toHaveBeenCalledTimes(2);
});
