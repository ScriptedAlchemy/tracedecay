const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, read, readsInPlace } = require('../support.cjs');

const scala = source => extract('test.scala', source);

test('test_scala_file_node_is_root', async () => {
  const file = await scala('object Main');
  assert.deepEqual(file.names('file'), ['test.scala']);
});

test('test_scala_extract_package', async () => {
  const file = await scala('package com.example.app\n\nobject Main');
  assert.deepEqual(file.names('scala_package'), ['com.example.app']);
});

test('test_scala_extract_import', async () => {
  const file = await scala('import scala.collection.mutable.ListBuffer\nimport java.io._');
  assert.deepEqual(file.names('use'), ['scala.collection.mutable.ListBuffer', 'java.io._']);
});

test('test_scala_extract_class', async () => {
  const file = await scala('class MyClass(val x: Int) {\n  def hello(): String = "hi"\n}');
  assert.deepEqual(file.names('class'), ['MyClass']);
});

test('test_scala_extract_case_class', async () => {
  const file = await scala('case class Person(name: String, age: Int)');
  assert.deepEqual(file.names('case_class'), ['Person']);
});

test('test_scala_extract_trait', async () => {
  const file = await scala('trait Greeter {\n  def greet(name: String): String\n}');
  assert.deepEqual(file.names('trait'), ['Greeter']);
});

test('test_scala_extract_abstract_method_in_trait', async () => {
  const file = await scala('trait Greeter {\n  def greet(name: String): String\n}');
  assert.deepEqual(file.names('abstract_method'), ['greet']);
});

test('test_scala_extract_object', async () => {
  const file = await scala('object Main {\n  def main(args: Array[String]): Unit = println("hi")\n}');
  assert.deepEqual(file.names('object'), ['Main']);
});

test('test_scala_extract_method', async () => {
  const file = await scala('object Main {\n  def hello(name: String): String = s"Hello $name"\n}');
  assert.deepEqual(file.names('method'), ['hello']);
});

test('test_scala_extract_function', async () => {
  const file = await scala('def topLevel(x: Int): Int = x + 1');
  assert.deepEqual(file.names('function'), ['topLevel']);
});

test('test_scala_extract_val', async () => {
  const file = await scala('object Config {\n  val name: String = "app"\n}');
  assert.deepEqual(file.names('val'), ['name']);
});

test('test_scala_extract_var', async () => {
  const file = await scala('object State {\n  var count: Int = 0\n}');
  assert.deepEqual(file.names('var'), ['count']);
});

test('test_scala_extract_type_alias', async () => {
  const file = await scala('object Types {\n  type StringMap = Map[String, String]\n}');
  assert.deepEqual(file.names('type_alias'), ['StringMap']);
});

test('test_scala_extract_class_params_as_fields', async () => {
  const file = await scala('class Point(val x: Int, val y: Int, z: Int)');
  // A plain parameter is a private value.
  assert.deepEqual(file.all('val').map(node => [node.name, node.visibility]),
    [['x', 'public'], ['y', 'public'], ['z', 'private']]);
});

test('test_scala_contains_edges', async () => {
  const file = await scala('object Main {\n  def hello(): Unit = ()\n}');
  assert.deepEqual(file.pairs('contains'), [['test.scala', 'Main'], ['Main', 'hello']]);
});

test('test_scala_extract_call_sites', async () => {
  const file = await scala('object Main {\n  def run(): Unit = {\n    println("hello")\n    foo()\n  }\n}');
  assert.deepEqual(file.calls(), ['println', 'foo']);
});

test('test_scala_visibility_private', async () => {
  const file = await scala('class Foo {\n  private def secret(): Unit = ()\n}');
  assert.deepEqual(file.all('method').map(node => node.visibility), ['private']);
});

test('test_scala_visibility_default_is_public', async () => {
  const file = await scala('class Foo {\n  def open(): Unit = ()\n}');
  assert.deepEqual(file.all('method').map(node => node.visibility), ['public']);
});

test('test_scala_qualified_names', async () => {
  const file = await scala('object Main {\n  def hello(): Unit = ()\n}');
  assert.deepEqual(file.all('method').map(node => node.qualifiedName), ['test.scala::Main::hello']);
});

test('test_scala_annotations_on_class_and_function', async () => {
  const file = await scala(`
@deprecated
@throws(classOf[Exception])
class MyClass {
  @tailrec
  def factorial(n: Int): Int = if (n <= 1) 1 else n * factorial(n - 1)
}
`);
  assert.deepEqual(file.names('annotation_usage'), ['deprecated', 'throws', 'tailrec']);
  assert.deepEqual(file.pairs('annotates'), [['deprecated', 'MyClass'], ['throws', 'MyClass'], ['tailrec', 'factorial']]);
  assert.deepEqual(file.refs('annotates'), ['deprecated', 'throws', 'tailrec']);
});

// A local function is no node, so its calls belong to the one around it. A
// name that the owner or a type around it binds may be something else.
test('scala_local_def_calls_belong_to_the_enclosing_definition', async () => {
  const file = await extract('Main.scala', `
object Main {
  def run(callback: () => Unit): Unit = {
    def local(ready: () => Unit): Unit = {
      work()
      callback()
      ready()
      for (found <- lookup()) {
        found()
      }
    }
    val listener = new Listener {
      def changed(): Unit = {
        inherited()
      }
    }
    local(start())
  }
}
`);
  assert.deepEqual(file.callsByOwner(), [['method', 'run', 2, ['work', 'lookup', 'new Listener', 'start']]]);
});

test('scala_local_def_withholds_members_of_the_enclosing_templates', async () => {
  const file = await extract('Page.scala', `
class Page(onOpen: () => Unit)(val onClose: () => Unit) {
  private val onSave: () => Unit = () => ()
  var onEdit: () => Unit = () => ()

  def refresh(): Unit = {}

  class Row(onRow: () => Unit) {
    def show(): Unit = {
      def retry(): Unit = {
        onOpen()
        onClose()
        onSave()
        onEdit()
        onRow()
        refresh()
      }
      retry()
    }
  }
}
`);
  assert.deepEqual(file.callsByOwner(), [['method', 'show', 8, ['refresh']]]);
});

test('a_long_scala_line_after_an_outdent_keeps_its_siblings', async () => {
  const file = await read('Wide.scala',
    `object C:\n  def helper() =\n    1\n  def wide() = List(${'1,'.repeat(6_000)}2)\n  def after() = 3\n`);
  const names = file.nodes.map(node => node.name);
  for (const name of ['helper', 'wide', 'after']) assert.ok(names.includes(name), `${name}: ${file.errors}`);
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', () =>
  readsInPlace('region.scala', 'def tiny(x: Int): Int = x + 1\n', line =>
    ['function', 'region.scala::tiny', 'tiny', 'public', `${line}:0-${line}:29`, 'def tiny(x: Int): Int']));

test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('Box.scala', `package com.example.kit

import scala.collection.mutable.{ListBuffer, Map => M}
import java.io._

@deprecated
class Box[T <: Side, +U](val side: Side, var lid: Lid, label: String) extends Base[T](side) with Opener {
  private val inner = build(make(side))
  protected var count: Int = 0
  val pending: Int
  type Name = String
  @tailrec
  final def open(name: String)(implicit x: Int): Side = {
    def later(done: () => Unit) = { side(); pending(); done(); shut() }
    val hinge = new Hinge(name)
    grow[Int](side)
  }
  def open(): Side = this.open("")
  def shut(): Unit
  class Hinge
}

trait Opener[-A] {
  def open(name: String): Side
  def close(): Unit = shut()
  class Key { def turn(): Unit }
}

case class Pair(a: Int, b: Int)
object Tools extends Kit { val size = 8 }

enum Role(val rank: Int) extends Rank {
  case Admin, User
  case Guest(n: Int) extends Role(n)
  def all = values
}

def top(x: Int): Int = f(g(x))
val low = load()
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'Box.scala', 'Box.scala', 'public', '0:0-38:0', null],
      ['scala_package', 'Box.scala::com.example.kit', 'com.example.kit', 'public', '0:0-0:23', 'package com.example.kit'],
      [
        'use', 'Box.scala::scala.collection.mutable.{ListBuffer, Map => M}',
        'scala.collection.mutable.{ListBuffer, Map => M}', 'private', '2:0-2:54',
        'import scala.collection.mutable.{ListBuffer, Map => M}',
      ],
      ['use', 'Box.scala::java.io._', 'java.io._', 'private', '3:0-3:16', 'import java.io._'],
      // Annotations belong to the declaration, so it starts at them.
      [
        'class', 'Box.scala::Box', 'Box', 'public', '5:0-20:1',
        '@deprecated\nclass Box[T <: Side, +U](val side: Side, var lid: Lid, label: String) extends Base[T](side) with Opener',
      ],
      ['annotation_usage', 'Box.scala::@deprecated', 'deprecated', 'private', '5:0-5:11', '@deprecated'],
      // The qualified name of a type parameter does not say its name.
      ['generic_param', 'Box.scala::<generic>', 'T', 'private', '6:10-6:11', 'T'],
      ['generic_param', 'Box.scala::<generic>', 'U', 'private', '6:21-6:23', '+U'],
      // Every parameter of a class is a value. One without `val` or `var` is private.
      ['val', 'Box.scala::<param>', 'side', 'public', '6:25-6:39', 'val side: Side'],
      ['var', 'Box.scala::<param>', 'lid', 'public', '6:41-6:53', 'var lid: Lid'],
      ['val', 'Box.scala::<param>', 'label', 'private', '6:55-6:68', 'label: String'],
      ['val', 'Box.scala::Box::inner', 'inner', 'private', '7:2-7:39', 'private val inner = build(make(side))'],
      // `protected` has the visibility of a crate.
      ['var', 'Box.scala::Box::count', 'count', 'pub_crate', '8:2-8:30', 'protected var count: Int = 0'],
      ['val', 'Box.scala::Box::pending', 'pending', 'public', '9:2-9:18', 'val pending: Int'],
      ['type_alias', 'Box.scala::Box::Name', 'Name', 'public', '10:2-10:20', 'type Name = String'],
      [
        'method', 'Box.scala::Box::open', 'open', 'public', '11:2-16:3',
        '@tailrec\n  final def open(name: String)(implicit x: Int): Side =',
      ],
      ['annotation_usage', 'Box.scala::Box::@tailrec', 'tailrec', 'private', '11:2-11:10', '@tailrec'],
      ['method', 'Box.scala::Box::open', 'open', 'public', '17:2-17:34', 'def open(): Side'],
      // Only a trait has abstract methods.
      ['method', 'Box.scala::Box::shut', 'shut', 'public', '18:2-18:18', 'def shut(): Unit'],
      ['inner_class', 'Box.scala::Box::Hinge', 'Hinge', 'public', '19:2-19:13', 'class Hinge'],
      ['trait', 'Box.scala::Opener', 'Opener', 'public', '22:0-26:1', 'trait Opener[-A]'],
      ['generic_param', 'Box.scala::<generic>', 'A', 'private', '22:13-22:15', '-A'],
      ['abstract_method', 'Box.scala::Opener::open', 'open', 'public', '23:2-23:30', 'def open(name: String): Side'],
      ['method', 'Box.scala::Opener::close', 'close', 'public', '24:2-24:28', 'def close(): Unit'],
      ['inner_class', 'Box.scala::Opener::Key', 'Key', 'public', '25:2-25:32', 'class Key'],
      // Below a trait every method without a body is abstract, also one of a class.
      ['abstract_method', 'Box.scala::Opener::Key::turn', 'turn', 'public', '25:14-25:30', 'def turn(): Unit'],
      ['case_class', 'Box.scala::Pair', 'Pair', 'public', '28:0-28:31', 'case class Pair(a: Int, b: Int)'],
      ['val', 'Box.scala::<param>', 'a', 'private', '28:16-28:22', 'a: Int'],
      ['val', 'Box.scala::<param>', 'b', 'private', '28:24-28:30', 'b: Int'],
      ['object', 'Box.scala::Tools', 'Tools', 'public', '29:0-29:41', 'object Tools extends Kit'],
      ['val', 'Box.scala::Tools::size', 'size', 'public', '29:27-29:39', 'val size = 8'],
      // The parameters and the bases of an enum have no rows.
      ['enum', 'Box.scala::Role', 'Role', 'public', '31:0-35:1', 'enum Role(val rank: Int) extends Rank'],
      ['enum_variant', 'Box.scala::Role::Admin', 'Admin', 'public', '32:7-32:12', 'Admin'],
      ['enum_variant', 'Box.scala::Role::User', 'User', 'public', '32:14-32:18', 'User'],
      ['enum_variant', 'Box.scala::Role::Guest', 'Guest', 'public', '33:7-33:36', 'Guest(n: Int) extends Role(n)'],
      ['method', 'Box.scala::Role::all', 'all', 'public', '34:2-34:18', 'def all'],
      ['function', 'Box.scala::top', 'top', 'public', '37:0-37:30', 'def top(x: Int): Int'],
      ['val', 'Box.scala::low', 'low', 'public', '38:0-38:16', 'val low = load()'],
    ],
    edges: [
      ['contains', 'Box.scala', 'Box.scala::com.example.kit', 0],
      ['contains', 'Box.scala', 'Box.scala::scala.collection.mutable.{ListBuffer, Map => M}', 2],
      ['contains', 'Box.scala', 'Box.scala::java.io._', 3],
      ['annotates', 'Box.scala::@deprecated', 'Box.scala::Box', 5],
      ['contains', 'Box.scala', 'Box.scala::Box', 5],
      ['contains', 'Box.scala::Box', 'Box.scala::<generic>@6:10', 6],
      ['contains', 'Box.scala::Box', 'Box.scala::<generic>@6:21', 6],
      ['contains', 'Box.scala::Box', 'Box.scala::<param>@6:25', 6],
      ['contains', 'Box.scala::Box', 'Box.scala::<param>@6:55', 6],
      ['contains', 'Box.scala::Box', 'Box.scala::<param>@6:41', 6],
      ['contains', 'Box.scala::Box', 'Box.scala::Box::inner', 7],
      ['contains', 'Box.scala::Box', 'Box.scala::Box::count', 8],
      ['contains', 'Box.scala::Box', 'Box.scala::Box::pending', 9],
      ['contains', 'Box.scala::Box', 'Box.scala::Box::Name', 10],
      ['annotates', 'Box.scala::Box::@tailrec', 'Box.scala::Box::open@11:2', 11],
      ['contains', 'Box.scala::Box', 'Box.scala::Box::open@11:2', 11],
      ['contains', 'Box.scala::Box', 'Box.scala::Box::open@17:2', 17],
      ['contains', 'Box.scala::Box', 'Box.scala::Box::shut', 18],
      ['contains', 'Box.scala::Box', 'Box.scala::Box::Hinge', 19],
      ['contains', 'Box.scala', 'Box.scala::Opener', 22],
      ['contains', 'Box.scala::Opener', 'Box.scala::<generic>@22:13', 22],
      ['contains', 'Box.scala::Opener', 'Box.scala::Opener::open', 23],
      ['contains', 'Box.scala::Opener', 'Box.scala::Opener::close', 24],
      ['contains', 'Box.scala::Opener::Key', 'Box.scala::Opener::Key::turn', 25],
      ['contains', 'Box.scala::Opener', 'Box.scala::Opener::Key', 25],
      ['contains', 'Box.scala::Pair', 'Box.scala::<param>@28:24', 28],
      ['contains', 'Box.scala::Pair', 'Box.scala::<param>@28:16', 28],
      ['contains', 'Box.scala', 'Box.scala::Pair', 28],
      ['contains', 'Box.scala', 'Box.scala::Tools', 29],
      ['contains', 'Box.scala::Tools', 'Box.scala::Tools::size', 29],
      ['contains', 'Box.scala', 'Box.scala::Role', 31],
      ['contains', 'Box.scala::Role', 'Box.scala::Role::User', 32],
      ['contains', 'Box.scala::Role', 'Box.scala::Role::Admin', 32],
      ['contains', 'Box.scala::Role', 'Box.scala::Role::Guest', 33],
      ['contains', 'Box.scala::Role', 'Box.scala::Role::all', 34],
      ['contains', 'Box.scala', 'Box.scala::top', 37],
      ['contains', 'Box.scala', 'Box.scala::low', 38],
    ],
    references: [
      [
        'uses', 'Box.scala::scala.collection.mutable.{ListBuffer, Map => M}',
        'scala.collection.mutable.{ListBuffer, Map => M}', '2:0',
      ],
      ['uses', 'Box.scala::java.io._', 'java.io._', '3:0'],
      ['annotates', 'Box.scala::@deprecated', 'deprecated', '5:0'],
      ['extends', 'Box.scala::Box', 'Base', '6:78'],
      // The arguments of a base count as a base.
      ['extends', 'Box.scala::Box', '(side)', '6:85'],
      ['extends', 'Box.scala::Box', 'Opener', '6:97'],
      ['calls', 'Box.scala::Box::inner', 'build', '7:22'],
      ['calls', 'Box.scala::Box::inner', 'make', '7:28'],
      ['annotates', 'Box.scala::Box::@tailrec', 'tailrec', '11:2'],
      // A local definition gives its calls to `open`. `side` and `pending` are members of Box
      // and `done` is a parameter, so those three names are withheld.
      ['calls', 'Box.scala::Box::open@11:2', 'shut', '13:63'],
      ['calls', 'Box.scala::Box::open@11:2', 'new Hinge', '14:16'],
      ['calls', 'Box.scala::Box::open@11:2', 'grow', '15:4'],
      ['calls', 'Box.scala::Box::open@17:2', 'this.open', '17:21'],
      ['calls', 'Box.scala::Opener::close', 'shut', '24:22'],
      ['extends', 'Box.scala::Tools', 'Kit', '29:21'],
      ['calls', 'Box.scala::top', 'f', '37:23'],
      ['calls', 'Box.scala::top', 'g', '37:25'],
      ['calls', 'Box.scala::low', 'load', '38:10'],
    ],
  });
});

test('a call that is the whole body or value of a definition has a row', async () => {
  const file = await scala('def f() = g()\nval x = h()\nvar y = new Box()\ndef z() = i[Int]()');
  assert.deepEqual(file.calls(), ['g', 'h', 'new Box', 'i']);
});

test('an invariant type parameter has a row', async () => {
  const file = await scala('class Box[T]\ntrait Map[K <: Key, +V, F[_]]');
  assert.deepEqual(file.names('generic_param'), ['T', 'K', 'V', 'F']);
});
