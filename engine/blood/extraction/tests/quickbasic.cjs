const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, fixture, padded } = require('../support.cjs');

test('test_quickbasic_file_node', async () => {
  const file = await fixture('sample.bi');
  assert.deepEqual(file.names('file'), ['sample.bi']);
  // The grammar has no DECLARE without parameters between its parentheses.
  assert.equal(file.lost, 'retained parse incomplete: [SyntaxErrors]; first Missing { token: "identifier" } at 6:25');
});

test('test_quickbasic_sub_functions', async () => {
  const file = await fixture('sample.bi');
  assert.deepEqual(file.names('function'), ['InitSystem', 'Shutdown', 'GetStatus', 'LogInit']);
});

test('test_quickbasic_type_as_struct', async () => {
  const file = await fixture('sample.bi');
  assert.deepEqual(file.names('struct'), ['Config']);
});

test('test_quickbasic_type_fields', async () => {
  const file = await fixture('sample.bi');
  assert.deepEqual(file.pairs('contains').filter(([owner]) => owner === 'Config').map(([, field]) => field),
    ['name', 'value', 'active']);
});

test('test_quickbasic_const_nodes', async () => {
  const file = await fixture('sample.bi');
  assert.deepEqual(file.names('const'), ['VERSION', 'MAX_ITEMS']);
});

test('test_quickbasic_call_sites', async () => {
  const file = await fixture('sample.bi');
  assert.deepEqual(file.callsByOwner().map(([, name, , calls]) => [name, calls]), [['InitSystem', ['LogInit']]]);
});

test('test_quickbasic_contains_edges', async () => {
  const file = await fixture('sample.bi');
  assert.deepEqual(file.pairs('contains'), [
    ['sample.bi', 'VERSION'], ['sample.bi', 'MAX_ITEMS'], ['sample.bi', 'Config'],
    ['Config', 'name'], ['Config', 'value'], ['Config', 'active'],
    ['sample.bi', 'appConfig'], ['sample.bi', 'InitSystem'], ['sample.bi', 'Shutdown'], ['sample.bi', 'GetStatus'],
    ['sample.bi', 'LogInit'],
  ]);
});

test('test_quickbasic_parses_redim_and_sleep', async () => {
  const file = await extract('test.bi', `
SUB Test
    REDIM arr(1 TO 10) AS INTEGER
    SLEEP 1
    ERASE arr
END SUB
`);
  assert.deepEqual(file.names('function'), ['Test']);
});

/** The rows of a constant after `lines` lines of padding. */
const region = (path, lines) => ({
  nodes: [
    ['file', path, path, 'public', `0:0-${lines}:0`, null],
    ['const', `${path}::TINY`, 'TINY', 'public', `${lines}:0-${lines + 1}:0`, 'CONST TINY = 1'],
  ],
  edges: [['contains', path, `${path}::TINY`, lines]],
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', async () => {
  const { source, lines } = padded(' ', 'CONST TINY = 1\n');
  const file = await extract('region.qb', source);
  assert.deepEqual(file.everything(), region('region.qb', lines));
  file.assertBorrowed();
});

test('QuickBASIC files have the rows of QBasic', async () => {
  const { source, lines } = padded(' ', 'CONST TINY = 1\n');
  for (const path of ['region.bi', 'region.bm']) {
    const file = await extract(path, source);
    assert.equal(file.language, 'QuickBASIC');
    assert.deepEqual(file.everything(), region(path, lines));
    file.assertBorrowed();
  }
});

test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit.bi', `CONST SIDE = 8
DIM SHARED opened AS INTEGER
DIM plain AS INTEGER
TYPE Box
    wide AS INTEGER
END TYPE

CALL Grow(1)

SUB Grow (by AS INTEGER)
    CALL Shrink
END SUB

FUNCTION Area% (w AS INTEGER)
    SLEEP 1
    CALL Grow(w)
END FUNCTION
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit.bi', 'kit.bi', 'public', '0:0-16:0', null],
      ['const', 'kit.bi::SIDE', 'SIDE', 'public', '0:0-1:0', 'CONST SIDE = 8'],
      ['field', 'kit.bi::opened', 'opened', 'public', '1:0-2:0', 'DIM SHARED opened AS INTEGER'],
      ['struct', 'kit.bi::Box', 'Box', 'public', '3:0-6:0', 'TYPE Box'],
      ['field', 'kit.bi::Box::wide', 'wide', 'public', '4:4-5:0', 'wide AS INTEGER'],
      ['function', 'kit.bi::Grow', 'Grow', 'public', '9:0-12:0', 'SUB Grow (by AS INTEGER)'],
      ['function', 'kit.bi::Area', 'Area', 'public', '13:0-17:0', 'FUNCTION Area% (w AS INTEGER)'],
    ],
    edges: [
      ['contains', 'kit.bi', 'kit.bi::SIDE', 0],
      ['contains', 'kit.bi', 'kit.bi::opened', 1],
      ['contains', 'kit.bi', 'kit.bi::Box', 3],
      ['contains', 'kit.bi::Box', 'kit.bi::Box::wide', 4],
      ['contains', 'kit.bi', 'kit.bi::Grow', 9],
      ['contains', 'kit.bi', 'kit.bi::Area', 13],
    ],
    references: [
      ['calls', 'kit.bi', 'Grow', '7:0'],
      ['calls', 'kit.bi::Grow', 'Shrink', '10:4'],
      ['calls', 'kit.bi::Area', 'Grow', '15:4'],
    ],
  });
});
