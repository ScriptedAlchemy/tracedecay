const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, fixture, padded } = require('../support.cjs');

const ROUTINES = ['LogMessage', 'ValidateConfig', 'ConnectServer', 'DisconnectServer', 'IsConnected'];

test('test_fixture_qbasic', async () => {
  const file = await fixture('sample.qb');
  assert.deepEqual(file.names('file'), ['sample.qb']);
  assert.deepEqual(file.names('struct'), ['Endpoint']);
  const fields = ['host', 'port', 'connected'];
  assert.deepEqual(file.pairs('contains').filter(([owner]) => owner === 'Endpoint').map(([, field]) => field), fields);
  assert.deepEqual(file.all('field').filter(node => node.qualifiedName.includes('Endpoint')).map(node => node.name), fields);
  assert.deepEqual(file.names('function'), ROUTINES);
  assert.deepEqual(file.names('const'), ['MAX_RETRIES', 'DEFAULT_PORT']);
  assert.deepEqual(file.calls(), ['ValidateConfig', 'ConnectServer', 'DisconnectServer', ...Array(7).fill('LogMessage')]);
});

test('test_qbasic_type_fields', async () => {
  const file = await fixture('sample.qb');
  assert.deepEqual(file.all('field').filter(node => node.qualifiedName.includes('Endpoint')).map(node => [node.name, node.qualifiedName]),
    ['host', 'port', 'connected'].map(name => [name, `sample.qb::Endpoint::${name}`]));
});

test('test_qbasic_call_sites', async () => {
  const file = await fixture('sample.qb');
  assert.deepEqual(file.callsByOwner().map(([, name, , calls]) => [name, calls]), [
    ['sample.qb', ['ValidateConfig', 'ConnectServer', 'DisconnectServer']],
    ['ValidateConfig', ['LogMessage', 'LogMessage', 'LogMessage']],
    ['ConnectServer', ['LogMessage', 'LogMessage', 'LogMessage']],
    ['DisconnectServer', ['LogMessage']],
  ]);
});

test('test_qbasic_signatures', async () => {
  const file = await fixture('sample.qb');
  assert.equal(file.node('LogMessage', 'function').signature, 'SUB LogMessage (level AS STRING, message AS STRING)');
  assert.equal(file.node('IsConnected', 'function').signature, 'FUNCTION IsConnected%');
});

test('test_qbasic_dim_shared_fields', async () => {
  const file = await fixture('sample.qb');
  assert.deepEqual(file.all('field').filter(node => !node.qualifiedName.includes('Endpoint')).map(node => node.name),
    ['conn', 'logLevel', 'logMsg']);
});

test('test_qbasic_names_keep_underscores', async () => {
  const file = await extract('names.qb', 'CONST MAX_RETRIES = 3\nCONST DEFAULT_PORT = 8080\n');
  assert.deepEqual(file.nodes.filter(node => node.kind !== 'file').map(node => [node.kind, node.name]),
    [['const', 'MAX_RETRIES'], ['const', 'DEFAULT_PORT']]);
});

test('calls_keep_their_enclosing_routine_and_coordinates', async () => {
  const file = await extract('app.qb', 'CALL Outer\nEND\nSUB Outer\n    CALL Inner\nEND SUB\n');
  assert.deepEqual(file.references.map(site => [file.owner(site.source).name, site.name, site.line, site.column]),
    [['app.qb', 'Outer', 0, 0], ['Outer', 'Inner', 3, 4]]);
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', async () => {
  const { source, lines } = padded(' ', 'CONST TINY = 1\n');
  const file = await extract('region.qb', source);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'region.qb', 'region.qb', 'public', `0:0-${lines}:0`, null],
      ['const', 'region.qb::TINY', 'TINY', 'public', `${lines}:0-${lines + 1}:0`, 'CONST TINY = 1'],
    ],
    edges: [['contains', 'region.qb', 'region.qb::TINY', lines]],
  });
  file.assertBorrowed();
});

test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit.qb', `' A kit.
DECLARE SUB Grow (by AS INTEGER)
CONST MAX_SIDE = 8
DIM SHARED sideCount AS INTEGER
DIM plain AS INTEGER
sideCount = 1

TYPE Box
    wide AS INTEGER
    label AS STRING * 8
END TYPE

CALL Grow(1)

SUB Grow (by AS INTEGER)
    CONST LOCAL = 1
    IF by > 1 THEN
        CALL Shrink
    END IF
END SUB

FUNCTION Area% (w AS INTEGER)
    CALL Grow(w)
    Area% = w
END FUNCTION
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      // A DECLARE, a plain DIM and an assignment have no rows, and neither has a constant inside a routine.
      ['file', 'kit.qb', 'kit.qb', 'public', '0:0-24:0', null],
      // Every row ends at the start of the line after it.
      ['const', 'kit.qb::MAX_SIDE', 'MAX_SIDE', 'public', '2:0-3:0', 'CONST MAX_SIDE = 8'],
      ['field', 'kit.qb::sideCount', 'sideCount', 'public', '3:0-4:0', 'DIM SHARED sideCount AS INTEGER'],
      ['struct', 'kit.qb::Box', 'Box', 'public', '7:0-11:0', 'TYPE Box'],
      ['field', 'kit.qb::Box::wide', 'wide', 'public', '8:4-9:0', 'wide AS INTEGER'],
      ['field', 'kit.qb::Box::label', 'label', 'public', '9:4-10:0', 'label AS STRING * 8'],
      ['function', 'kit.qb::Grow', 'Grow', 'public', '14:0-20:0', 'SUB Grow (by AS INTEGER)'],
      // The type mark is no part of the name.
      ['function', 'kit.qb::Area', 'Area', 'public', '21:0-25:0', 'FUNCTION Area% (w AS INTEGER)'],
    ],
    edges: [
      ['contains', 'kit.qb', 'kit.qb::MAX_SIDE', 2],
      ['contains', 'kit.qb', 'kit.qb::sideCount', 3],
      ['contains', 'kit.qb', 'kit.qb::Box', 7],
      ['contains', 'kit.qb::Box', 'kit.qb::Box::wide', 8],
      ['contains', 'kit.qb::Box', 'kit.qb::Box::label', 9],
      ['contains', 'kit.qb', 'kit.qb::Grow', 14],
      ['contains', 'kit.qb', 'kit.qb::Area', 21],
    ],
    references: [
      ['calls', 'kit.qb', 'Grow', '12:0'],
      ['calls', 'kit.qb::Grow', 'Shrink', '17:8'],
      ['calls', 'kit.qb::Area', 'Grow', '22:4'],
    ],
    // The grammar has no underscore in a name. The rows above take the whole word from the source.
    lost: ['retained parse incomplete: [SyntaxErrors]; first Error at 3:10'],
  });
});
