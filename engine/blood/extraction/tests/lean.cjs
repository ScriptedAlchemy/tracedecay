const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { test } = require('node:test');
const { extract, padded, read } = require('../support.cjs');

/** The ID of the file node of `path`, which is what an import of that module points at. */
const fileId = path => `file:${createHash('sha256').update(`${path}:file:${path}:0`).digest('hex').slice(0, 32)}`;

test('def_is_function', async () => {
  const file = await extract('Demo.lean', 'def square (n : Nat) : Nat := n * n\n');
  assert.deepEqual(file.names('function'), ['square']);
});

test('structure_is_struct', async () => {
  const file = await read('Demo.lean', 'structure Point where\n  x : Nat\n  y : Nat\n');
  assert.deepEqual(file.names('struct'), ['Point']);
});

test('axiom_is_const', async () => {
  const file = await read('Demo.lean', 'axiom myAxiom : 1 + 1 = 2\n');
  assert.deepEqual(file.names('const'), ['myAxiom']);
});

test('inductive_is_enum', async () => {
  const file = await read('Demo.lean', 'inductive Color where\n  | Red\n  | Green\n  | Blue\n');
  assert.deepEqual(file.names('enum'), ['Color']);
});

test('namespace_creates_module_and_parents_children', async () => {
  const file = await read('Demo.lean', 'namespace Foo\ndef bar : Nat := 1\nend Foo\n');
  assert.equal(file.node('Foo').kind, 'module');
  assert.deepEqual(file.pairs('contains'), [['Demo.lean', 'Foo'], ['Foo', 'bar']]);
});

test('nested_namespaces_parent_correctly', async () => {
  const file = await read('Demo.lean', `namespace Outer
def a : Nat := 0
namespace Inner
def b : Nat := 1
end Inner
def c : Nat := 2
end Outer
`);
  assert.deepEqual(file.pairs('contains'), [
    ['Demo.lean', 'Outer'], ['Outer', 'a'], ['Outer', 'Inner'], ['Inner', 'b'], ['Outer', 'c'],
  ]);
});

test('import_emits_uses_edge', async () => {
  const file = await read('Demo.lean', 'import Mathlib.Data.Nat.Basic\n\ndef x : Nat := 1\n');
  assert.deepEqual(file.edges.filter(edge => edge.kind === 'uses').map(edge => [file.owner(edge.source).kind, edge.target]),
    [['file', fileId('Mathlib.Data.Nat.Basic')]]);
});

test('empty_file_produces_only_file_node', async () => {
  const file = await read('Demo.lean', '');
  assert.deepEqual(file.nodes.map(node => node.kind), ['file']);
});

test('anonymous_instance_emits_nothing', async () => {
  const nodes = async source => (await extract('Demo.lean', source)).nodes.map(node => [node.kind, node.name]);
  assert.deepEqual(await nodes('instance : Add Nat where\n  add := Nat.add\n'), [['file', 'Demo.lean']]);
  // The same instance with a name.
  assert.deepEqual(await nodes('instance addNat : Add Nat where\n  add := Nat.add\n'),
    [['file', 'Demo.lean'], ['const', 'addNat']]);
});

test('named_instance_is_const', async () => {
  const file = await read('Demo.lean', 'instance addNat : Add Nat where\n  add := Nat.add\n');
  assert.deepEqual(file.names('const'), ['addNat']);
});

test('anonymous_section_emits_no_module_but_recurses_body', async () => {
  // What a section without a name contains belongs to the scope around it.
  const file = await extract('Demo.lean', 'section\ndef hidden : Nat := 0\nend\n');
  assert.deepEqual(file.names('module'), []);
  assert.deepEqual(file.pairs('contains'), [['Demo.lean', 'hidden']]);
});

test('named_section_still_emits_module', async () => {
  const file = await read('Demo.lean', 'section MySection\ndef x : Nat := 1\nend MySection\n');
  assert.deepEqual(file.names('module'), ['MySection']);
  assert.deepEqual(file.pairs('contains'), [['Demo.lean', 'MySection'], ['MySection', 'x']]);
});

test('anonymous_section_inside_namespace_parents_defs_to_namespace', async () => {
  const file = await read('Demo.lean', `namespace N
section
def inSection : Nat := 1
end
def outsideSection : Nat := 2
end N
`);
  assert.deepEqual(file.pairs('contains'), [['Demo.lean', 'N'], ['N', 'inSection'], ['N', 'outsideSection']]);
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', async () => {
  const { source, lines } = padded(' ', 'def tiny : Nat := 1\n');
  const file = await extract('region.lean', source);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'region.lean', 'region.lean', 'public', `0:0-${lines}:0`, null],
      ['function', 'region.lean::tiny', 'tiny', 'public', `${lines}:0-${lines}:19`, 'def tiny : Nat := 1'],
    ],
    edges: [['contains', 'region.lean', 'region.lean::tiny', lines]],
  });
  file.assertBorrowed();
});

// Every row that a small file has.
test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('Kit/Main.lean', `import Kit.Box
import Lean

/-- The kit. -/
namespace Kit

universe u

@[simp] def grow (n : Nat) : Nat :=
  n + 1

abbrev Size := Nat

theorem grow_pos (n : Nat) : 0 < grow n := by simp

section Parts
axiom rust : True
constant pin : Nat
structure Lid where
  width : Nat
  height : Nat := 1
  deriving Repr
end Parts

section
inductive Side
  | left
  | right
class inductive Shape
  | round
end

class Opener (α : Type) where
  opened : α → α

instance : Inhabited Lid := ⟨⟨1, 1⟩⟩
instance small : Inhabited Nat := ⟨0⟩
example : 1 = 1 := rfl
private def Box.volume (b : Nat) := b
end Kit

def «odd name» := 3
def Size := 4
`);
  const [path, kit] = ['Kit/Main.lean', 'Kit/Main.lean::Kit'];
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', path, path, 'public', '0:0-42:0', null],
      ['module', kit, 'Kit', 'public', '4:0-39:7', 'namespace Kit'],
      // Attributes and modifiers are not part of a declaration. The signature is its first line.
      ['function', `${kit}::grow`, 'grow', 'public', '8:8-9:7', 'def grow (n : Nat) : Nat :='],
      ['function', `${kit}::Size`, 'Size', 'public', '11:0-11:18', 'abbrev Size := Nat'],
      // A proof by tactics reaches to the start of the next line.
      ['function', `${kit}::grow_pos`, 'grow_pos', 'public', '13:0-14:0',
        'theorem grow_pos (n : Nat) : 0 < grow n := by simp'],
      // A section with a name is a module like a namespace.
      ['module', `${kit}::Parts`, 'Parts', 'public', '15:0-22:9', 'section Parts'],
      ['const', `${kit}::Parts::rust`, 'rust', 'public', '16:0-16:17', 'axiom rust : True'],
      ['const', `${kit}::Parts::pin`, 'pin', 'public', '17:0-17:18', 'constant pin : Nat'],
      // Fields and constructors have no nodes.
      ['struct', `${kit}::Parts::Lid`, 'Lid', 'public', '18:0-21:15', 'structure Lid where'],
      ['enum', `${kit}::Side`, 'Side', 'public', '25:0-27:9', 'inductive Side'],
      ['enum', `${kit}::Shape`, 'Shape', 'public', '28:0-29:9', 'class inductive Shape'],
      ['struct', `${kit}::Opener`, 'Opener', 'public', '32:0-33:20', 'class Opener (α : Type) where'],
      ['const', `${kit}::small`, 'small', 'public', '36:0-36:41', 'instance small : Inhabited Nat := ⟨0⟩'],
      // A private declaration is public here.
      ['function', `${kit}::Box.volume`, 'Box.volume', 'public', '38:8-38:37', 'def Box.volume (b : Nat) := b'],
      ['function', `${path}::«odd name»`, '«odd name»', 'public', '41:0-41:21', 'def «odd name» := 3'],
      ['function', `${path}::Size`, 'Size', 'public', '42:0-42:13', 'def Size := 4'],
    ],
    edges: [
      ['uses', path, fileId('Kit.Box'), 0],
      ['uses', path, fileId('Lean'), 1],
      ['contains', path, kit, 4],
      ['contains', kit, `${kit}::grow`, 8],
      ['contains', kit, `${kit}::Size`, 11],
      ['contains', kit, `${kit}::grow_pos`, 13],
      ['contains', kit, `${kit}::Parts`, 15],
      ['contains', `${kit}::Parts`, `${kit}::Parts::rust`, 16],
      ['contains', `${kit}::Parts`, `${kit}::Parts::pin`, 17],
      ['contains', `${kit}::Parts`, `${kit}::Parts::Lid`, 18],
      ['contains', kit, `${kit}::Side`, 25],
      ['contains', kit, `${kit}::Shape`, 28],
      ['contains', kit, `${kit}::Opener`, 32],
      ['contains', kit, `${kit}::small`, 36],
      ['contains', kit, `${kit}::Box.volume`, 38],
      ['contains', path, `${path}::«odd name»`, 41],
      ['contains', path, `${path}::Size`, 42],
    ],
  });
});

test('a file with an error keeps the declarations around it', async () => {
  // The grammar has no mutual blocks. The `end` becomes part of the declaration before it.
  const file = await extract('Kit.lean', 'mutual\ndef even := 1\nend\ndef odd := 2\n');
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'Kit.lean', 'Kit.lean', 'public', '0:0-3:0', null],
      ['function', 'Kit.lean::even', 'even', 'public', '1:0-2:3', 'def even := 1'],
      ['function', 'Kit.lean::odd', 'odd', 'public', '3:0-3:12', 'def odd := 2'],
    ],
    edges: [['contains', 'Kit.lean', 'Kit.lean::even', 1], ['contains', 'Kit.lean', 'Kit.lean::odd', 3]],
    lost: ['retained parse incomplete: [SyntaxErrors]; first Error at 1:1'],
  });
});
