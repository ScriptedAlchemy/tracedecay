const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, fixture, padded, read } = require('../support.cjs');

test('test_bash_call_sites', async () => {
  const file = await fixture('sample.sh');
  const calls = file.calls();
  for (const name of ['echo', 'log', 'curl']) assert.ok(calls.includes(name), name);
  // The script leaves commands inside a function definition to the function.
  assert.equal(calls.filter(name => name === 'validate_config').length, 1);
  const script = file.node('sample', 'module');
  assert.ok(file.calls(script).includes('main'));
  const functions = file.edges.filter(edge => edge.kind === 'contains' && edge.source === script.id)
    .filter(edge => file.owner(edge.target).kind === 'function');
  assert.equal(functions.length, 5);
});

test('test_bash_script_scope_owns_only_its_own_calls', async () => {
  const file = await read('usage.sh', `kept() { echo kept; }
oldfn() { echo old; }
newfn() { echo new; }
kept
newfn
`);
  assert.deepEqual(file.names('function').sort(), ['kept', 'newfn', 'oldfn']);
  const [script] = file.all('module');
  const own = file.references.filter(row => row.source === script.id).map(row => row.name);
  assert.ok(own.includes('kept'));
  assert.ok(own.includes('newfn'));
  assert.ok(!own.includes('oldfn'));
});

test('test_fixture_bash', async () => {
  const file = await fixture('sample.sh');
  assert.deepEqual(file.names('file'), ['sample.sh']);
  assert.deepEqual(file.names('function'), ['log', 'validate_config', 'connect', 'disconnect', 'main']);
  // Only a readonly variable is a constant.
  assert.deepEqual(file.names('const'), ['MAX_RETRIES', 'DEFAULT_PORT']);
  assert.deepEqual(file.names('use'), ['./utils.sh']);
  assert.deepEqual(file.calls(), [
    'source', 'echo', 'date', 'log', 'return', 'log', 'return', 'return', 'log', 'seq', 'curl', 'log', 'return', 'log', 'sleep',
    'return', 'log', 'validate_config', 'connect', 'log', 'exit', 'disconnect', 'main',
  ]);
  assert.deepEqual(file.pairs('contains').filter(([owner]) => owner === 'sample').map(([, child]) => child), [
    'MAX_RETRIES', 'DEFAULT_PORT', './utils.sh', 'log', 'validate_config', 'connect', 'disconnect', 'main',
  ]);
});

test('bash_script_walk_borrows_source_and_binds_top_level_calls', async () => {
  const { source, lines } = padded(' ', 'kept() { echo kept; }\nkept\ntiny() { echo tiny; }\n');
  const file = await extract('region.sh', source);
  const script = { parent: 'region.sh::region' };
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'region.sh', 'region.sh', 'public', `0:0-${lines + 2}:0`, null],
      // The script starts at its first command.
      ['module', 'region.sh::region', 'region', 'public', `${lines}:0-${lines + 3}:0`, null, { parent: 'region.sh' }],
      ['function', 'region.sh::kept', 'kept', 'public', `${lines}:0-${lines}:21`, 'kept() { echo kept; }', script],
      ['function', 'region.sh::tiny', 'tiny', 'public', `${lines + 2}:0-${lines + 2}:21`, 'tiny() { echo tiny; }', script],
    ],
    edges: [
      ['contains', 'region.sh', 'region.sh::region', 0],
      ['contains', 'region.sh::region', 'region.sh::kept', lines],
      ['contains', 'region.sh::region', 'region.sh::tiny', lines + 2],
    ],
    references: [
      ['calls', 'region.sh::kept', 'echo', `${lines}:9`],
      ['calls', 'region.sh::region', 'kept', `${lines + 1}:0`],
      ['calls', 'region.sh::tiny', 'echo', `${lines + 2}:9`],
    ],
  });
  file.assertBorrowed();
});

// Every row that small files have.
test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit/kit.sh', `#!/bin/bash
readonly LIMIT=3
declare -r OTHER=4
readonly LATER
. ./lib.sh
source "$HOME/more.sh"
source

grow() {
  echo "$(scale "$1")" | tee log
  . ./late.sh
  inner() { deep; }
}

if ready; then
  function shrink { grow 1; }
fi
grow() { again; }
grow "$LIMIT"
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit/kit.sh', 'kit/kit.sh', 'public', '0:0-18:0', null],
      // The script itself is a module that owns the commands outside its functions.
      ['module', 'kit/kit.sh::kit', 'kit', 'public', '0:0-19:0', null, { parent: 'kit/kit.sh' }],
      ['const', 'kit/kit.sh::LIMIT', 'LIMIT', 'public', '1:0-1:16', 'readonly LIMIT=3'],
      ['use', 'kit/kit.sh::./lib.sh', './lib.sh', 'public', '4:0-4:10', '. ./lib.sh'],
      // A sourced path keeps its quotes.
      ['use', 'kit/kit.sh::"$HOME/more.sh"', '"$HOME/more.sh"', 'public', '5:0-5:22', 'source "$HOME/more.sh"'],
      // A function in a function or in a condition has no node, and its commands have no rows.
      ['function', 'kit/kit.sh::grow', 'grow', 'public', '8:0-12:1', 'grow() {', { parent: 'kit/kit.sh::kit' }],
      ['function', 'kit/kit.sh::grow', 'grow', 'public', '17:0-17:17', 'grow() { again; }', { parent: 'kit/kit.sh::kit' }],
    ],
    edges: [
      ['contains', 'kit/kit.sh', 'kit/kit.sh::kit', 0],
      ['contains', 'kit/kit.sh::kit', 'kit/kit.sh::LIMIT', 1],
      ['contains', 'kit/kit.sh::kit', 'kit/kit.sh::./lib.sh', 4],
      ['contains', 'kit/kit.sh::kit', 'kit/kit.sh::"$HOME/more.sh"', 5],
      ['contains', 'kit/kit.sh::kit', 'kit/kit.sh::grow@8:0', 8],
      ['contains', 'kit/kit.sh::kit', 'kit/kit.sh::grow@17:0', 17],
    ],
    references: [
      ['calls', 'kit/kit.sh::kit', '.', '4:0'],
      ['calls', 'kit/kit.sh::kit', 'source', '5:0'],
      ['calls', 'kit/kit.sh::kit', 'source', '6:0'],
      ['calls', 'kit/kit.sh::grow@8:0', 'echo', '9:2'],
      ['calls', 'kit/kit.sh::grow@8:0', 'scale', '9:10'],
      ['calls', 'kit/kit.sh::grow@8:0', 'tee', '9:25'],
      ['calls', 'kit/kit.sh::grow@8:0', '.', '10:2'],
      ['calls', 'kit/kit.sh::kit', 'ready', '14:3'],
      ['calls', 'kit/kit.sh::grow@17:0', 'again', '17:9'],
      ['calls', 'kit/kit.sh::kit', 'grow', '18:0'],
    ],
  });
});
