const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract } = require('../support.cjs');

test('catch and lexical loops preserve outer receiver evidence', async () => {
  const file = await extract('scopes.ts', `function stable(x: Box, xs: Iterable<Box>) {
  try {} catch (x) { x.go(); }
  for (const x of xs) { x.go(); }
  x.go();
}
function written(x: Box, xs: Iterable<Box>) {
  for (x of xs) {}
  x.go();
}
abstract class C {
  abstract placeholder(x: Ghost): void;
  run() { x.go(); }
}
`);
  assert.deepEqual(file.calls(file.node('stable')), ['x.go', 'x.go', 'x.go']);
  assert.deepEqual(file.calls(file.node('written')), ['x.go']);
  assert.deepEqual(file.calls(file.node('run')), ['x.go']);
  assert.deepEqual(file.types.filter(row => row.kind === 'receiver').map(row =>
    [file.owner(row.node).name, row.name]), [['stable', 'Box']]);
});

test('nested parameter defaults read names without binding them', async () => {
  const source = `function caller({ value: x = act, other = init() }, [y = act]) {
  x(); y(); other(); act();
}
`;
  for (const path of ['defaults.ts', 'defaults.js']) {
    const file = await extract(path, source);
    assert.deepEqual(file.calls(file.node('caller')), ['init', 'act']);
  }
});

test('a later sibling block shadows only its own references', async () => {
  const file = await extract('siblings.ts', `function run() {}
namespace M {
  { run(); send(run); }
  { const run = 0; run(); send(run); }
  { run(); send(run); }
}
`);
  const owner = file.node('M');
  assert.deepEqual(file.calls(owner), ['run', 'send', 'send', 'run', 'send']);
  assert.deepEqual(file.references.filter(row => row.source === owner.id && row.kind === 'uses')
    .map(row => [row.name, row.line]), [['run', 2], ['run', 4]]);
});

test('test callbacks separate shadowed imports from legitimate module references', async () => {
  const file = await extract('callback.test.ts', `import { act } from './actions';
it('parameter', (act) => { send(act); act(); local(); });
it('block', () => {
  send(act); act();
  { const act = 0; send(act); act(); }
  send(act); act();
});
`);
  assert.deepEqual(file.calls(file.node('parameter')), ['send', 'local']);
  assert.deepEqual(file.refs('uses', file.node('parameter')), []);
  assert.deepEqual(file.calls(file.node('block')), ['send', 'act', 'send', 'send', 'act']);
  assert.deepEqual(file.refs('uses', file.node('block')), ['act', 'act']);
});

test('quoted require keys retain their decoded module receiver', async () => {
  const source = String.raw`it('quoted', () => {
  const { 'r\u0075n': exec } = require('./steps');
  exec();
});`;
  const file = await extract('require.test.ts', source);
  assert.deepEqual(file.calls(file.node('quoted')), ['require', 'exec']);
  assert.deepEqual(file.imports.map(row => [row.space, row.module]), [['side_effect', './steps']]);
  assert.deepEqual(file.types.filter(row => row.kind === 'receiver').map(row =>
    [file.owner(row.node).name, row.by, row.name, row.imported]), [['quoted', 'module', './steps', 'run']]);
});

test('qualified primitive spellings retain their type references', async () => {
  const file = await extract('qualified.ts', `let text: N.string;
let integer: N.bigint;
let primitive: string;
let nativeInteger: bigint;
`);
  assert.deepEqual(['text', 'integer', 'primitive', 'nativeInteger'].map(name =>
    file.refs('type_of', file.node(name))), [['string'], ['bigint'], [], []]);
});

test('unresolved dynamic imports create no empty module owner', async () => {
  const source = `import(value);
import('./worker');
import(selectModule());
`;
  for (const declarations of [false, true]) {
    const file = await extract('dynamic.ts', source, { declarations });
    assert.deepEqual(file.all('init_block').map(node => node.startLine), [2]);
    assert.deepEqual(file.calls(), ['selectModule']);
    assert.deepEqual(file.imports.map(row => [row.module, row.space]), [['./worker', 'side_effect']]);
  }
});
