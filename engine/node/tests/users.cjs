// The search for the files that can use a declaration, answered like a host
// that reads a checkout. The models of the engine cover the ways to import one.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { files, open } = require('./support/graph.cjs');

const holds = (text, word) => word === 'export *' ? text.includes(word) : !/[^\w$]/.test(word) && text.split(/[^\w$]+/).includes(word);

/** Repeats a search with everything it asked for, and records what that was. */
async function settle(engine, search, checkout, facts, name) {
  const rounds = [];
  for (;;) {
    const { asked, ...found } = await search(facts);
    if (!asked) return { found, rounds };
    rounds.push(asked);
    assert.ok(rounds.length < 20 && asked.paths.length + asked.words.length + asked.files.length > 0, 'each round asks for something new');
    for (const path of asked.paths) facts.push(path in checkout ? ['path', path, 'listed'] : ['path', path]);
    for (const word of asked.words) facts.push(['word', word, ...Object.keys(checkout).filter(path => holds(checkout[path], word))]);
    const leads = await engine.leads(asked.files.map(path => [path, checkout[path] ?? '']), name);
    asked.files.forEach((path, i) => facts.push(['leads', path, leads[i]]));
  }
}

const checkout = {
  'package.json': '{\n  "name": "shop"\n}\n',
  'src/defs.ts': 'export function greet() { return 1; }\n',
  'src/index.ts': "export {\n  // The short one.\n  greet as hello,\n} from './defs';\n",
  'src/use.ts': "import { hello } from /* why */ '.';\nhello();\n",
  'src/other.ts': 'function hello() {}\nhello();\n',
  'src/lazy.ts': "const all = await import('./defs');\n",
  'README.md': 'greet\n',
};

test('a search for users says what it has to know until it knows enough', async t => {
  const engine = open(t);
  const facts = [['wanted', 'src/defs.ts', 'greet', 'function', 'public', 'src/defs.ts::greet']];
  const { found, rounds } = await settle(engine, rows => engine.users(rows), checkout, facts);
  assert.deepEqual(found, { files: ['src/use.ts'], direct: ['src/index.ts', 'src/use.ts'], support: ['src/index.ts'] });
  assert.deepEqual(Object.keys(rounds[0]), ['paths', 'words', 'ahead', 'files']);
  assert.deepEqual(rounds[0].paths, ['src/package.json', 'package.json']);
  // A host with a slow search looks these up together.
  const first = rounds.find(asked => asked.words.length);
  assert.deepEqual([first.words, first.ahead], [['export *', 'greet'], ['defs', 'whole module defs', 'package/shop', 'whole module shop']]);
  const asked = rounds.flatMap(row => ['paths', 'words', 'files'].flatMap(kind => row[kind].map(text => kind + ' ' + text)));
  assert.equal(new Set(asked).size, asked.length, 'nothing is asked for twice');
  // What the host already knows can come with the first call.
  assert.deepEqual(await engine.users(facts), found);
});

test('reverse discovery gets the package name from the root of the manifest', async t => {
  const engine = open(t);
  const files = ['{"name":"kit","private":true}', '{\n  "owner": {\n    "name": "other"\n  },\n  "name": "kit"\n}',
    '{"owner":{"name":"other"}}', '{"name":"broken"'];
  assert.deepEqual(await engine.leads(files.map(text => ['pkg/package.json', text])),
    ['package\n\nkit\n\n', 'package\n\nkit\n\n', '', '']);
});

test('a file that loads a whole module and never names a declaration is told apart from one that does', async t => {
  const engine = open(t);
  const row = [['wanted', 'src/defs.ts', 'greet', '', '', '']];
  const more = { ...checkout, 'src/named.ts': "import * as all from './defs';\nall.greet();\n", 'page.html': "<script type=\"module\">import * as all from './src/defs.js'</script>\n" };
  const { found } = await settle(engine, rows => engine.loaders(rows, false), more, [...row], 'greet');
  assert.deepEqual(found.files, ['src/lazy.ts', 'page.html']);
  // A host that only knows which files can hold a word has the text decide.
  const { found: searched } = await settle(engine, rows => engine.loaders(rows, true), more, [...row], 'greet');
  assert.deepEqual(searched.files, ['src/lazy.ts', 'page.html']);
  await assert.rejects(engine.loaders([], false), { message: 'loaders belong to one declaration' });
});

test('marks at a declaration come from the source that the engine holds', async t => {
  const engine = open(t);
  await engine.index(files({ 'app.py': '@app.route(\n    "/",\n)\n@cached\ndef index():\n    pass\n\ndef plain():\n    pass\n' }));
  assert.deepEqual(await engine.marks('app.py', 'index', 5), ['@cached', '@app.route']);
  assert.deepEqual(await engine.marks('app.py', 'plain', 8), []);
  assert.deepEqual(await engine.marks('none.py', 'plain', 8), []);
  assert.throws(() => engine.marks('../app.py', 'index', 5));
});

test('facts that say nothing are ignored, and a list has to be a list', async t => {
  const engine = open(t);
  assert.deepEqual(await engine.users([]), { asked: { paths: [], words: ['export *'], ahead: [], files: [] } });
  assert.deepEqual(await engine.users([['word', 'export *'], ['odd'], [], ['wanted', 'a.ts']]), { files: [], direct: [], support: [] });
  assert.throws(() => engine.users([1]), { message: 'Failed to get Array length' });
  assert.throws(() => engine.users([['wanted', 7]]), { code: 'StringExpected' });
  await assert.rejects(engine.leads([['a.ts']]), { message: 'a source has a path and a text' });
  assert.deepEqual(await engine.leads([]), []);
});

test('a cancelled search settles before the engine takes the next question', async t => {
  const engine = open(t);
  const sources = Array.from({ length: 400 }, (_, i) => [`src/${i}.ts`, "export { a } from './b';\n".repeat(4000)]);
  const stopped = assert.rejects(engine.leads(sources), { message: 'code engine job was cancelled' });
  assert.throws(() => engine.users([]), { message: 'code engine already has an in-flight job' });
  assert.equal(engine.cancel(), true);
  await stopped;
  assert.equal((await engine.leads(sources.slice(0, 1))).length, 1);
});

test('import discovery uses listed paths, compiler aliases and unambiguous workspace exports', async t => {
  const engine = open(t);
  const paths = ['pkg/src/run.ts', 'web/src/barrel.ts', 'web/src/view.tsx', 'web/src/start.ts'];
  const config = ['web/tsconfig.json', '{"compilerOptions":{"paths":{"~/*":["./src/*"]}}}'];
  const manifest = ['pkg/package.json', '{"name":"@acme/lib","exports":{"./run-now":"./src/run.ts"}}'];
  const view = ['web/src/view.tsx', "import { run } from '@acme/lib/run-now'; import '~/barrel'; import 'elsewhere';"];
  const barrel = ['web/src/barrel.ts', "import './view'; export * from './start.js';", 'exports'];
  assert.deepEqual(await engine.importTargets([paths, config, manifest, view]), paths.slice(0, 2));
  assert.deepEqual(await engine.importTargets([paths, config, manifest, barrel]), ['web/src/start.ts']);
  assert.deepEqual(await engine.importTargets([paths, config, manifest, ['other/package.json', manifest[1]], view]), ['web/src/barrel.ts']);
  await assert.rejects(engine.importTargets([paths, []]), /expected a path and source/);
});
