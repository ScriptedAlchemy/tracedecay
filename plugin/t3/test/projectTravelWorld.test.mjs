import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createReader } from '../engine.mjs';
import { nativeAddon } from './engineResources.mjs';
import { builtInTour, hasSource, placeProgram, plant, sha256, streetLandings, workshopFolders } from './projectTravelWorld.mjs';

const environmentId = 'project-travel-world';

// Plants a world as the installed tour does and reads it through the engine and its native addon.
async function world(t, project) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'td-travel-world-')));
  const root = join(temp, project.id);
  let reader;
  t.after(async () => {
    reader?.close();
    await rm(temp, { recursive: true, force: true });
  });
  await mkdir(root);
  // Use the reader's Git for setup so its first launch happens before the timed checkout lookup.
  const git = (cwd, args, input) => execFileSync('git', args, { cwd, input, encoding: 'utf8',
    env: { ...(process.platform === 'win32' && { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }),
      GIT_NO_LAZY_FETCH: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' },
  }).trim();
  git(root, ['init', '-q', '-b', 'main', '--template=']);
  plant(git, root, project);
  git(root, ['checkout-index', '-a', '-q']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', project.id]);
  reader = createReader({ projectId: project.id, workspaceRoot: root }, nativeAddon);
  await reader.ready;
  const survey = (directory, offset = 0) => reader.query(null, { survey: { environmentId, directory, offset, branches: false } });
  const { checkoutId, head } = await survey('');
  assert.equal(head, git(root, ['rev-parse', 'HEAD']));
  const address = { environmentId, checkoutId, head };
  async function graph(directory) {
    const value = await survey(directory);
    const paths = value.entries.map(entry => entry.path);
    return { paths, graph: await reader.query(null, { worldGraph: { ...address, paths } }) };
  }
  async function program(path) {
    const pages = [];
    let generation, offset = 0;
    do {
      const page = await reader.query(null, { worldPlaces: { ...address, path, ...(generation && { generation, offset }) } });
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
  const seen = {};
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
  assert.deepEqual(seen, {
    '': [['docs', 'lib', 'styles', 'README.md'], 'partial'],
    docs: [['docs/guide.md'], 'unavailable'],
    lib: [['lib/notes', 'lib/tree.ts'], 'partial'],
    'lib/notes': [['lib/notes/todo.md'], 'unavailable'],
    styles: [['styles/park.css', 'styles/path.css'], 'unavailable'],
  });
});

test('the built-in tour plants destinations whose bytes, definitions and links the engine verifies', async t => {
  const [origin, , third] = builtInTour.projects;
  const routes = workshopFolders(builtInTour);
  assert.deepEqual(routes.get(origin), ['src', 'src/app']);
  assert.deepEqual(routes.get(third), ['src', 'src/app']);
  assert.deepEqual(streetLandings(origin.paths, origin.destination.path), []);
  assert.deepEqual(streetLandings(third.paths, third.destination.path).map(gate => gate.path), ['src/app/file-9.ts']);
  for (const project of builtInTour.projects) {
    const { root, head, graph, program } = await world(t, project);
    for (const [directory, state] of Object.entries(project.graphs ?? {})) {
      const { paths, graph: value } = await graph(directory);
      assert.equal(value.state, state, project.id + ' ' + (directory || 'root'));
      assert.equal(hasSource(project.paths, paths), state === 'partial');
      if (state === 'unavailable') assert.deepEqual([value.nodes, value.edges], [[], []]);
    }
    for (const [from, to] of project.links ?? []) {
      const { graph: value } = await graph(from.split('/').slice(0, -1).join('/'));
      const nodes = new Map(value.nodes.map(node => [node.id, node]));
      assert.ok(value.edges.some(edge => edge.kind === 'imports' && edge.authority === 'module_resolved' &&
        nodes.get(edge.source)?.path === from && nodes.get(edge.target)?.path === to), from + ' imports ' + to);
    }
    const { destination } = project;
    if (!destination) continue;
    const bytes = await readFile(join(root, destination.path));
    assert.ok(bytes.length > 0);
    assert.equal(bytes.toString('utf8'), project.sources[destination.path]);
    const read = await program(destination.path);
    assert.equal(read.revision, head);
    const file = read.files.find(row => row.path === destination.path);
    assert.equal(file?.digest, sha256(bytes));
    assert.ok(file.definitions.some(row => row.name === destination.definition), destination.definition);
  }
});

test('custom workshops follow each declared file through its own streets', async t => {
  const project = (id, path, definition, paths) => ({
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
    for (const path of [...routes.get(stop), stop.destination.path]) {
      const landings = streetLandings(stop.paths, path);
      for (const [i, gate] of landings.entries())
        assert.equal((await survey(directory, (i + 1) * 12)).entries[0].path, gate.path);
      const page = await survey(directory, landings.length * 12);
      assert.ok(page.entries.some(entry => entry.path === path), path);
      directory = path;
    }
    const { path, definition } = stop.destination;
    const file = (await program(path)).files.find(row => row.path === path);
    assert.equal(file.digest, sha256(stop.sources[path]));
    assert.ok(file.definitions.some(row => row.name === definition));
  }
  assert.deepEqual([...workshopFolders({ projects: [first, {}, {}] }).keys()], [first]);
  assert.deepEqual([...workshopFolders({ projects: [{}, {}, third] }).keys()], [third]);
  assert.equal(workshopFolders({ projects: [{}, {}, {}] }).size, 0);
});

test('a declared workshop requires a reachable, planted source and a named definition', () => {
  const [origin] = builtInTour.projects;
  const { path } = origin.destination;
  const route = destination => workshopFolders({ projects: [{ ...origin, destination }, {}, {}] });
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
