const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, fixture, padded } = require('../support.cjs');

const FUNCTIONS = ['FNLOG', 'VALIDATE_CONFIGURATION', 'CONNECT_TO_SERVER', 'DISCONNECT'];

test('test_fixture_gwbasic', async () => {
  const file = await fixture('sample.gw');
  assert.deepEqual(file.names('file'), ['sample.gw']);
  // The grammar has no DEFINT.
  assert.equal(file.lost, 'retained parse incomplete: [SyntaxErrors]; first Error at 3:4');
  // An assignment is a constant with and without LET.
  assert.deepEqual(file.names('const'), ['MR', 'DP']);
  assert.deepEqual(file.names('function'), FUNCTIONS);
  assert.deepEqual(file.calls(), ['1000', '2000', '3000']);
  assert.deepEqual(file.pairs('contains'), ['MR', 'DP', ...FUNCTIONS].map(name => ['sample.gw', name]));
});

test('test_gwbasic_gosub_calls', async () => {
  const file = await fixture('sample.gw');
  // The calls name line numbers and belong to the program.
  assert.deepEqual(file.callsByOwner(), [['file', 'sample.gw', 0, ['1000', '2000', '3000']]]);
});

test('test_gwbasic_subroutine_signatures', async () => {
  const file = await fixture('sample.gw');
  // The signature is the call that reaches the first line after the comment.
  assert.equal(file.node('VALIDATE_CONFIGURATION', 'function').signature, 'GOSUB 1010');
});

test('test_gwbasic_let_name_keeps_underscores', async () => {
  const file = await extract('names.gw', '10 LET MAX_RETRIES = 3\n20 LET MR = 1\n');
  assert.deepEqual(file.names('const'), ['MAX_RETRIES', 'MR']);
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', async () => {
  const { source, lines } = padded(' ', '10 DEF FNTINY(X)=X\n');
  const file = await extract('region.gw', source);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'region.gw', 'region.gw', 'public', `0:0-${lines}:0`, null],
      ['function', 'region.gw::FNTINY', 'FNTINY', 'public', `${lines}:0-${lines + 1}:0`, '10 DEF FNTINY(X)=X'],
    ],
    edges: [['contains', 'region.gw', 'region.gw::FNTINY', lines]],
  });
  file.assertBorrowed();
});

test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit.gw', `10 REM KIT
20 LET SIZE = 8
30 DEF FNAREA(W)=W*W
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
420 SIZE = 9
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit.gw', 'kit.gw', 'public', '0:0-18:0', null],
      // A row of a line reaches to the start of the next one.
      ['const', 'kit.gw::SIZE', 'SIZE', 'public', '1:0-2:0', '20 LET SIZE = 8'],
      ['function', 'kit.gw::FNAREA', 'FNAREA', 'public', '2:0-3:0', '30 DEF FNAREA(W)=W*W'],
      // The first comment names the subroutine, which starts there and ends with its RETURN. INNER is no constant.
      ['function', 'kit.gw::GROW_A_BOX', 'GROW_A_BOX', 'public', '6:0-11:0', 'GOSUB 120'],
      ['function', 'kit.gw::UNNAMED_SUB', 'UNNAMED_SUB', 'public', '11:0-14:0', 'GOSUB 210'],
      ['function', 'kit.gw::GROW_A_BOX', 'GROW_A_BOX', 'public', '14:0-16:0', 'GOSUB 310'],
      // Without a RETURN the last lines belong to the program.
      ['const', 'kit.gw::SIZE', 'SIZE', 'public', '18:0-19:0', '420 SIZE = 9'],
    ],
    edges: [
      ['contains', 'kit.gw', 'kit.gw::SIZE@1:0', 1],
      ['contains', 'kit.gw', 'kit.gw::FNAREA', 2],
      ['contains', 'kit.gw', 'kit.gw::GROW_A_BOX@6:0', 6],
      ['contains', 'kit.gw', 'kit.gw::UNNAMED_SUB', 11],
      ['contains', 'kit.gw', 'kit.gw::GROW_A_BOX@14:0', 14],
      ['contains', 'kit.gw', 'kit.gw::SIZE@18:0', 18],
    ],
    // GOTO counts as a call.
    references: [
      ['calls', 'kit.gw', '100', '3:3'],
      ['calls', 'kit.gw', '80', '4:3'],
      ['calls', 'kit.gw::GROW_A_BOX@6:0', '200', '9:22'],
      ['calls', 'kit.gw::UNNAMED_SUB', '100', '12:4'],
      ['calls', 'kit.gw', '200', '17:4'],
    ],
  });
});
