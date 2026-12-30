const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, padded, read } = require('../support.cjs');

test('dotted_table_keeps_dotted_name', async () => {
  const file = await read('Cargo.toml', '[profile.release]\nopt-level = 3\n');
  assert.deepEqual(file.names('module'), ['profile.release']);
});

test('table_array_element_is_module', async () => {
  const file = await read('Cargo.toml', '[[bin]]\nname = "a"\n\n[[bin]]\nname = "b"\n');
  assert.deepEqual(file.all('module').map(node => [node.name, node.startLine]), [['bin', 0], ['bin', 3]]);
});

test('pairs_inside_table_are_parented_to_table', async () => {
  const file = await read('Cargo.toml', '[package]\nname = "demo"\nversion = "1.0"\n');
  assert.deepEqual(file.pairs('contains'),
    [['Cargo.toml', 'package'], ['package', 'name'], ['package', 'version']]);
  assert.deepEqual(file.names('const'), ['name', 'version']);
});

test('top_level_pair_parented_to_file', async () => {
  const file = await read('Cargo.toml', 'key = 42\n');
  assert.deepEqual(file.names('const'), ['key']);
  assert.deepEqual(file.edges.map(edge => [edge.kind, file.owner(edge.source).kind, edge.target]),
    [['contains', 'file', file.node('key').id]]);
});

test('empty_file_produces_only_file_node', async () => {
  const file = await read('Cargo.toml', '');
  assert.deepEqual(file.nodes.map(node => node.kind), ['file']);
});

test('inline_table_value_is_one_pair', async () => {
  // The pairs of an inline table belong to the value, not to the document.
  const file = await read('Cargo.toml', 'clap = { version = "4", features = ["derive"] }\n');
  assert.deepEqual(file.names('const'), ['clap']);
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', async () => {
  const { source, lines } = padded(' ', 'tiny = 1\n');
  const file = await extract('region.toml', source);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'region.toml', 'region.toml', 'public', `0:0-${lines}:0`, null],
      ['const', 'region.toml::tiny', 'tiny', 'public', `${lines}:0-${lines}:8`, 'tiny = 1'],
    ],
    edges: [['contains', 'region.toml', 'region.toml::tiny', lines]],
  });
  file.assertBorrowed();
});

// Every row that a small file has.
test('a file of every table and pair has these rows and no others', async () => {
  const file = await extract('kit/Kit.toml', `# The kit.
title = "Kit"
owner.name = "Ann" # A dotted key.

[package]
name = "kit"
"build dir" = 'out'
parts = [
  "box",
  "lid",
]
size = { width = 2, height = 3 }

[package.metadata."docs.rs"]
all = true

[[bin]]
name = "box"

[[bin]]
name = "lid"

[empty]
`);
  const kit = 'kit/Kit.toml';
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', kit, kit, 'public', '0:0-22:0', null],
      ['const', `${kit}::title`, 'title', 'public', '1:0-1:13', 'title = "Kit"'],
      // The signature is the rest of the line, with its comment.
      ['const', `${kit}::owner.name`, 'owner.name', 'public', '2:0-2:34', 'owner.name = "Ann" # A dotted key.'],
      // A table ends where the next one starts, and has no signature.
      ['module', `${kit}::package`, 'package', 'public', '4:0-13:0', null],
      ['const', `${kit}::package::name`, 'name', 'public', '5:0-5:12', 'name = "kit"'],
      // Unlike in JSON, a quoted key keeps its quotes.
      ['const', `${kit}::package::"build dir"`, '"build dir"', 'public', '6:0-6:19', `"build dir" = 'out'`],
      // Only the first line of a value is in the signature.
      ['const', `${kit}::package::parts`, 'parts', 'public', '7:0-10:1', 'parts = ['],
      ['const', `${kit}::package::size`, 'size', 'public', '11:0-11:32', 'size = { width = 2, height = 3 }'],
      // A dotted table is no member of the table that its name starts with.
      ['module', `${kit}::package.metadata."docs.rs"`, 'package.metadata."docs.rs"', 'public', '13:0-16:0', null],
      ['const', `${kit}::package.metadata."docs.rs"::all`, 'all', 'public', '14:0-14:10', 'all = true'],
      ['module', `${kit}::bin`, 'bin', 'public', '16:0-19:0', null],
      ['const', `${kit}::bin::name`, 'name', 'public', '17:0-17:12', 'name = "box"'],
      ['module', `${kit}::bin`, 'bin', 'public', '19:0-22:0', null],
      ['const', `${kit}::bin::name`, 'name', 'public', '20:0-20:12', 'name = "lid"'],
      ['module', `${kit}::empty`, 'empty', 'public', '22:0-23:0', null],
    ],
    edges: [
      ['contains', kit, `${kit}::title`, 1],
      ['contains', kit, `${kit}::owner.name`, 2],
      ['contains', kit, `${kit}::package`, 4],
      ['contains', `${kit}::package`, `${kit}::package::name`, 5],
      ['contains', `${kit}::package`, `${kit}::package::"build dir"`, 6],
      ['contains', `${kit}::package`, `${kit}::package::parts`, 7],
      ['contains', `${kit}::package`, `${kit}::package::size`, 11],
      ['contains', kit, `${kit}::package.metadata."docs.rs"`, 13],
      ['contains', `${kit}::package.metadata."docs.rs"`, `${kit}::package.metadata."docs.rs"::all`, 14],
      ['contains', kit, `${kit}::bin@16:0`, 16],
      ['contains', `${kit}::bin@16:0`, `${kit}::bin::name@17:0`, 17],
      ['contains', kit, `${kit}::bin@19:0`, 19],
      ['contains', `${kit}::bin@19:0`, `${kit}::bin::name@20:0`, 20],
      ['contains', kit, `${kit}::empty`, 22],
    ],
  });
});

test('a file with an error keeps the pairs around it', async () => {
  const file = await extract('kit.toml', 'box = 1\nlid = \npin = 3\n');
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit.toml', 'kit.toml', 'public', '0:0-2:0', null],
      ['const', 'kit.toml::box', 'box', 'public', '0:0-0:7', 'box = 1'],
      ['const', 'kit.toml::pin', 'pin', 'public', '2:0-2:7', 'pin = 3'],
    ],
    edges: [['contains', 'kit.toml', 'kit.toml::box', 0], ['contains', 'kit.toml', 'kit.toml::pin', 2]],
    lost: ['retained parse incomplete: [SyntaxErrors]; first Error at 2:1'],
  });
});
