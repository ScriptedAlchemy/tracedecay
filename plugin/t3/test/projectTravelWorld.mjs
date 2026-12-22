import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import { gunzipSync } from 'node:zlib';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// The three small worlds of the installed project tour. Paths without source are planted empty.
// Each destination is a nonempty file with a known definition, and each graph entry names the
// state its street must show, so a tour proves the bytes it inspects and the roads it draws.
// `links` (module imports) and `calls` list every cross-file relation of that kind, each from
// its source file to its target file. A world that omits one leaves that kind unchecked.
export const builtInTour = {
  projects: [
    { id: 'orchard', label: 'Orchard', resident: 'Gardener', paths: [
      'README.md', 'package.json', 'docs/guide.md', 'src/index.ts',
      'src/app/main.ts', 'src/app/routes.ts', 'src/lib/tree.ts',
    ], sources: {
      'src/app/main.ts': "import { route } from './routes';\n\nexport function plantRow(name: string) {\n  return route(name);\n}\n",
      'src/app/routes.ts': "export function route(name: string) {\n  return '/orchard/' + name;\n}\n",
    }, destination: { path: 'src/app/main.ts', definition: 'plantRow' },
    graphs: { 'src/app': 'partial' },
    links: [['src/app/main.ts', 'src/app/routes.ts']], calls: [['src/app/main.ts', 'src/app/routes.ts']] },
    // The resident is at work on one of the files on its first street.
    // The first folder holds a folder of documents and a row of stylesheets: a street with no source.
    { id: 'harbor', label: 'Harbor', resident: 'Keeper', editing: 'Cargo.toml', paths: [
      'Cargo.toml', 'charts/docs/guide.md', 'charts/quay.css', 'charts/tide.css',
      'crates/keel/src/lib.rs', 'crates/sail/Cargo.toml', 'crates/sail/src/lib.rs', 'xtask/main.rs',
    ], graphs: { '': 'partial', charts: 'unavailable' }, links: [], calls: [] },
    { id: 'quarry', label: 'Quarry', paths: [
      ...Array.from({ length: 13 }, (_, i) => 'src/app/file-' + i + '.ts'),
      'go.mod', 'src/app/main.ts', 'cmd/quarry/main.go', 'internal/stone/cut.go', 'internal/stone/cut_test.go',
    ], sources: {
      'src/app/main.ts': 'export function cutStone(depth: number) {\n  return depth * 2;\n}\n',
    }, destination: { path: 'src/app/main.ts', definition: 'cutStone' }, links: [], calls: [] },
  ],
  // Listed to the remote from an older snapshot. The host no longer has this project and refuses the visit.
  listedOnly: [{ id: 'harbor-retired', label: 'Harbor' }],
};

export const streetSize = 12;
const dotted = path => path.split('/').at(-1).startsWith('.');

/** The folder whose gate opens on this one. A folder without files of its own shares the first gate inside it. */
export function gateOf(paths, folder) {
  for (;;) {
    const inside = paths.filter(path => path.startsWith(folder + '/')).map(path => path.slice(folder.length + 1));
    if (inside.some(path => !path.includes('/'))) return folder;
    folder += '/' + inside.map(path => path.split('/')[0]).sort()[0];
  }
}

/** The first street of a directory as the map orders it: files, then folders, hidden names last. */
export function street(paths, directory) {
  const prefix = directory ? directory + '/' : '';
  const children = new Map();
  for (const path of paths) {
    if (!path.startsWith(prefix)) continue;
    const key = prefix + path.slice(prefix.length).split('/', 1)[0];
    const child = children.get(key) ?? { path: key, folder: key !== path, files: 0 };
    child.files++;
    children.set(key, child);
  }
  const all = [...children.values()].sort((a, b) =>
    Number(a.folder) - Number(b.folder) || Number(dotted(a.path)) - Number(dotted(b.path)) || a.path.localeCompare(b.path));
  return { all, first: all.slice(0, streetSize) };
}

export function streetLandings(paths, path) {
  const directory = path.split('/').slice(0, -1).join('/');
  const { all } = street(paths, directory);
  const index = all.findIndex(entry => entry.path === path);
  assert.ok(index >= 0, path + ' has no street address');
  const landings = [];
  for (let offset = streetSize; offset <= index; offset += streetSize) landings.push(all[offset]);
  return landings;
}

export function workshopFolders({ projects, listedOnly }) {
  const routes = new Map();
  for (const project of [...projects, ...(listedOnly ?? [])]) {
    if (!Object.hasOwn(project, 'destination')) continue;
    assert.ok(project === projects[0] || project === projects[2],
      project.id + ' declares a destination, but only the first and third projects visit workshops');
    const { path, definition } = project.destination ?? {};
    assert.ok(typeof path === 'string' && typeof definition === 'string' && definition.trim(),
      project.id + ' needs a destination path and definition');
    const parts = path.split('/');
    assert.ok(Buffer.byteLength(path) <= 360 && !/[\\:\x00-\x1f\uFFFD]/.test(path) &&
      parts.every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git'),
      project.id + ' has an invalid destination path ' + path);
    assert.ok(Array.isArray(project.paths) && project.paths.includes(path), path + ' is not a planted destination');
    const source = project.sources?.[path];
    assert.ok(typeof source === 'string' && source.trim(), path + ' needs nonempty destination source');
    const depth = project === projects[0] ? 2 : 1;
    assert.ok(parts.length > depth, path + ' needs at least ' + depth + ' enclosing folders for this tour');
    routes.set(project, parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/')));
  }
  return routes;
}

/**
 * The workshops of an installed tour. The tour proves the file-gate return in the first and third
 * projects, so a world that leaves either without a destination fails instead of skipping that proof.
 */
export function tourWorkshops(world) {
  const routes = workshopFolders(world);
  const [origin, , third] = world.projects;
  for (const [project, place] of [[origin, 'first'], [third, 'third']])
    assert.ok(project && routes.has(project), (project?.id ?? 'The ' + place + ' project') +
      ' needs a destination: the tour returns to the ' + place + ' project’s file gate and checks its source');
  return routes;
}

/** Populates a new Git index with the supplied sources and empty files for the remaining paths. */
export function plant(git, root, project) {
  const sources = project.sources ?? {};
  for (const path of Object.keys(sources)) assert.ok(project.paths.includes(path), path + ' is not a planted path');
  const blobs = new Map();
  const blob = text => {
    if (!blobs.has(text)) blobs.set(text, git(root, ['hash-object', '-w', '--stdin'], text));
    return blobs.get(text);
  };
  git(root, ['update-index', '--add', '-z', '--index-info'],
    project.paths.map(path => `100644 ${blob(Object.hasOwn(sources, path) ? sources[path] : '')}\t${path}\0`).join(''));
}

// The suffixes plugin/t3/engine.mjs gives its native index. Only these make a graph.
const sourceSuffixes = new Set('rs ts tsx js jsx cjs mjs cts mts py go java kt c cc cpp cxx h hh hpp hxx rb cs swift scala php sh vue svelte'.split(' '));

/** Whether any planted file at or under a street's addresses is source. Names alone never decide. */
export function hasSource(paths, street) {
  return street.some(entry => paths.some(path => (path === entry || path.startsWith(entry + '/')) &&
    sourceSuffixes.has(extname(path).slice(1).toLowerCase())));
}

const within = (addresses, path) => addresses.some(address => path === address || path.startsWith(address + '/'));
const relations = [['links', 'imports', 'module_resolved'], ['calls', 'calls']];

/** A graph's relations of one kind between two different files, as [source path, target path]. */
function crossings(value, kind, authority) {
  const paths = new Map(value.nodes.map(node => [node.id, node.path]));
  return value.edges.filter(edge => edge.kind === kind && (!authority || edge.authority === authority))
    .map(edge => [paths.get(edge.source), paths.get(edge.target)]).filter(([from, to]) => from !== to);
}

/**
 * Checks every graph read of one checkout against what was planted there. `checkout` names its
 * planted `paths` and `head`, which is null for a folder without Git, and optionally the exact
 * cross-file `links` and `calls`. Each read is `{ input, result }` as the runtime answered it.
 *
 * A folder without Git has no graph. Elsewhere a street with source at or under its addresses has
 * indexed evidence and one without has none. Nodes stay on planted files at the requested addresses.
 * A declared relation appears from its source to its target in some read that covers both files and
 * in every complete one. No read shows an undeclared relation of a declared kind, including one reversed.
 */
export function checkGraphReads(checkout, reads) {
  const { id, paths, head } = checkout;
  assert.ok(reads.length, id + ' read no graph');
  for (const { input, result } of reads) {
    const where = id + ' ' + JSON.stringify(input.paths);
    assert.ok(result.ok, where + ' ' + result.code);
    const { value } = result;
    assert.equal(value.checkoutId, input.checkoutId, where);
    assert.equal(input.head, head, where + ' asks for the planted commit');
    assert.equal(value.head, head, where + ' names the planted commit');
    if (head !== null && hasSource(paths, input.paths)) {
      assert.equal(value.state, 'partial', where);
      assert.ok(value.coverage.filesIndexed > 0, where);
    } else {
      assert.equal(value.state, 'unavailable', where);
      assert.equal(value.generation, null, where);
      assert.equal(value.coverage.filesIndexed, 0, where);
      assert.deepEqual([value.nodes, value.edges], [[], []], where);
    }
    for (const node of value.nodes) assert.ok(paths.includes(node.path) && within(input.paths, node.path),
      where + ' shows ' + node.path + ', which is not a planted file at its addresses');
  }
  for (const [key, kind, authority] of relations) {
    if (!checkout[key]) continue;
    const declared = new Set(checkout[key].map(pair => JSON.stringify(pair)));
    for (const { input, result: { value } } of reads) {
      for (const pair of crossings(value, kind, authority)) assert.ok(declared.has(JSON.stringify(pair)),
        id + ' ' + JSON.stringify(input.paths) + ' shows ' + pair.join(' ' + kind + ' ') + ', which was not planted');
    }
    for (const [from, to] of checkout[key]) {
      const relation = from + ' ' + kind + ' ' + to;
      const shown = value => crossings(value, kind, authority).some(pair => pair[0] === from && pair[1] === to);
      const covering = reads.filter(({ input, result: { value } }) =>
        value.state === 'partial' && within(input.paths, from) && within(input.paths, to));
      assert.ok(covering.length, id + ' read no graph covering ' + relation);
      assert.ok(covering.some(({ result: { value } }) => shown(value)), id + ': ' + relation);
      for (const { input, result: { value } } of covering) {
        if (!value.coverage.truncated) assert.ok(shown(value), id + ' ' + JSON.stringify(input.paths) +
          ' is complete but omits ' + relation);
      }
    }
  }
}

/** Rebuilds a places program from its pages, checking order and digest as the walker does. */
export function placeProgram(pages) {
  assert.ok(pages.length > 0, 'no places page');
  const [{ checkoutId, head, generation, gzip }] = pages;
  let offset = 0;
  const parts = pages.map((page, index) => {
    assert.deepEqual([page.state, page.checkoutId, page.head, page.generation, page.gzip, page.offset],
      ['page', checkoutId, head, generation, gzip, offset]);
    const part = Buffer.from(page.data, 'base64');
    offset += part.length;
    assert.equal(page.next, index === pages.length - 1 ? null : offset);
    return part;
  });
  const payload = Buffer.concat(parts);
  const bytes = gzip ? gunzipSync(payload, { maxOutputLength: 8 * 1024 * 1024 }) : payload;
  assert.equal(sha256(bytes), generation, 'the program matches its generation');
  return JSON.parse(bytes.toString('utf8'));
}
