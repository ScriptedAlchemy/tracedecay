import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import * as Schema from 'effect/Schema';
import { createReader, createWorker } from '../../engine.ts';
import { nativeAddon } from '../engineResources.mjs';
import {
  builtInTour, checkGraphReads, hasSource, placeProgram, plant, sha256, street, streetLandings, streetSize, tourWorkshops, workshopFolders as readWorkshopFolders,
} from '../projectTravelWorld.mjs';

import type { Program } from '../../../../dashboard/src/workspaces/agents/squad/village/program.ts';
import { Places, RepositoryGraph, Survey } from '../../src/core/survey.ts';

type Project = {
  id: string; paths: string[]; sources?: Record<string, string>; destination?: { path: string; definition: string };
  graphs?: Record<string, string>; links?: string[][]; calls?: string[][];
};
type PlacePage = Extract<typeof Places.Type, { state: 'page' }>;
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type Edge = Mutable<typeof RepositoryGraph.Type.edges[number]>;
type Graph = typeof RepositoryGraph.Type;
type MutableGraph = Mutable<Omit<Graph, 'edges'>> & { edges: Edge[] };
const decodeSurvey = Schema.decodeUnknownSync(Survey);
const decodeGraph = Schema.decodeUnknownSync(RepositoryGraph);
const decodePlaces = Schema.decodeUnknownSync(Places);
type TravelTour = { projects: Project[] };
const plantedTour: TravelTour = builtInTour;
const workshopFolders = (tour: { projects: object[]; listedOnly?: object[] }) =>
  readWorkshopFolders({ ...tour, listedOnly: tour.listedOnly });
const environmentId = 'project-travel-world';

// Plants a world as the installed tour does and reads it through the engine and its native addon.
async function world(t: TestContext, project: Project) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'td-travel-world-')));
  const root = join(temp, project.id);
  let reader: ReturnType<typeof createReader> | undefined;
  t.onTestFinished(async () => {
    reader?.close();
    await rm(temp, { recursive: true, force: true });
  });
  await mkdir(root);
  // Use the reader's Git for setup so its first launch happens before the timed checkout lookup.
  const git = (cwd: string, args: string[], input?: string) => execFileSync('git', args, { cwd, ...(input !== undefined && { input }), encoding: 'utf8',
    env: { ...(process.platform === 'win32' && { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }),
      GIT_NO_LAZY_FETCH: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' },
  }).trim();
  git(root, ['init', '-q', '-b', 'main', '--template=']);
  plant(git, root, project);
  git(root, ['checkout-index', '-a', '-q']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', project.id]);
  const opened = reader = createReader({ projectId: project.id, workspaceRoot: root }, nativeAddon);
  await opened.ready;
  const survey = (directory: string, offset = 0) =>
    opened.query(null, { survey: { environmentId, directory, offset, branches: false } }).then(decodeSurvey);
  const { checkoutId, head } = await survey('');
  assert.equal(head, git(root, ['rev-parse', 'HEAD']));
  const address = { environmentId, checkoutId, head };
  async function graph(directory: string) {
    const value = await survey(directory);
    const paths = value.entries.map(entry => entry.path);
    const graph = decodeGraph(await opened.query(null, { worldGraph: { ...address, paths } }));
    return { paths, input: { ...address, paths }, graph };
  }
  async function program(path: string): Promise<Program> {
    const pages: PlacePage[] = [];
    let generation: string | undefined;
    let offset: number | null = 0;
    do {
      const page = decodePlaces(await opened.query(null, {
        worldPlaces: { ...address, path, ...(generation && { generation, offset }) },
      }));
      assert.equal(page.state, 'page');
      assert.ok(page.next === null || page.next > offset, 'each page advances the continuation');
      pages.push(page);
      generation = page.generation;
      offset = page.next;
    } while (offset !== null);
    return placeProgram(pages);
  }
  return { root, head, survey, graph, program };
}

test('streets without source have no graph, whatever their entries are named', async t => {
  const { graph } = await world(t, { id: 'atlas', paths: [
    'README.md', 'docs/guide.md', 'lib/notes/todo.md', 'lib/tree.ts', 'styles/park.css', 'styles/path.css',
  ], sources: { 'lib/tree.ts': 'export function tree() {\n  return 1;\n}\n' } });
  const seen: Record<string, [string[], Graph['state']]> = {};
  for (const directory of ['', 'docs', 'lib', 'lib/notes', 'styles']) {
    const { paths, graph: value } = await graph(directory);
    seen[directory] = [paths, value.state];
    assert.equal(value.state, hasSource(['lib/tree.ts'], paths) ? 'partial' : 'unavailable', directory);
    if (value.state === 'unavailable') {
      assert.equal(value.coverage.filesIndexed, 0);
      assert.deepEqual([value.nodes, value.edges], [[], []]);
    } else assert.ok(value.coverage.filesIndexed > 0);
  }
  // A folder holding only a document and a street of stylesheets, beside a street with source.
  // Every street lists its folder's own files before the folders that lead on from it.
  assert.deepEqual(seen, {
    '': [['README.md', 'docs', 'lib', 'styles'], 'partial'],
    docs: [['docs/guide.md'], 'unavailable'],
    lib: [['lib/tree.ts', 'lib/notes'], 'partial'],
    'lib/notes': [['lib/notes/todo.md'], 'unavailable'],
    styles: [['styles/park.css', 'styles/path.css'], 'unavailable'],
  });
});

test('the built-in tour plants destinations whose bytes, definitions and links the engine verifies', async t => {
  const [origin, , third] = plantedTour.projects;
  assert.ok(origin?.destination && third?.destination);
  const routes = workshopFolders(builtInTour);
  assert.deepEqual(routes.get(origin), ['src', 'src/app']);
  assert.deepEqual(routes.get(third), ['src', 'src/app']);
  assert.deepEqual(streetLandings(origin.paths, origin.destination.path), []);
  // The workshop stands at the thirteenth door, the first of a second page.
  const [landing, ...rest] = streetLandings(third.paths, third.destination.path);
  assert.deepEqual([landing?.path, rest], [third.destination.path, []]);
  for (const project of plantedTour.projects) {
    const { root, head, survey, graph, program } = await world(t, project);
    for (const [directory, state] of Object.entries(project.graphs ?? {})) {
      const { paths, graph: value } = await graph(directory);
      assert.equal(value.state, state, project.id + ' ' + (directory || 'root'));
      assert.equal(hasSource(project.paths, paths), state === 'partial');
      if (state === 'unavailable') assert.deepEqual([value.nodes, value.edges], [[], []]);
    }
    // Every street the tour can read here, judged as the installed tour judges the page's reads.
    const directories = new Set(['', ...Object.keys(project.graphs ?? {}), ...(routes.get(project) ?? []),
      ...[...(project.links ?? []), ...(project.calls ?? [])].flat().map(path => path.split('/').slice(0, -1).join('/'))]);
    const reads = [];
    for (const directory of directories) {
      const { input, graph: value } = await graph(directory);
      reads.push({ input, result: { ok: true, value } });
    }
    checkGraphReads({ id: project.id, paths: project.paths, head, links: project.links, calls: project.calls }, reads);
    const { destination } = project;
    if (!destination) continue;
    // The engine pages the workshop's street as the tour expects, each door once, and shows the workshop where the tour lands.
    const folder = destination.path.split('/').slice(0, -1).join('/');
    const expected = street(project.paths, folder).all.map((entry: { path: string }) => entry.path), doors: string[] = [];
    for (let offset = 0; offset < expected.length; offset += streetSize) {
      const page = await survey(folder, offset);
      assert.equal(page.total, expected.length);
      doors.push(...page.entries.map(entry => entry.path));
    }
    assert.deepEqual(doors, expected);
    assert.equal(new Set(doors).size, doors.length);
    const bytes = await readFile(join(root, destination.path));
    assert.ok(bytes.length > 0);
    assert.equal(bytes.toString('utf8'), project.sources?.[destination.path]);
    const read = await program(destination.path);
    assert.equal(read.revision, head);
    const file = read.files.find(row => row.path === destination.path);
    assert.equal(file?.digest, sha256(bytes));
    assert.ok(file?.definitions.some(row => row.name === destination.definition), destination.definition);
  }
});

test('custom workshops follow each declared file through its own streets', async t => {
  const project = (id: string, path: string, definition: string, paths: string[]) => ({
    id, paths: [...paths, path], sources: { [path]: 'export function ' + definition + '() { return 1; }\n' },
    destination: { path, definition },
  });
  const first = project('grove', 'lib/trees/main.ts', 'grow', ['app/other/main.ts']);
  const third = project('mine', 'src/rock/deep/main.ts', 'cut', [
    ...Array.from({ length: 24 }, (_, i) => 'src/rock/deep/a' + i + '.ts'),
    ...Array.from({ length: 12 }, (_, i) => 'pkg' + i + '/main.ts'),
  ]);
  const projects = [first, {}, third];
  const routes = workshopFolders({ projects });
  assert.deepEqual(routes.get(first), ['lib', 'lib/trees']);
  assert.deepEqual(routes.get(third), ['src', 'src/rock', 'src/rock/deep']);
  for (const stop of [first, third]) {
    const { survey, program } = await world(t, stop);
    let directory = '';
    for (const path of [...routes.get(stop)!, stop.destination.path]) {
      const landings = streetLandings(stop.paths, path);
      for (const [i, gate] of landings.entries())
        assert.equal((await survey(directory, (i + 1) * 12)).entries[0]?.path, gate.path);
      const page = await survey(directory, landings.length * 12);
      assert.ok(page.entries.some(entry => entry.path === path), path);
      directory = path;
    }
    const { path, definition } = stop.destination;
    const file = (await program(path)).files.find(row => row.path === path);
    assert.equal(file?.digest, sha256(stop.sources[path]));
    assert.ok(file?.definitions.some(row => row.name === definition));
  }
  assert.deepEqual([...workshopFolders({ projects: [first, {}, {}] }).keys()], [first]);
  assert.deepEqual([...workshopFolders({ projects: [{}, {}, third] }).keys()], [third]);
  assert.equal(workshopFolders({ projects: [{}, {}, {}] }).size, 0);
});

test('tour checker: a declared workshop needs a reachable, planted source and a named definition', () => {
  const [origin] = plantedTour.projects;
  assert.ok(origin?.destination);
  const { path } = origin.destination;
  const route = (destination: unknown) => workshopFolders({ projects: [{ ...origin, destination }, {}, {}] });
  for (const invalid of [null, {}, { path, definition: ' ' }, { path: 7, definition: 'row' }])
    assert.throws(() => route(invalid), /destination/);
  assert.throws(() => route({ path: 'src/app/missing.ts', definition: 'row' }), /planted/);
  assert.throws(() => route({ path: 'src/lib/tree.ts', definition: 'row' }), /source/);
  assert.throws(() => route({ path: 'src/../main.ts', definition: 'row' }), /path/);
  const shallow = { ...origin, sources: { 'src/index.ts': 'export function row() {}' },
    destination: { path: 'src/index.ts', definition: 'row' } };
  assert.throws(() => workshopFolders({ projects: [shallow, {}, {}] }), /enclosing folders/);
  assert.throws(() => workshopFolders({ projects: [{}, origin, {}] }), /first and third/);
  assert.throws(() => workshopFolders({ projects: [{}, {}, {}, origin] }), /first and third/);
});

test('tour checker: a tour that skips either workshop is refused, so a custom world cannot drop a file-gate return', () => {
  const [origin, second, third] = plantedTour.projects;
  assert.ok(origin && second && third);
  assert.deepEqual([...tourWorkshops(builtInTour).keys()], [origin, third]);
  const bare = ({ destination, ...project }: Project) => project;
  assert.throws(() => tourWorkshops({ projects: [bare(origin), second, third] }), /orchard needs a destination.*first project/);
  assert.throws(() => tourWorkshops({ projects: [origin, second, bare(third)] }), /quarry needs a destination.*third project/);
  assert.throws(() => tourWorkshops({ projects: [origin, second] }), /third project needs a destination/);
});

test('graph reads keep each planted relation in its direction and refuse a reversed, missing or invented one', async t => {
  const [orchard] = plantedTour.projects;
  assert.ok(orchard);
  const { head, graph } = await world(t, orchard);
  const reads: { input: Awaited<ReturnType<typeof graph>>['input']; result: { ok: boolean; value: Graph } }[] = [];
  for (const directory of ['', 'src', 'src/app']) {
    const { input, graph: value } = await graph(directory);
    reads.push({ input, result: { ok: true, value } });
  }
  const checkout = { id: orchard.id, paths: orchard.paths, head, links: orchard.links, calls: orchard.calls };
  checkGraphReads(checkout, reads);
  // Both endpoints are in src/app. Files outside that request cannot truncate its graph.
  assert.deepEqual(reads[2]!.input.paths.slice().sort(), ['src/app/main.ts', 'src/app/routes.ts']);
  assert.deepEqual(reads.map(({ result: { value } }) => value.coverage.truncated), [false, false, false]);
  const pathOf = (value: Graph, id: string) => value.nodes.find(node => node.id === id)?.path;
  const changed = (change: (value: MutableGraph, index: number, input: Awaited<ReturnType<typeof graph>>['input']) => void) => reads.map((read, index) => {
    const value = read.result.value;
    const copy = { input: { ...read.input }, result: { ...read.result, value: { ...value, edges: value.edges.map(edge => ({ ...edge })) } } };
    change(copy.result.value, index, copy.input);
    return copy;
  });
  const isModule = (edge: Edge) => edge.kind === 'imports' && edge.authority === 'module_resolved';
  assert.throws(() => checkGraphReads(checkout, changed(value => {
    for (const edge of value.edges.filter(isModule)) [edge.source, edge.target] = [edge.target, edge.source];
  })), /src\/app\/routes\.ts imports src\/app\/main\.ts, which was not planted/);
  assert.throws(() => checkGraphReads(checkout, changed((value, index) => {
    if (index === 0) value.edges = value.edges.filter(edge => !isModule(edge));
  })), /is complete but omits src\/app\/main\.ts imports src\/app\/routes\.ts/);
  assert.throws(() => checkGraphReads(checkout, changed(value => {
    value.edges = value.edges.filter(edge => edge.kind !== 'calls');
  })), /orchard: src\/app\/main\.ts calls src\/app\/routes\.ts/);
  assert.throws(() => checkGraphReads({ ...checkout, calls: [] }, reads), /calls src\/app\/routes\.ts, which was not planted/);
  assert.throws(() => checkGraphReads(checkout, changed((value, index, input) => {
    if (index === 2) input.paths = ['src/app/main.ts'];
  })), /shows src\/app\/routes\.ts, which is not a planted file at its addresses/);
  assert.throws(() => checkGraphReads({ ...checkout, head: 'f'.repeat(40) }, reads), /asks for the planted commit/);
  assert.throws(() => checkGraphReads(checkout, changed(value => { value.state = 'unavailable'; })), /partial/);
  // A file that only imports itself is not a cross-file road.
  checkGraphReads(checkout, changed(value => {
    const node = value.nodes.find(node => node.path === 'src/app/main.ts');
    assert.ok(node);
    const own = node.id;
    value.edges.push({ id: 'self', source: own, target: own, kind: 'imports', authority: 'module_resolved' });
  }));
  assert.ok(reads.every(({ result: { value } }) => value.edges.every(edge =>
    pathOf(value, edge.source) === 'src/app/main.ts')), 'every road leaves main.ts');
});

test('a folder without Git keeps its tracked sibling repositories as separate checkouts with their own graphs', async t => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'td-travel-siblings-')));
  let worker: ReturnType<typeof createWorker> | undefined;
  t.onTestFinished(async () => {
    worker?.close();
    await rm(temp, { recursive: true, force: true });
  });
  const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd: string, args: string[], input?: string) => execFileSync('git', args, { cwd, ...(input !== undefined && { input }), encoding: 'utf8', env }).trim();
  // Two repositories inside the project folder and a third that T3 tracks beside it.
  const workspace = join(temp, 'workspace');
  const loose: Project = { id: 'workspace', paths: ['loose.ts', 'notes.md'], sources: { 'loose.ts': 'export const loose = 1;\n' } };
  const repositories: (Omit<Project, 'destination'> & { root: string; head?: string; destination?: string; definition?: string })[] = [
    { id: 'api', root: join(workspace, 'api'), paths: ['README.md', 'src/load.ts', 'src/parse.ts'], sources: {
      'src/load.ts': "import { parse } from './parse';\n\nexport function load(text: string) {\n  return parse(text);\n}\n",
      'src/parse.ts': 'export function parse(text: string) {\n  return text.length;\n}\n',
    }, links: [['src/load.ts', 'src/parse.ts']], calls: [['src/load.ts', 'src/parse.ts']], destination: 'src/load.ts', definition: 'load' },
    { id: 'web', root: join(workspace, 'web'), paths: ['src/load.ts', 'src/paint.ts'], sources: {
      'src/load.ts': 'export function load() {\n  return 0;\n}\n',
      'src/paint.ts': "import { load } from './load';\n\nexport function paint() {\n  return load();\n}\n",
    }, links: [['src/paint.ts', 'src/load.ts']], calls: [['src/paint.ts', 'src/load.ts']], destination: 'src/load.ts', definition: 'load' },
    { id: 'tools', root: join(temp, 'tools'), paths: ['bin/run.sh', 'docs/use.md'], links: [], calls: [] },
  ];
  await mkdir(workspace);
  for (const path of loose.paths) await writeFile(join(workspace, path), loose.sources?.[path] ?? '');
  for (const repository of repositories) {
    await mkdir(repository.root);
    git(repository.root, ['init', '-q', '-b', 'main', '--template=']);
    plant(git, repository.root, repository);
    git(repository.root, ['checkout-index', '-a', '-q']);
    git(repository.root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', repository.id]);
    repository.head = git(repository.root, ['rev-parse', 'HEAD']);
  }
  const api = createRequire(import.meta.url)(nativeAddon);
  const opened = worker = createWorker({ projectId: 'siblings', workspaceRoot: workspace }, api);
  const ask = (input: object, repositoryRoot?: string) => opened.query({ worktreePath: null, input, repositoryRoot });
  const survey = (input: object, repositoryRoot?: string) => ask({ survey: input }, repositoryRoot).then(decodeSurvey);
  const graph = (input: object, repositoryRoot?: string) => ask({ worldGraph: input }, repositoryRoot).then(decodeGraph);
  const places = (input: object, repositoryRoot?: string) => ask({ worldPlaces: input }, repositoryRoot).then(decodePlaces);
  const root = { environmentId, directory: '', offset: 0, branches: false };

  // The project folder is surveyed as a folder. It has no commit, so its source has no graph.
  const folder = await survey(root);
  assert.equal(folder.source, 'workspace');
  assert.equal(folder.head, null);
  // Each nested repository occupies one address alongside the loose files.
  const workspaceStreet = street([...loose.paths, 'api', 'web'], '');
  assert.deepEqual(folder.entries.map(entry => entry.path), workspaceStreet.first.map((entry: { path: string }) => entry.path));
  assert.deepEqual(folder.entries.filter(entry => entry.repository).map(entry => entry.path).sort(), ['api', 'web']);
  const folderInput = { checkoutId: folder.checkoutId, head: null, paths: folder.entries.map(entry => entry.path) };
  const folderGraph = await graph({ environmentId, ...folderInput });
  assert.ok(hasSource(loose.paths, folderInput.paths), 'loose.ts is source, but a folder without Git has no graph');
  checkGraphReads({ ...loose, head: null }, [{ input: folderInput, result: { ok: true, value: folderGraph } }]);

  const checkouts = new Set([folder.checkoutId]);
  for (const repository of repositories) {
    const map = await survey(root, repository.root);
    assert.equal(map.source, undefined, repository.id + ' is surveyed from Git');
    assert.equal(map.head, repository.head);
    assert.equal(map.branch, 'main');
    assert.deepEqual(map.entries.map(entry => entry.path), street(repository.paths, '').first.map((entry: { path: string }) => entry.path));
    checkouts.add(map.checkoutId);
    const reads = [];
    for (const directory of new Set(['', ...repository.paths.map(path => path.split('/').slice(0, -1).join('/'))])) {
      const census = directory ? await survey({ ...root, directory }, repository.root) : map;
      assert.equal(census.checkoutId, map.checkoutId);
      const input = { checkoutId: map.checkoutId, head: map.head, paths: census.entries.map(entry => entry.path) };
      reads.push({ input, result: { ok: true, value: await graph({ environmentId, ...input }, repository.root) } });
    }
    checkGraphReads({ ...repository }, reads);
    if (!repository.destination) continue;
    const pages: PlacePage[] = [];
    let generation: string | undefined;
    let offset: number | null = 0;
    do {
      const page: typeof Places.Type = await places({ environmentId, checkoutId: map.checkoutId, head: map.head,
        path: repository.destination, ...(generation && { generation, offset }) }, repository.root);
      assert.equal(page.state, 'page');
      pages.push(page);
      ({ generation, next: offset } = page);
    } while (offset !== null);
    const program: Program = placeProgram(pages);
    const file = program.files.find(row => row.path === repository.destination);
    assert.equal(program.revision, repository.head);
    assert.equal(file?.digest, sha256(repository.sources?.[repository.destination]), repository.id + ' reads its own bytes');
    assert.ok(file?.definitions.some(row => row.name === repository.definition));
  }
  assert.equal(checkouts.size, repositories.length + 1, 'every repository has its own address');

  // Same path, different repositories: an address from one never reads through another.
  const [apiRepository, webRepository] = repositories;
  assert.ok(apiRepository && webRepository);
  const apiMap = await survey(root, apiRepository.root);
  const crossed = await graph({ environmentId, checkoutId: apiMap.checkoutId, head: apiMap.head,
    paths: ['src'] }, webRepository.root);
  assert.deepEqual([crossed.state, crossed.nodes, crossed.edges], ['unavailable', [], []]);
  const crossedPlaces = await places({ environmentId, checkoutId: apiMap.checkoutId, head: apiMap.head,
    path: 'src/load.ts' }, webRepository.root);
  assert.equal(crossedPlaces.state, 'unavailable');
});
