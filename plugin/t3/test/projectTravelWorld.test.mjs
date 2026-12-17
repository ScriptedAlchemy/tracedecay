import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createReader } from '../engine.mjs';
import { nativeAddon } from './engineResources.mjs';
import { builtInTour, hasSource, placeProgram, plant, sha256 } from './projectTravelWorld.mjs';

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
  const git = (cwd, args, input) => execFileSync('git', args, { cwd, input, encoding: 'utf8',
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim();
  git(root, ['init', '-q', '-b', 'main', '--template=']);
  plant(git, root, project);
  git(root, ['checkout-index', '-a', '-q']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', project.id]);
  reader = createReader({ projectId: project.id, workspaceRoot: root }, nativeAddon);
  await reader.ready;
  const survey = directory => reader.query(null, { survey: { environmentId, directory, offset: 0, branches: false } });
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
  return { root, head, graph, program };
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
