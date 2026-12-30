const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { extract, fixture, padded } = require('../support.cjs');

/** Names of the nodes that the node `name` directly contains, in order. */
const children = (file, name) => file.pairs('contains').filter(([owner]) => owner === name).map(([, child]) => child);

test('test_nix_nested_functions', async () => {
  const file = await fixture('sample.nix');
  assert.ok(file.node('mkPool', 'function').qualifiedName.includes('networking'));
  assert.ok(file.node('validateConfig', 'function'));
});

test('test_nix_call_sites', async () => {
  const file = await fixture('sample.nix');
  assert.ok(file.calls().includes('mkConnection'));
});

test('test_nix_inherit_use_nodes', async () => {
  // inherit networking; inherit (networking) mkPool validateConfig;
  const file = await fixture('sample.nix');
  for (const name of ['networking', 'mkPool', 'validateConfig']) assert.ok(file.names('use').includes(name), name);
});

test('test_nix_function_signature', async () => {
  const file = await fixture('sample.nix');
  assert.ok(file.node('mkConnection', 'function').signature.includes('mkConnection'));
});

test('test_nix_import_path_resolution', async () => {
  const file = await fixture('sample.nix');
  assert.deepEqual(file.nodes.filter(node => node.kind !== 'file' && node.name.endsWith('.nix'))
    .map(node => [node.kind, node.name]), [['use', './utils.nix']]);
  assert.deepEqual(file.references.filter(row => row.name.endsWith('.nix')).map(row => [row.kind, row.name]),
    [['uses', './utils.nix']]);
});

/** The sample flake under the name that makes it one. */
const flake = () =>
  extract('flake.nix', readFileSync(join(__dirname, '../../../../tests/fixtures/sample-flake.nix'), 'utf8'));

test('test_nix_derivation_fields', async () => {
  const file = await flake();
  for (const name of ['pname', 'version', 'src', 'buildInputs', 'nativeBuildInputs']) {
    assert.ok(file.names('field').includes(name), name);
  }
  // The first line of the binding.
  assert.ok(file.node('pname', 'field').signature.includes('pname'));
});

test('test_nix_flake_output_modules', async () => {
  const file = await flake();
  for (const name of ['packages', 'devShells', 'apps', 'checks']) assert.ok(file.names('module').includes(name), name);
  assert.ok(file.node('packages', 'module').qualifiedName.includes('outputs'));
});

test('test_nix_mkshell_fields', async () => {
  // An output is a module even if its value is a call. The set that the call takes has the fields.
  const file = await flake();
  const names = file.all('field').filter(node => node.qualifiedName.includes('devShells')).map(node => node.name);
  for (const name of ['buildInputs', 'shellHook']) assert.ok(names.includes(name), name);
});

test('test_fixture_nix', async () => {
  const file = await fixture('sample.nix');
  assert.ok(file.all('file').length > 0);
  for (const name of ['log', 'mkConnection', 'mkPool', 'validateConfig']) assert.ok(file.node(name, 'function'));
  for (const name of ['defaultPort', 'maxRetries']) assert.ok(file.node(name, 'const'));
  assert.ok(file.node('networking', 'module'));
  assert.ok(file.node('networking', 'use'));
  assert.deepEqual(file.calls(), [
    'builtins.trace', 'builtins.trace', 'toString', 'toString', 'builtins.genList', 'builtins.genList', 'mkConnection',
  ]);
  assert.deepEqual(children(file, 'networking'), ['mkPool', 'validateConfig', 'defaultConfig']);
  assert.deepEqual(children(file, 'defaultConfig'), ['host', 'port', 'tls']);
  assert.deepEqual(file.nodes.filter(node => node.visibility !== 'public'), []);
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', async () => {
  const { source, lines } = padded(' ', '{ tiny = x: x; }\n');
  const file = await extract('region.nix', source);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'region.nix', 'region.nix', 'public', `0:0-${lines}:0`, null],
      ['function', 'region.nix::tiny', 'tiny', 'public', `${lines}:2-${lines}:14`, 'tiny = x: x;'],
    ],
    edges: [['contains', 'region.nix', 'region.nix::tiny', lines]],
  });
  file.assertBorrowed();
});

// Every row that small files have.
test('a file of every binding has these rows and no others', async () => {
  const file = await extract('kit/box.nix', `# The kit.
{ pkgs, lib ? import ./lib.nix, ... }:
let
  size = lib.max 8 9;
  tools = import ./tools.nix { inherit pkgs; };
  other = import pkgs.path;
  pin = { };
  grow = by: scale by (by + size);
  nested = {
    deep.name = 1;
    lid = { open = x: turn x; };
    inherit (tools) hinge;
  };
in {
  inherit size;
  box = pkgs.stdenv.mkDerivation {
    pname = "box";
    src = ./.;
  };
  shell = pkgs.mkShell { inherit pin; };
  tray = pkgs.mkTray { wood = "oak"; };
  packages = 1;
  "quoted" = 1;
}
`);
  const path = 'kit/box.nix';
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', path, path, 'public', '0:0-23:0', null],
      ['const', `${path}::size`, 'size', 'public', '3:2-3:21', 'size = lib.max 8 9;'],
      ['const', `${path}::tools`, 'tools', 'public', '4:2-4:47', 'tools = import ./tools.nix { inherit pkgs; };'],
      // An import of a path is a node beside the binding. The one in the parameters is missing.
      ['use', `${path}::./tools.nix`, './tools.nix', 'public', '4:10-4:28', null],
      ['const', `${path}::other`, 'other', 'public', '5:2-5:27', 'other = import pkgs.path;'],
      // A set without bindings is a value.
      ['const', `${path}::pin`, 'pin', 'public', '6:2-6:12', 'pin = { };'],
      ['function', `${path}::grow`, 'grow', 'public', '7:2-7:34', 'grow = by: scale by (by + size);'],
      ['module', `${path}::nested`, 'nested', 'public', '8:2-12:4', 'nested = {'],
      // A path of attributes has the name of its first one.
      ['const', `${path}::nested::deep`, 'deep', 'public', '9:4-9:18', 'deep.name = 1;'],
      ['module', `${path}::nested::lid`, 'lid', 'public', '10:4-10:32', 'lid = { open = x: turn x; };'],
      ['function', `${path}::nested::lid::open`, 'open', 'public', '10:12-10:29', 'open = x: turn x;'],
      ['use', `${path}::nested::hinge`, 'hinge', 'public', '11:20-11:25', null],
      ['use', `${path}::size`, 'size', 'public', '14:10-14:14', null],
      ['const', `${path}::box`, 'box', 'public', '15:2-18:4', 'box = pkgs.stdenv.mkDerivation {'],
      // The fields of a derivation do not have its name in theirs.
      ['field', `${path}::pname`, 'pname', 'public', '16:4-16:18', 'pname = "box";'],
      ['field', `${path}::src`, 'src', 'public', '17:4-17:14', 'src = ./.;'],
      // What a derivation inherits is no node.
      ['const', `${path}::shell`, 'shell', 'public', '19:2-19:40', 'shell = pkgs.mkShell { inherit pin; };'],
      // Only a known builder has fields.
      ['const', `${path}::tray`, 'tray', 'public', '20:2-20:39', 'tray = pkgs.mkTray { wood = "oak"; };'],
      // This is an output only in a flake. The quoted attribute after it is missing.
      ['const', `${path}::packages`, 'packages', 'public', '21:2-21:15', 'packages = 1;'],
    ],
    edges: [
      ['contains', path, `${path}::size@3:2`, 3],
      ['contains', path, `${path}::tools`, 4],
      ['contains', path, `${path}::./tools.nix`, 4],
      ['contains', path, `${path}::other`, 5],
      ['contains', path, `${path}::pin`, 6],
      ['contains', path, `${path}::grow`, 7],
      ['contains', path, `${path}::nested`, 8],
      ['contains', `${path}::nested`, `${path}::nested::deep`, 9],
      ['contains', `${path}::nested`, `${path}::nested::lid`, 10],
      ['contains', `${path}::nested::lid`, `${path}::nested::lid::open`, 10],
      ['contains', `${path}::nested`, `${path}::nested::hinge`, 11],
      ['contains', path, `${path}::size@14:10`, 14],
      ['contains', path, `${path}::box`, 15],
      ['contains', `${path}::box`, `${path}::pname`, 16],
      ['contains', `${path}::box`, `${path}::src`, 17],
      ['contains', path, `${path}::shell`, 19],
      ['contains', path, `${path}::tray`, 20],
      ['contains', path, `${path}::packages`, 21],
    ],
    // Only functions have calls, so `lib.max` is missing.
    references: [
      ['uses', `${path}::./tools.nix`, './tools.nix', '4:10'],
      // One call for each argument.
      ['calls', `${path}::grow`, 'scale', '7:13'],
      ['calls', `${path}::grow`, 'scale', '7:13'],
      ['calls', `${path}::nested::lid::open`, 'turn', '10:22'],
      ['uses', `${path}::nested::hinge`, 'hinge', '11:4'],
      ['uses', `${path}::size@14:10`, 'size', '14:2'],
    ],
  });
});

test('a flake has these rows and no others', async () => {
  const file = await extract('kit/flake.nix', `{
  inputs.kit.url = "github:kit";
  outputs = { self, kit }: {
    packages.default = kit.mkDerivation { pname = "box"; };
    lib = kit.mkShell {
      hook = ''
        open
      '';
    };
    apps = import ./apps.nix;
    formatter = kit.fmt;
    checks = { box = 1; };
    boxes = 1;
  };
}
`);
  const [path, outputs] = ['kit/flake.nix', 'kit/flake.nix::outputs'];
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', path, path, 'public', '0:0-14:0', null],
      ['const', `${path}::inputs`, 'inputs', 'public', '1:2-1:32', 'inputs.kit.url = "github:kit";'],
      ['function', outputs, 'outputs', 'public', '2:2-13:4', 'outputs = { self, kit }: {'],
      ['module', `${outputs}::packages`, 'packages', 'public', '3:4-3:59',
        'packages.default = kit.mkDerivation { pname = "box"; };'],
      // Unlike those of a value, the fields of an output have its name in theirs.
      ['field', `${outputs}::packages::pname`, 'pname', 'public', '3:42-3:56', 'pname = "box";'],
      ['module', `${outputs}::lib`, 'lib', 'public', '4:4-8:6', 'lib = kit.mkShell {'],
      ['field', `${outputs}::lib::hook`, 'hook', 'public', '5:6-7:9', "hook = ''"],
      ['module', `${outputs}::apps`, 'apps', 'public', '9:4-9:29', 'apps = import ./apps.nix;'],
      // An import inside a function belongs to what is around the function.
      ['use', `${path}::./apps.nix`, './apps.nix', 'public', '9:11-9:28', null],
      ['module', `${outputs}::formatter`, 'formatter', 'public', '10:4-10:24', 'formatter = kit.fmt;'],
      ['module', `${outputs}::checks`, 'checks', 'public', '11:4-11:26', 'checks = { box = 1; };'],
      ['const', `${outputs}::checks::box`, 'box', 'public', '11:15-11:23', 'box = 1;'],
      ['const', `${outputs}::boxes`, 'boxes', 'public', '12:4-12:14', 'boxes = 1;'],
    ],
    edges: [
      ['contains', path, `${path}::inputs`, 1],
      ['contains', path, outputs, 2],
      ['contains', outputs, `${outputs}::packages`, 3],
      ['contains', `${outputs}::packages`, `${outputs}::packages::pname`, 3],
      ['contains', outputs, `${outputs}::lib`, 4],
      ['contains', `${outputs}::lib`, `${outputs}::lib::hook`, 5],
      ['contains', path, `${path}::./apps.nix`, 9],
      ['contains', outputs, `${outputs}::apps`, 9],
      ['contains', outputs, `${outputs}::formatter`, 10],
      ['contains', outputs, `${outputs}::checks`, 11],
      ['contains', `${outputs}::checks`, `${outputs}::checks::box`, 11],
      ['contains', outputs, `${outputs}::boxes`, 12],
    ],
    references: [
      ['calls', outputs, 'kit.mkDerivation', '3:23'],
      ['calls', outputs, 'kit.mkShell', '4:10'],
      ['calls', outputs, 'import', '9:11'],
      ['uses', `${path}::./apps.nix`, './apps.nix', '9:11'],
    ],
  });
});

test('a file with an error keeps every binding', async () => {
  const file = await extract('kit.nix', '{ box = 1; lid = ; pin = 3; }\n');
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit.nix', 'kit.nix', 'public', '0:0-0:0', null],
      ['const', 'kit.nix::box', 'box', 'public', '0:2-0:10', 'box = 1;'],
      ['const', 'kit.nix::lid', 'lid', 'public', '0:11-0:18', 'lid = ;'],
      ['const', 'kit.nix::pin', 'pin', 'public', '0:19-0:27', 'pin = 3;'],
    ],
    // Edges of one line are in the order of their IDs.
    edges: [
      ['contains', 'kit.nix', 'kit.nix::pin', 0],
      ['contains', 'kit.nix', 'kit.nix::lid', 0],
      ['contains', 'kit.nix', 'kit.nix::box', 0],
    ],
    lost: ['retained parse incomplete: [SyntaxErrors]; first Missing { token: "identifier" } at 1:17'],
  });
});
