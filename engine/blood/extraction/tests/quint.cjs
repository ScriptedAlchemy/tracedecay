const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { test } = require('node:test');
const { extract, padded, read } = require('../support.cjs');

/** The ID of the file node of `path`, which is what an import of that module points at. */
const fileId = path => `file:${createHash('sha256').update(`${path}:file:${path}:0`).digest('hex').slice(0, 32)}`;

/** `[name of the owner, target ID]` of every import, in order. */
const uses = file => file.edges.filter(edge => edge.kind === 'uses')
  .map(edge => [file.owner(edge.source).name, edge.target]);

test('extracts_top_level_module', async () => {
  const file = await extract('spec.qnt', 'module Counter {\n  val x = 0\n}\n');
  assert.deepEqual(file.names('module'), ['Counter']);
});

test('extracts_def_as_function', async () => {
  const file = await extract('spec.qnt', 'module M {\n  def add(x: int, y: int): int = x + y\n}\n');
  assert.deepEqual(file.names('function'), ['add']);
});

test('pure_def_is_function', async () => {
  const file = await read('spec.qnt', 'module M {\n  pure def f(x: int): int = x\n}\n');
  assert.deepEqual(file.names('function'), ['f']);
});

test('val_is_const', async () => {
  const file = await read('spec.qnt', 'module M {\n  val pi = 3\n}\n');
  assert.deepEqual(file.names('const'), ['pi']);
});

test('var_is_static', async () => {
  const file = await read('spec.qnt', 'module M {\n  var counter: int\n}\n');
  assert.deepEqual(file.names('static'), ['counter']);
});

test('type_is_type_alias', async () => {
  const file = await read('spec.qnt', 'module M {\n  type State = int\n}\n');
  assert.deepEqual(file.names('type_alias'), ['State']);
});

test('action_temporal_run_are_functions', async () => {
  const file = await read('spec.qnt', `module M {
action step = x' = x + 1
temporal alwaysPositive = always(x > 0)
run myRun = init.then(step)
}
`);
  assert.deepEqual(file.names('function'), ['step', 'alwaysPositive', 'myRun']);
});

test('nested_modules_parent_correctly', async () => {
  const file = await extract('spec.qnt', `module Outer {
val a = 1
module Inner {
val b = 2
}
val c = 3
}
`);
  assert.deepEqual(file.pairs('contains'), [
    ['spec.qnt', 'Outer'], ['Outer', 'a'], ['Outer', 'Inner'], ['Inner', 'b'], ['Outer', 'c'],
  ]);
});

test('inner_braces_do_not_pop_module_scope', async () => {
  // The braces of a record are not those of the module.
  const file = await read('spec.qnt', `module M {
val s = Set(1, 2, 3)
val r = { a: 1, b: 2 }
val after = 42
}
`);
  assert.deepEqual(file.pairs('contains'), [['spec.qnt', 'M'], ['M', 's'], ['M', 'r'], ['M', 'after']]);
});

test('comments_do_not_break_pending_kind', async () => {
  const file = await read('spec.qnt', `module M {
/* doc */ def f(x: int): int = x
val // line comment
y = 2
}
`);
  assert.deepEqual(file.names('function'), ['f']);
  assert.deepEqual(file.names('const'), ['y']);
});

test('empty_file_produces_only_file_node', async () => {
  const file = await extract('spec.qnt', '');
  assert.deepEqual(file.nodes.map(node => node.kind), ['file']);
});

test('import_from_clause_terminates_path', async () => {
  // The path ends at `from`. Its star is dropped.
  const file = await read('spec.qnt', 'import basicSpells.* from "spells/basicSpells"\n\nmodule M { }\n');
  assert.deepEqual(uses(file), [['spec.qnt', fileId('basicSpells')]]);
});

test('multiple_imports_produce_multiple_edges', async () => {
  const file = await read('spec.qnt', 'import a\nimport b.c\nimport d as e\n\nmodule M { }\n');
  assert.deepEqual(uses(file), ['a', 'b.c', 'd'].map(path => ['spec.qnt', fileId(path)]));
});

test('import_inside_module_attributes_to_module', async () => {
  const file = await read('spec.qnt', 'module M {\n  import Helpers\n  val x = 1\n}\n');
  assert.deepEqual(uses(file), [['M', fileId('Helpers')]]);
});

test('bare_import_keyword_with_no_path_emits_nothing', async () => {
  assert.deepEqual(uses(await read('spec.qnt', 'import\n\nmodule M { }\n')), []);
  // The same line with a path.
  assert.deepEqual(uses(await read('spec.qnt', 'import Helpers\n\nmodule M { }\n')), [['spec.qnt', fileId('Helpers')]]);
});

test('late_module_brace_keeps_the_declaration_path', async () => {
  const file = await extract('spec.qnt', 'module A { module B } { val x = 1 }');
  assert.equal(file.node('x').qualifiedName, 'spec.qnt::A::B::x');
  assert.ok(file.pairs('contains').some(([owner, member]) => owner === 'B' && member === 'x'));
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', async () => {
  const { source, lines } = padded(' ', 'module Tiny {}\n');
  const file = await extract('region.qnt', source);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'region.qnt', 'region.qnt', 'public', `0:0-${lines}:0`, null],
      ['module', 'region.qnt::Tiny', 'Tiny', 'public', `${lines}:7-${lines}:11`, null],
    ],
    edges: [['contains', 'region.qnt', 'region.qnt::Tiny', lines]],
  });
  file.assertBorrowed();
});

// Every row that a small file has.
test('a file of every definition has these rows and no others', async () => {
  const file = await extract('kit/kit.qnt', `// The kit.
import basics.shapes.* from "./basics"
import lids as l

module Kit {
  import tools.Grow
  export tools
  const Max: int
  assume positive = Max > 0
  type Size = { width: int, height: int }
  type Side = Left | Right(int)
  var boxes: Set[int]
  pure val Empty = Set()
  pure def grow(by: int, to: int): int = by + to
  val total = { val part = 1 part + 2 }
  action init = all { boxes' = Set(), }
  temporal safe = always(total > 0)
  run test = init.then(init)
  module Parts { nondet pin = boxes.oneOf() def /* odd */ lid(x) = x }
  def last = total
}
module Other { val total = 1 }
import late.Kit`);
  const [path, kit] = ['kit/kit.qnt', 'kit/kit.qnt::Kit'];
  assert.deepEqual(file.everything(), {
    // A node is only the name of its definition and has no signature.
    nodes: [
      ['file', path, path, 'public', '0:0-22:0', null],
      ['module', kit, 'Kit', 'public', '4:7-4:10', null],
      ['const', `${kit}::Max`, 'Max', 'public', '7:8-7:11', null],
      ['const', `${kit}::positive`, 'positive', 'public', '8:9-8:17', null],
      ['type_alias', `${kit}::Size`, 'Size', 'public', '9:7-9:11', null],
      ['type_alias', `${kit}::Side`, 'Side', 'public', '10:7-10:11', null],
      ['static', `${kit}::boxes`, 'boxes', 'public', '11:6-11:11', null],
      ['const', `${kit}::Empty`, 'Empty', 'public', '12:11-12:16', null],
      ['function', `${kit}::grow`, 'grow', 'public', '13:11-13:15', null],
      ['const', `${kit}::total`, 'total', 'public', '14:6-14:11', null],
      // Braces of a value are no scope, so a local value belongs to the module.
      ['const', `${kit}::part`, 'part', 'public', '14:20-14:24', null],
      ['function', `${kit}::init`, 'init', 'public', '15:9-15:13', null],
      ['function', `${kit}::safe`, 'safe', 'public', '16:11-16:15', null],
      ['function', `${kit}::test`, 'test', 'public', '17:6-17:10', null],
      ['module', `${kit}::Parts`, 'Parts', 'public', '18:9-18:14', null],
      // A `nondet` before it is missing.
      ['function', `${kit}::Parts::lid`, 'lid', 'public', '18:58-18:61', null],
      ['function', `${kit}::last`, 'last', 'public', '19:6-19:10', null],
      ['module', `${path}::Other`, 'Other', 'public', '21:7-21:12', null],
      ['const', `${path}::Other::total`, 'total', 'public', '21:19-21:24', null],
    ],
    // An export is no edge.
    edges: [
      ['uses', path, fileId('basics.shapes'), 1],
      ['uses', path, fileId('lids'), 2],
      ['contains', path, kit, 4],
      ['uses', kit, fileId('tools.Grow'), 5],
      ['contains', kit, `${kit}::Max`, 7],
      ['contains', kit, `${kit}::positive`, 8],
      ['contains', kit, `${kit}::Size`, 9],
      ['contains', kit, `${kit}::Side`, 10],
      ['contains', kit, `${kit}::boxes`, 11],
      ['contains', kit, `${kit}::Empty`, 12],
      ['contains', kit, `${kit}::grow`, 13],
      ['contains', kit, `${kit}::total`, 14],
      ['contains', kit, `${kit}::part`, 14],
      ['contains', kit, `${kit}::init`, 15],
      ['contains', kit, `${kit}::safe`, 16],
      ['contains', kit, `${kit}::test`, 17],
      ['contains', kit, `${kit}::Parts`, 18],
      ['contains', `${kit}::Parts`, `${kit}::Parts::lid`, 18],
      ['contains', kit, `${kit}::last`, 19],
      ['contains', path, `${path}::Other`, 21],
      ['contains', `${path}::Other`, `${path}::Other::total`, 21],
      ['uses', path, fileId('late.Kit'), 22],
    ],
  });
});

test('a file with an error keeps the definitions around it', async () => {
  const file = await extract('kit.qnt', 'module Kit {\n  val box = `\n  val pin = 2\n}\n');
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit.qnt', 'kit.qnt', 'public', '0:0-3:0', null],
      ['module', 'kit.qnt::Kit', 'Kit', 'public', '0:7-0:10', null],
      ['const', 'kit.qnt::Kit::box', 'box', 'public', '1:6-1:9', null],
      ['const', 'kit.qnt::Kit::pin', 'pin', 'public', '2:6-2:9', null],
    ],
    edges: [
      ['contains', 'kit.qnt', 'kit.qnt::Kit', 0],
      ['contains', 'kit.qnt::Kit', 'kit.qnt::Kit::box', 1],
      ['contains', 'kit.qnt::Kit', 'kit.qnt::Kit::pin', 2],
    ],
    lost: ['retained parse incomplete: [SyntaxErrors]; first Error at 2:13'],
  });
});

test('a definition without a name has no node and a star ends the path of an import', async () => {
  const file = await extract('kit.qnt', 'module Kit {\n  import lids.* flat\n  val (left, right) = pair\n}\n');
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit.qnt', 'kit.qnt', 'public', '0:0-3:0', null],
      ['module', 'kit.qnt::Kit', 'Kit', 'public', '0:7-0:10', null],
    ],
    edges: [['contains', 'kit.qnt', 'kit.qnt::Kit', 0], ['uses', 'kit.qnt::Kit', fileId('lids'), 1]],
  });
});
