const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, fixture, readsInPlace } = require('../support.cjs');

test('test_powershell_call_sites', async () => {
  const file = await fixture('sample.ps1');
  assert.deepEqual(file.calls(), [
    'Write-Host', 'Get-Date', 'Write-Log', 'Write-Log', 'Write-Log', 'Test-Connection', 'Write-Log', 'Write-Log', 'Start-Sleep',
    'Write-Log', 'Test-Config', 'Connect-Server', 'Disconnect-Server',
  ]);
});

test('test_fixture_powershell', async () => {
  const file = await fixture('sample.ps1');
  const functions = ['Write-Log', 'Test-Config', 'Connect-Server', 'Disconnect-Server', 'Main'];
  assert.deepEqual(file.names('file'), ['sample.ps1']);
  assert.deepEqual(file.names('function'), functions);
  // Only an assignment with a type is a constant.
  assert.deepEqual(file.names('const'), ['MaxRetries', 'DefaultPort']);
  assert.deepEqual(file.names('use'), ['ActiveDirectory', String.raw`.\Utils.ps1`]);
  assert.deepEqual(file.pairs('contains'), [
    'ActiveDirectory', String.raw`.\Utils.ps1`, 'MaxRetries', 'DefaultPort', ...functions,
  ].map(name => ['sample.ps1', name]));
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', () =>
  readsInPlace('region.ps1', 'function tiny { return 1 }\n', line =>
    ['function', 'region.ps1::tiny', 'tiny', 'public', `${line}:0-${line}:26`, 'function tiny { return 1 }']));

test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit/kit.ps1', String.raw`Import-Module ActiveDirectory
Import-Module -Name Pester
. .\Utils.ps1
& .\Run.ps1
[int]$Limit = 3
$plain = 4
Write-Host "plain"

function Grow-Box {
    param([int]$By)
    Scale-Box $By | Out-Null
    [int]$Inner = 1
    function Inner { Deep-Call }
    if ($By) { Shrink-Box }
}

filter Pass { $_ }
if ($Limit) { function Late { } }
function Grow-Box { }
Grow-Box 2
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit/kit.ps1', 'kit/kit.ps1', 'public', '0:0-19:0', null],
      ['use', 'kit/kit.ps1::ActiveDirectory', 'ActiveDirectory', 'public', '0:0-0:29', 'Import-Module ActiveDirectory'],
      ['use', 'kit/kit.ps1::Pester', 'Pester', 'public', '1:0-1:26', 'Import-Module -Name Pester'],
      ['use', String.raw`kit/kit.ps1::.\Utils.ps1`, String.raw`.\Utils.ps1`, 'public', '2:0-2:13', String.raw`. .\Utils.ps1`],
      ['use', String.raw`kit/kit.ps1::.\Run.ps1`, String.raw`.\Run.ps1`, 'public', '3:0-3:11', String.raw`& .\Run.ps1`],
      // Only a typed variable of the script is a constant.
      ['const', 'kit/kit.ps1::Limit', 'Limit', 'public', '4:0-4:15', '[int]$Limit = 3'],
      // Functions in functions and in conditions have no nodes.
      ['function', 'kit/kit.ps1::Grow-Box', 'Grow-Box', 'public', '8:0-14:1', 'function Grow-Box {'],
      ['function', 'kit/kit.ps1::Pass', 'Pass', 'public', '16:0-16:18', 'filter Pass { $_ }'],
      ['function', 'kit/kit.ps1::Grow-Box', 'Grow-Box', 'public', '18:0-18:21', 'function Grow-Box { }'],
    ],
    edges: [
      ['contains', 'kit/kit.ps1', 'kit/kit.ps1::ActiveDirectory', 0],
      ['contains', 'kit/kit.ps1', 'kit/kit.ps1::Pester', 1],
      ['contains', 'kit/kit.ps1', String.raw`kit/kit.ps1::.\Utils.ps1`, 2],
      ['contains', 'kit/kit.ps1', String.raw`kit/kit.ps1::.\Run.ps1`, 3],
      ['contains', 'kit/kit.ps1', 'kit/kit.ps1::Limit', 4],
      ['contains', 'kit/kit.ps1', 'kit/kit.ps1::Grow-Box@8:0', 8],
      ['contains', 'kit/kit.ps1', 'kit/kit.ps1::Pass', 16],
      ['contains', 'kit/kit.ps1', 'kit/kit.ps1::Grow-Box@18:0', 18],
    ],
    references: [
      // The calls of `Inner` and of the script have no rows.
      ['calls', 'kit/kit.ps1::Grow-Box@8:0', 'Scale-Box', '10:4'],
      ['calls', 'kit/kit.ps1::Grow-Box@8:0', 'Out-Null', '10:20'],
      ['calls', 'kit/kit.ps1::Grow-Box@8:0', 'Shrink-Box', '13:15'],
    ],
  });
});

test('PowerShell reads case-insensitive module commands and literal module names', async () => {
  const source = [
    'import-module Lower',
    'IMPORT-MODULE Upper',
    "Import-Module 'Single'",
    'Import-Module -Name "Double Name"',
    "Import-Module 'Don''t'",
    'Import-Module "Dynamic$module"',
    '',
  ].join('\n');
  const file = await extract('modules.ps1', source);
  assert.deepEqual(file.names('use'), ['Lower', 'Upper', 'Single', 'Double Name', "Don't"]);
});

test('typed PowerShell assignments accept braced variables and reject splats', async () => {
  const file = await extract('variables.ps1', '[int]@invalid = 1\n[int]${name} = 2\n[int]$plain = 3\n');
  assert.deepEqual(file.names('const'), ['name', 'plain']);
});
