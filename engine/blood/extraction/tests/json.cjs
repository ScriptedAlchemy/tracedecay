const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { extract, read } = require('../support.cjs');

const monorepo = path =>
  readFileSync(join(__dirname, '../../../../tests/fixtures/typescript-monorepo', path), 'utf8');

// The TypeScript resolver reads `name`, `exports` and `compilerOptions` from
// these signatures, so each must be the whole pair with its comments.
test('manifest_pairs_are_const_symbols_with_whole_pair_signatures', async () => {
  const path = 'packages/shared/package.json';
  const file = await extract(path, monorepo(path));
  assert.deepEqual(file.names('const'), ['name', 'version', 'main', 'types', 'exports']);
  assert.equal(file.node('name', 'const').signature, '"name": "@fixture/shared"');
  const exported = file.node('exports', 'const');
  assert.ok(exported.signature.includes('"./math": "./dist/math.js"'), 'exports keeps its nested object');
  assert.equal(exported.qualifiedName, `${path}::exports`);
});

test('jsonc_comments_do_not_break_pair_extraction', async () => {
  const file = await read('apps/web/tsconfig.json', monorepo('apps/web/tsconfig.json'));
  assert.deepEqual(file.names('const'), ['extends', 'compilerOptions']);
});

test('array_documents_and_oversized_pairs_stay_bounded', async () => {
  const array = await read('data.json', '[1, 2, 3]\n');
  assert.deepEqual(array.nodes.map(node => node.kind), ['file']);

  const entries = Array.from({ length: 2_000 }, (_, i) => `    "node_modules/pkg-${i}": { "version": "1.0.0" }`);
  const lock = await read('package-lock.json', `{\n  "packages": {\n${entries.join(',\n')}\n  }\n}\n`);
  assert.equal(lock.node('packages', 'const').signature, '"packages": {');
});

test('package_exports_keep_multiline_signatures_up_to_the_larger_limit', async () => {
  for (const [path, bytes, complete] of [
    ['nested/package.json', 20_000, true],
    ['nested/data.json', 20_000, false],
    ['nested/package.json', 270_000, false],
  ]) {
    const pair = `"exports": {\r\n  ".": "${'a'.repeat(bytes)}"\r\n}`;
    const file = await extract(path, `{${pair}}`);
    assert.equal(file.node('exports').signature, complete ? pair : '"exports": {', `${path}, ${bytes} bytes`);
  }
});

test('a pair is written whole up to exactly its limit', async () => {
  const [pairLimit, exportsLimit] = [16 * 1024, 256 * 1024];
  for (const [path, name, limit] of [
    ['kit/data.json', 'exports', pairLimit],
    ['kit/package.json', 'files', pairLimit],
    ['kit/package.json', 'exports', exportsLimit],
  ]) {
    const start = `"${name}": [`;
    const pair = bytes => `${start}\n${' '.repeat(bytes - start.length - 2)}]`;
    const signature = async bytes => (await extract(path, `{ ${pair(bytes)} }\n`)).node(name).signature;
    assert.equal(await signature(limit), pair(limit), `${path} ${name}`);
    assert.equal(await signature(limit + 1), start, `${path} ${name}`);
  }
});

// Every row that a small file has.
test('a file of every pair has these rows and no others', async () => {
  const file = await extract('kit/package.json', `// The kit.
{
  "name": "@kit/box", "exports": "./box.js",
  "Größe": [1, { "deep": true }],
  "a\\"b": null,
  "": 1,
  "name": "again",
  "scripts": {
    "build": "make" // Not a pair of the document.
  }
}
{ "second": 2 }
`);
  const path = 'kit/package.json';
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', path, path, 'public', '0:0-11:0', null],
      ['const', `${path}::name`, 'name', 'public', '2:2-2:20', '"name": "@kit/box"'],
      ['const', `${path}::exports`, 'exports', 'public', '2:22-2:43', '"exports": "./box.js"'],
      // The pairs inside a value are part of its signature only. Columns count bytes.
      ['const', `${path}::Größe`, 'Größe', 'public', '3:2-3:34', '"Größe": [1, { "deep": true }]'],
      // A name is spelled as in the source.
      ['const', `${path}::a\\"b`, 'a\\"b', 'public', '4:2-4:14', '"a\\"b": null'],
      // The pair without a name is missing here. A repeated name is a second node.
      ['const', `${path}::name`, 'name', 'public', '6:2-6:17', '"name": "again"'],
      ['const', `${path}::scripts`, 'scripts', 'public', '7:2-9:3',
        '"scripts": {\n    "build": "make" // Not a pair of the document.\n  }'],
      // A file may hold several documents.
      ['const', `${path}::second`, 'second', 'public', '11:2-11:13', '"second": 2'],
    ],
    edges: [
      ['contains', path, `${path}::name@2:2`, 2],
      ['contains', path, `${path}::exports`, 2],
      ['contains', path, `${path}::Größe`, 3],
      ['contains', path, `${path}::a\\"b`, 4],
      ['contains', path, `${path}::name@6:2`, 6],
      ['contains', path, `${path}::scripts`, 7],
      ['contains', path, `${path}::second`, 11],
    ],
  });
});

test('a file with an error keeps the pairs before it', async () => {
  const file = await extract('kit.json', '{"box": 1, "lid" 2}\n');
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit.json', 'kit.json', 'public', '0:0-0:0', null],
      ['const', 'kit.json::box', 'box', 'public', '0:1-0:9', '"box": 1'],
    ],
    edges: [['contains', 'kit.json', 'kit.json::box', 0]],
    lost: ['retained parse incomplete: [SyntaxErrors]; first Error at 1:10'],
  });
});
