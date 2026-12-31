const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, fixture, readsInPlace } = require('../support.cjs');

test('test_batch_call_sites', async () => {
  const file = await fixture('sample.bat');
  assert.deepEqual(file.calls(), ['Log', 'Log', 'Log', 'Log', 'Log', 'Log', 'ValidateConfig', 'Connect', 'Disconnect']);
});

test('test_fixture_batch', async () => {
  const file = await fixture('sample.bat');
  // The grammar has no `%*`.
  assert.equal(file.lost, 'retained parse incomplete: [SyntaxErrors]; first Error at 9:12');
  assert.deepEqual(file.names('file'), ['sample.bat']);
  // Every label is a function, and every `set` a constant.
  assert.deepEqual(file.names('function'), ['Log', 'ValidateConfig', 'Connect', 'Disconnect', 'Main']);
  assert.deepEqual(file.names('const'), ['MAX_RETRIES', 'DEFAULT_PORT']);
  assert.deepEqual(file.pairs('contains'), [
    'MAX_RETRIES', 'DEFAULT_PORT', 'Log', 'ValidateConfig', 'Connect', 'Disconnect', 'Main',
  ].map(name => ['sample.bat', name]));
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', () =>
  readsInPlace('region.bat', ':tiny\n', line =>
    ['function', 'region.bat::tiny', 'tiny', 'public', `${line}:0-${line}:5`, ':tiny']));

test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit/kit.bat', `@echo off
set LIMIT=3
SET /a TOTAL=1+2
set /p NAME=Name?
Set MIXED=1
set /A UP=1
set /P ASK=Ask?
call :Grow 1

:Grow
set by=%1
call :Scale %by%
CALL :Upper
call other.bat
call :eof
goto :eof

:: A comment
:Scale
if "%1"=="1" (
  call :Late
)
for %%i in (1 2) do call :Each %%i
exit /b 0
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit/kit.bat', 'kit/kit.bat', 'public', '0:0-23:0', null],
      ['const', 'kit/kit.bat::LIMIT', 'LIMIT', 'public', '1:0-1:11', 'set LIMIT=3'],
      ['const', 'kit/kit.bat::TOTAL', 'TOTAL', 'public', '2:0-2:16', 'SET /a TOTAL=1+2'],
      ['const', 'kit/kit.bat::NAME', 'NAME', 'public', '3:0-3:17', 'set /p NAME=Name?'],
      ['const', 'kit/kit.bat::MIXED', 'MIXED', 'public', '4:0-4:11', 'Set MIXED=1'],
      ['const', 'kit/kit.bat::UP', 'UP', 'public', '5:0-5:11', 'set /A UP=1'],
      ['const', 'kit/kit.bat::ASK', 'ASK', 'public', '6:0-6:15', 'set /P ASK=Ask?'],
      // A label runs to the line before the next one, comments included.
      ['function', 'kit/kit.bat::Grow', 'Grow', 'public', '9:0-17:12', ':Grow'],
      // A variable below a label still belongs to the file.
      ['const', 'kit/kit.bat::by', 'by', 'public', '10:0-10:9', 'set by=%1'],
      ['function', 'kit/kit.bat::Scale', 'Scale', 'public', '18:0-23:9', ':Scale'],
    ],
    edges: [
      ['contains', 'kit/kit.bat', 'kit/kit.bat::LIMIT', 1],
      ['contains', 'kit/kit.bat', 'kit/kit.bat::TOTAL', 2],
      ['contains', 'kit/kit.bat', 'kit/kit.bat::NAME', 3],
      ['contains', 'kit/kit.bat', 'kit/kit.bat::MIXED', 4],
      ['contains', 'kit/kit.bat', 'kit/kit.bat::UP', 5],
      ['contains', 'kit/kit.bat', 'kit/kit.bat::ASK', 6],
      ['contains', 'kit/kit.bat', 'kit/kit.bat::Grow', 9],
      ['contains', 'kit/kit.bat', 'kit/kit.bat::by', 10],
      ['contains', 'kit/kit.bat', 'kit/kit.bat::Scale', 18],
    ],
    references: [
      // Calls before the first label and in a loop have no rows. `eof` is no label.
      ['calls', 'kit/kit.bat::Grow', 'Scale', '11:0'],
      ['calls', 'kit/kit.bat::Grow', 'Upper', '12:0'],
      ['calls', 'kit/kit.bat::Scale', 'Late', '20:2'],
    ],
  });
});

test('Batch commands accept mixed case, echo suppression, tabs and quoted assignments', async () => {
  const source = [
    '@set QUIET=1',
    'sEt MIXED=1',
    'set "QUOTED=1"',
    'set\tTAB=1',
    '@sEt\t/A\t"TOTAL=1+2"',
    ':Start',
    'Call :Work',
    '@cAlL\t:Work',
    'Call :EOF',
    ':Work',
    '',
  ].join('\n');
  const file = await extract('variants.bat', source);
  assert.deepEqual(file.names('const'), ['QUIET', 'MIXED', 'QUOTED', 'TAB', 'TOTAL']);
  assert.deepEqual(file.calls(file.node('Start', 'function')), ['Work', 'Work']);
});
