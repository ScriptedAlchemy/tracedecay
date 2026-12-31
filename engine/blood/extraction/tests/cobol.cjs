const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, fixture, padded } = require('../support.cjs');

// An item with a VALUE clause is a constant.
const CONSTANTS = ['WS-MAX-RETRIES', 'WS-DEFAULT-PORT', 'WS-CONNECTED', 'WS-RETRY-COUNT'];
const FIELDS = ['WS-HOST', 'WS-PORT', 'WS-LOG-LEVEL', 'WS-LOG-MESSAGE'];
const PARAGRAPHS = ['MAIN-PROGRAM', 'VALIDATE-CONFIG', 'LOG-MESSAGE', 'CONNECT-SERVER', 'DISCONNECT-SERVER'];

test('test_fixture_cobol', async () => {
  const file = await fixture('sample.cob');
  assert.deepEqual(file.names('file'), ['sample.cob']);
  assert.deepEqual(file.names('module'), ['NETWORKING']);
  assert.deepEqual(file.names('function'), PARAGRAPHS);
  assert.deepEqual(file.names('const'), CONSTANTS);
  assert.deepEqual(file.names('field'), FIELDS);
  assert.deepEqual(file.calls(), [
    'VALIDATE-CONFIG', 'CONNECT-SERVER', 'DISCONNECT-SERVER', 'LOG-MESSAGE', 'LOG-MESSAGE', 'LOG-MESSAGE', 'LOG-MESSAGE',
  ]);
  assert.deepEqual(file.members('NETWORKING'), [
    'WS-MAX-RETRIES', 'WS-DEFAULT-PORT', 'WS-HOST', 'WS-PORT', 'WS-CONNECTED', 'WS-LOG-LEVEL', 'WS-LOG-MESSAGE',
    'WS-RETRY-COUNT', ...PARAGRAPHS,
  ]);
});

test('test_cobol_data_items_as_fields_and_consts', async () => {
  const file = await fixture('sample.cob');
  assert.deepEqual(file.names('const'), CONSTANTS);
  assert.deepEqual(file.names('field'), FIELDS);
});

test('test_cobol_perform_calls', async () => {
  const file = await fixture('sample.cob');
  assert.deepEqual(file.callsByOwner().map(([, name, , calls]) => [name, calls]), [
    ['MAIN-PROGRAM', ['VALIDATE-CONFIG', 'CONNECT-SERVER', 'DISCONNECT-SERVER']],
    ['VALIDATE-CONFIG', ['LOG-MESSAGE']],
    ['CONNECT-SERVER', ['LOG-MESSAGE', 'LOG-MESSAGE']],
    ['DISCONNECT-SERVER', ['LOG-MESSAGE']],
  ]);
});

test('test_cobol_qualified_names', async () => {
  const file = await fixture('sample.cob');
  assert.equal(file.node('VALIDATE-CONFIG', 'function').qualifiedName, 'sample.cob::NETWORKING::VALIDATE-CONFIG');
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', async () => {
  const { source, lines } = padded(' ', 'IDENTIFICATION DIVISION. PROGRAM-ID. TINY.\n');
  const file = await extract('region.cob', source);
  // COBOL reads code from the eighth column on, so a program at the start of a line is an error.
  assert.deepEqual(file.everything(), {
    nodes: [['file', 'region.cob', 'region.cob', 'public', `0:0-${lines}:0`, null]],
    lost: [`retained parse incomplete: [SyntaxErrors]; first Error at ${lines + 1}:7`],
  });
  file.assertBorrowed();
});

test('a program after a long file is found without a copy of the file', async () => {
  const { source, lines } = padded(' ', '       IDENTIFICATION DIVISION.\n       PROGRAM-ID. TINY.\n');
  const file = await extract('region.cob', source);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'region.cob', 'region.cob', 'public', `0:0-${lines + 1}:0`, null],
      ['module', 'region.cob::TINY', 'TINY', 'public', `${lines}:7-${lines + 1}:24`, 'PROGRAM-ID. TINY.'],
    ],
    edges: [['contains', 'region.cob', 'region.cob::TINY', lines]],
  });
  file.assertBorrowed();
});

test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit.cob', `       IDENTIFICATION DIVISION.
       PROGRAM-ID. KIT.

       DATA DIVISION.
       WORKING-STORAGE SECTION.
       01 WS-LIMIT PIC 9 VALUE 8.
       01 WS-BOX.
          05 WS-SIZE PIC 9.
       77 WS-ALONE PIC 9.
       LINKAGE SECTION.
       01 LS-SIDE PIC 9.

       PROCEDURE DIVISION.
       GROW.
           PERFORM SCALE
           IF WS-SIZE = 1
               CALL "OPENBOX" USING WS-BOX
           END-IF.

      * Scales a box.
       SCALE.
           CALL 'CLOSEBOX'.
           PERFORM VARYING WS-SIZE FROM 1 BY 1 UNTIL WS-SIZE > 3
               PERFORM GROW
           END-PERFORM.
       END PROGRAM KIT.

       identification division.
       program-id. side.
       procedure division.
       close-up.
           call 'done'.
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit.cob', 'kit.cob', 'public', '0:0-31:0', null],
      // A program spans its first division and is shown by the line that names it.
      ['module', 'kit.cob::KIT', 'KIT', 'public', '0:7-1:23', 'PROGRAM-ID. KIT.'],
      // Only level 01 of working storage has rows. The linkage section has none.
      ['const', 'kit.cob::KIT::WS-LIMIT', 'WS-LIMIT', 'public', '5:7-5:32', '01 WS-LIMIT PIC 9 VALUE 8'],
      ['field', 'kit.cob::KIT::WS-BOX', 'WS-BOX', 'public', '6:7-6:16', '01 WS-BOX'],
      // A paragraph ends before the comment of the next one.
      ['function', 'kit.cob::KIT::GROW', 'GROW', 'public', '13:7-17:18', 'GROW.'],
      ['function', 'kit.cob::KIT::SCALE', 'SCALE', 'public', '20:7-24:23', 'SCALE.'],
      // A second program becomes a part of the first, although END PROGRAM comes before it.
      ['module', 'kit.cob::KIT::side', 'side', 'public', '27:7-28:24', 'program-id. side.'],
      ['function', 'kit.cob::KIT::side::close-up', 'close-up', 'public', '30:7-31:23', 'close-up.'],
    ],
    edges: [
      ['contains', 'kit.cob', 'kit.cob::KIT', 0],
      ['contains', 'kit.cob::KIT', 'kit.cob::KIT::WS-LIMIT', 5],
      ['contains', 'kit.cob::KIT', 'kit.cob::KIT::WS-BOX', 6],
      ['contains', 'kit.cob::KIT', 'kit.cob::KIT::GROW', 13],
      ['contains', 'kit.cob::KIT', 'kit.cob::KIT::SCALE', 20],
      ['contains', 'kit.cob::KIT', 'kit.cob::KIT::side', 27],
      ['contains', 'kit.cob::KIT::side', 'kit.cob::KIT::side::close-up', 30],
    ],
    references: [
      ['calls', 'kit.cob::KIT::GROW', 'SCALE', '14:11'],
      ['calls', 'kit.cob::KIT::GROW', 'OPENBOX', '16:15'],
      ['calls', 'kit.cob::KIT::SCALE', 'CLOSEBOX', '21:11'],
      ['calls', 'kit.cob::KIT::SCALE', 'GROW', '23:15'],
      ['calls', 'kit.cob::KIT::side::close-up', 'done', '31:11'],
    ],
  });
});

test('PERFORM targets numeric paragraph names', async () => {
  const file = await extract('x.cob', `       IDENTIFICATION DIVISION.
       PROGRAM-ID. X.
       PROCEDURE DIVISION.
       MAIN.
           PERFORM 123.
       123.
           STOP RUN.
`);
  assert.deepEqual(file.names('function'), ['MAIN', '123']);
  assert.deepEqual(file.everything().references, [['calls', 'x.cob::X::MAIN', '123', '4:11']]);
});
