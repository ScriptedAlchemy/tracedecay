const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, fixture, padded } = require('../support.cjs');

test('test_fixture_msbasic2', async () => {
  const file = await fixture('sample.bas');
  assert.deepEqual(file.names('file'), ['sample.bas']);
  // The grammar has no `PRINT "[" L$` without a separator.
  assert.equal(file.lost, 'retained parse incomplete: [SyntaxErrors]; first Error at 11:11');
  assert.deepEqual(file.names('const'), ['MR', 'DP']);
  // A comment, the lines below it and a RETURN make a subroutine.
  assert.deepEqual(file.names('function'), ['LOG_A_MESSAGE', 'CONNECT_TO_SERVER', 'DISCONNECT']);
  assert.deepEqual(file.calls(), ['200', '300', '400', '200', '200']);
  assert.deepEqual(file.pairs('contains'), ['MR', 'DP', 'LOG_A_MESSAGE', 'CONNECT_TO_SERVER', 'DISCONNECT']
    .map(name => ['sample.bas', name]));
});

test('test_msbasic2_gosub_calls', async () => {
  const file = await fixture('sample.bas');
  // The calls of the program itself name line numbers.
  assert.deepEqual(file.calls(file.node('sample.bas')), ['200', '300', '400']);
});

test('test_msbasic2_subroutine_signatures', async () => {
  const file = await fixture('sample.bas');
  // The signature is the call that reaches the first line after the comment.
  assert.deepEqual(file.all('function').map(node => [node.name, node.signature]),
    [['LOG_A_MESSAGE', 'GOSUB 200'], ['CONNECT_TO_SERVER', 'GOSUB 310'], ['DISCONNECT', 'GOSUB 410']]);
});

test('test_msbasic2_subroutine_internal_calls', async () => {
  const file = await fixture('sample.bas');
  assert.deepEqual(file.callsByOwner().map(([, name, , calls]) => [name, calls]), [
    ['sample.bas', ['200', '300', '400']], ['CONNECT_TO_SERVER', ['200']], ['DISCONNECT', ['200']],
  ]);
});

test('test_msbasic2_let_name_keeps_underscores', async () => {
  const file = await extract('names.bas', '10 LET MAX_RETRIES = 3\n20 LET MR = 1\n');
  assert.deepEqual(file.names('const'), ['MAX_RETRIES', 'MR']);
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', async () => {
  const { source, lines } = padded(' ', '10 LET TINY = 1\n');
  const file = await extract('region.bas', source);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'region.bas', 'region.bas', 'public', `0:0-${lines}:0`, null],
      ['const', 'region.bas::TINY', 'TINY', 'public', `${lines}:0-${lines + 1}:0`, '10 LET TINY = 1'],
    ],
    edges: [['contains', 'region.bas', 'region.bas::TINY', lines]],
  });
  file.assertBorrowed();
});

test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit.bas', `10 REM KIT
20 LET SIZE = 8
30 PRINT SIZE
40 GOSUB 100
50 GOTO 80
80 END
100 REM GROW, A BOX!
110 REM BY ONE
120 LET INNER = 1
130 IF INNER = 1 THEN GOSUB 200
140 RETURN
200 REM
210 GOTO 100
220 RETURN
300 REM (GROW, A BOX!)
310 RETURN
400 REM NOT CLOSED
410 GOSUB 200
420 LET SIZE = 9
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit.bas', 'kit.bas', 'public', '0:0-18:0', null],
      // A row of a line reaches to the start of the next one.
      ['const', 'kit.bas::SIZE', 'SIZE', 'public', '1:0-2:0', '20 LET SIZE = 8'],
      // The first comment names the subroutine, which starts there and ends with its RETURN. INNER is no constant.
      ['function', 'kit.bas::GROW_A_BOX', 'GROW_A_BOX', 'public', '6:0-11:0', 'GOSUB 120'],
      ['function', 'kit.bas::UNNAMED_SUB', 'UNNAMED_SUB', 'public', '11:0-14:0', 'GOSUB 210'],
      ['function', 'kit.bas::GROW_A_BOX', 'GROW_A_BOX', 'public', '14:0-16:0', 'GOSUB 310'],
      // Without a RETURN the last lines belong to the program.
      ['const', 'kit.bas::SIZE', 'SIZE', 'public', '18:0-19:0', '420 LET SIZE = 9'],
    ],
    edges: [
      ['contains', 'kit.bas', 'kit.bas::SIZE@1:0', 1],
      ['contains', 'kit.bas', 'kit.bas::GROW_A_BOX@6:0', 6],
      ['contains', 'kit.bas', 'kit.bas::UNNAMED_SUB', 11],
      ['contains', 'kit.bas', 'kit.bas::GROW_A_BOX@14:0', 14],
      ['contains', 'kit.bas', 'kit.bas::SIZE@18:0', 18],
    ],
    // GOTO counts as a call.
    references: [
      ['calls', 'kit.bas', '100', '3:3'],
      ['calls', 'kit.bas', '80', '4:3'],
      ['calls', 'kit.bas::GROW_A_BOX@6:0', '200', '9:22'],
      ['calls', 'kit.bas::UNNAMED_SUB', '100', '12:4'],
      ['calls', 'kit.bas', '200', '17:4'],
    ],
  });
});
