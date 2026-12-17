import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import { gunzipSync } from 'node:zlib';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// The three small worlds of the installed project tour. Paths without source are planted empty.
// Each destination is a nonempty file with a known definition, and each graph entry names the
// state its street must show, so a tour proves the bytes it inspects and the roads it draws.
export const builtInTour = {
  projects: [
    { id: 'orchard', label: 'Orchard', resident: 'Gardener', paths: [
      'README.md', 'package.json', 'docs/guide.md', 'src/index.ts',
      'src/app/main.ts', 'src/app/routes.ts', 'src/lib/tree.ts',
    ], sources: {
      'src/app/main.ts': "import { route } from './routes';\n\nexport function plantRow(name: string) {\n  return route(name);\n}\n",
      'src/app/routes.ts': "export function route(name: string) {\n  return '/orchard/' + name;\n}\n",
    }, destination: { path: 'src/app/main.ts', definition: 'plantRow' },
    graphs: { 'src/app': 'partial' }, links: [['src/app/main.ts', 'src/app/routes.ts']] },
    // The first folder holds a folder of documents and a row of stylesheets: a street with no source.
    { id: 'harbor', label: 'Harbor', resident: 'Keeper', paths: [
      'Cargo.toml', 'charts/docs/guide.md', 'charts/quay.css', 'charts/tide.css',
      'crates/keel/src/lib.rs', 'crates/sail/Cargo.toml', 'crates/sail/src/lib.rs', 'xtask/main.rs',
    ], graphs: { '': 'partial', charts: 'unavailable' } },
    { id: 'quarry', label: 'Quarry', paths: [
      ...Array.from({ length: 13 }, (_, i) => 'src/app/file-' + i + '.ts'),
      'go.mod', 'src/app/main.ts', 'cmd/quarry/main.go', 'internal/stone/cut.go', 'internal/stone/cut_test.go',
    ], sources: {
      'src/app/main.ts': 'export function cutStone(depth: number) {\n  return depth * 2;\n}\n',
    }, destination: { path: 'src/app/main.ts', definition: 'cutStone' } },
  ],
  // Listed to the remote from an older snapshot. The host no longer has this project and refuses the visit.
  listedOnly: [{ id: 'harbor-retired', label: 'Harbor' }],
};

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
