const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, fixture, readsInPlace } = require('../support.cjs');

const dart = source => extract('test.dart', source);

test('test_fixture_dart', async () => {
  const file = await fixture('sample.dart');
  assert.deepEqual(file.names('library'), ['sample']);
  assert.deepEqual(file.names('use'), ['dart:async', 'dart:convert']);
  assert.deepEqual(file.names('enum'), ['LogLevel']);
  // An abstract class is an interface.
  assert.deepEqual(file.names('interface'), ['Serializable']);
  assert.deepEqual(file.names('mixin'), ['Timestamped']);
  assert.deepEqual(file.names('class'), ['User']);
  assert.deepEqual(file.names('extension'), ['StringUtils']);
  assert.deepEqual(file.names('method'), [
    'toJson', 'toJsonString', 'createdAt', 'updatedAt', 'age', 'toJson', 'fetchProfile', '_isValid', '_logAction',
    'toSlug', 'isBlank',
  ]);
  assert.deepEqual(file.names('constructor'), ['User', 'User.guest']);
  // Names with an underscore are private to the library.
  assert.deepEqual(file.nodes.filter(node => node.visibility === 'private' && node.name.startsWith('_')).map(node => node.name),
    ['_email', '_isValid', '_logAction']);
  assert.deepEqual(file.nodes.filter(node => node.async).map(node => node.name), ['fetchProfile', 'processUsers']);
  assert.deepEqual(file.names('type_alias'), ['JsonMap', 'Callback']);
  assert.deepEqual(file.members('StringUtils'), ['toSlug', 'isBlank']);
});

test('test_dart_library_declaration', async () => {
  const file = await dart('library my_lib;\n\nvoid main() {}');
  assert.deepEqual(file.names('library'), ['my_lib']);
});

test('test_dart_import_extraction', async () => {
  const file = await dart("import 'dart:core';\nimport 'package:flutter/material.dart';");
  assert.deepEqual(file.names('use'), ['dart:core', 'package:flutter/material.dart']);
});

test('test_dart_export_extraction', async () => {
  const file = await dart("export 'src/my_lib.dart';");
  assert.deepEqual(file.names('use'), ['src/my_lib.dart']);
});

test('test_dart_function_extraction', async () => {
  const file = await dart("void greet(String name) {\n  print('Hello $name');\n}");
  assert.deepEqual(file.all('function').map(node => [node.name, node.visibility]), [['greet', 'public']]);
});

test('test_dart_class_extraction', async () => {
  const file = await dart("class MyClass {\n  String name;\n  void hello() {\n    print('hi');\n  }\n}");
  assert.deepEqual(file.names('class'), ['MyClass']);
});

test('test_dart_abstract_class', async () => {
  const file = await dart('abstract class Animal {\n  void speak();\n}');
  assert.deepEqual(file.names('interface'), ['Animal']);
});

test('test_dart_extension_extraction', async () => {
  const file = await dart('extension StringHelper on String {\n  bool get isBlank => trim().isEmpty;\n}');
  assert.deepEqual(file.names('extension'), ['StringHelper']);
});

test('test_dart_enum_extraction', async () => {
  const file = await dart('enum Color {\n  red,\n  green,\n  blue,\n}');
  assert.deepEqual(file.names('enum'), ['Color']);
  assert.deepEqual(file.names('enum_variant'), ['red', 'green', 'blue']);
});

test('test_dart_method_inside_class', async () => {
  const file = await dart("class Foo {\n  void bar() {\n    print('bar');\n  }\n}");
  assert.deepEqual(file.names('method'), ['bar']);
});

test('test_dart_constructor_extraction', async () => {
  const file = await dart('class Greeter {\n  String name;\n  Greeter(this.name);\n}');
  assert.deepEqual(file.names('constructor'), ['Greeter']);
});

test('test_dart_typedef_extraction', async () => {
  const file = await dart('typedef IntList = List<int>;');
  assert.deepEqual(file.names('type_alias'), ['IntList']);
});

test('test_dart_visibility_private', async () => {
  const file = await dart('void _privateFunc() {}');
  assert.deepEqual(file.all('function').map(node => [node.name, node.visibility]), [['_privateFunc', 'private']]);
});

test('test_dart_async_function_detection', async () => {
  const file = await dart('Future<void> fetchData() async {\n  await Future.delayed(Duration(seconds: 1));\n}');
  assert.deepEqual(file.all('function').map(node => [node.name, node.async]), [['fetchData', true]]);
});

test('test_dart_call_site_tracking', async () => {
  const file = await dart("void main() {\n  print('hello');\n  greet('world');\n}");
  assert.deepEqual(file.calls(), ['print', 'greet']);
});

test('test_dart_contains_edges', async () => {
  const file = await dart('class Foo {\n  void bar() {}\n}');
  assert.deepEqual(file.pairs('contains'), [['test.dart', 'Foo'], ['Foo', 'bar']]);
});

test('test_dart_mixin_with_methods', async () => {
  const file = await dart('mixin Logging {\n  void log(String msg) {\n    print(msg);\n  }\n}');
  assert.deepEqual(file.names('mixin'), ['Logging']);
  assert.deepEqual(file.names('method'), ['log']);
});

test('test_dart_private_field_visibility', async () => {
  const file = await dart('class Foo {\n  int _count = 0;\n}');
  assert.deepEqual(file.all('field').map(node => [node.name, node.visibility]), [['_count', 'private']]);
});

test('test_dart_qualified_names', async () => {
  const file = await dart('class MyClass {\n  void myMethod() {}\n}');
  assert.deepEqual(file.all('method').map(node => node.qualifiedName), ['test.dart::MyClass::myMethod']);
});

test('test_dart_no_errors_complex_code', async () => {
  const file = await dart(`
library my_app;

import 'dart:async';
import 'package:flutter/material.dart';

/// The main application class.
class MyApp extends StatelessWidget {
  final String title;

  const MyApp({required this.title});

  @override
  Widget build(BuildContext context) {
    return Container();
  }
}

abstract class Repository {
  Future<List<String>> getAll();
}

mixin Cacheable {
  final Map<String, dynamic> _cache = {};

  void cacheItem(String key, dynamic value) {
    _cache[key] = value;
  }
}

extension DateTimeHelper on DateTime {
  bool get isWeekend => weekday == 6 || weekday == 7;
}

enum Status {
  pending,
  active,
  completed,
}

typedef Callback = void Function(String);

Future<void> main() async {
  runApp(MyApp(title: 'Hello'));
}
`);
  assert.equal(file.lost, null);
  assert.deepEqual(file.members('test.dart').map(name => [file.node(name).kind, name]), [
    ['library', 'my_app'], ['use', 'dart:async'], ['use', 'package:flutter/material.dart'], ['class', 'MyApp'],
    ['interface', 'Repository'], ['mixin', 'Cacheable'], ['extension', 'DateTimeHelper'], ['enum', 'Status'],
    ['type_alias', 'Callback'], ['function', 'main'],
  ]);
  assert.deepEqual(file.names('file'), ['test.dart']);
});

test('test_dart_annotation_extraction', async () => {
  const file = await dart(`
@deprecated
class OldWidget {
  @override
  String toString() {
    return 'OldWidget';
  }
}
`);
  assert.deepEqual(file.names('annotation_usage'), ['deprecated', 'override']);
  assert.deepEqual(file.pairs('annotates'), [['deprecated', 'OldWidget'], ['override', 'toString']]);
  assert.deepEqual(file.refs('annotates'), ['deprecated', 'override']);
});

test('test_dart_calls_inside_closures_and_local_functions_belong_to_the_enclosing_function', async () => {
  const file = await dart(`
void run(List<String> items) {
  each(items, (item) {
    handle(item);
  });
  void local() {
    work();
  }
  local();
}
`);
  assert.deepEqual(file.names('function'), ['run']);
  assert.deepEqual(file.calls(file.node('run')), ['each', 'handle', 'work', 'local']);
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', () =>
  readsInPlace('region.dart', 'void tiny() {}\n', line =>
    ['function', 'region.dart::tiny', 'tiny', 'public', `${line}:0-${line}:14`, 'void tiny()']));

test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit.dart', `library kit.box;

import 'dart:math' as math;
export "src/shape.dart";

/// Opens a box.
@sealed
abstract class Opener {
  void open();
}

@Deprecated('use Crate')
class Box extends Base with Lid implements Opener {
  final int width, _depth;
  static const limit = 8;
  late String label = make();

  const Box(this.width, this._depth);
  Box.empty() : this(0, 0);
  factory Box.of(int side) => Box(side, side);

  @override
  // Lifts the lid.
  void open() {
    lid.lift(width);
    items.forEach((item) => check(item));
    void inner() { hidden(); }
  }

  Future<int> _grow(int by) async => by + scale(width);
  int get area => multiply(width);
  set area(int value) { width = value; }
  bool operator ==(Object other) => same(other);
}

mixin Lid on Base {
  void lift() {}
}

extension Sides on Box {
  int half() => width ~/ 2;
}

extension on Box {
  int third() => width ~/ 3;
}

@immutable
enum Side { left, right }

typedef Check = bool Function(Box);
typedef void _Notify(int code);

external int _count(List<Box> boxes);

var opened = 0;
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit.dart', 'kit.dart', 'public', '0:0-55:0', null],
      ['library', 'kit.dart::kit.box', 'kit.box', 'public', '0:0-0:16', 'library kit.box;'],
      ['use', 'kit.dart::dart:math', 'dart:math', 'private', '2:0-2:27', "import 'dart:math' as math;"],
      ['use', 'kit.dart::src/shape.dart', 'src/shape.dart', 'private', '3:0-3:24', 'export "src/shape.dart";'],
      // An abstract class is an interface. A type below an annotation is shown with it.
      ['interface', 'kit.dart::Opener', 'Opener', 'public', '6:0-9:1', '@sealed\nabstract class Opener'],
      ['annotation_usage', 'kit.dart::@sealed', 'sealed', 'private', '6:0-6:7', '@sealed'],
      ['method', 'kit.dart::Opener::open', 'open', 'public', '8:2-8:13', 'void open()'],
      ['class', 'kit.dart::Box', 'Box', 'public', '11:0-33:1', "@Deprecated('use Crate')\nclass Box extends Base with Lid implements Opener"],
      ['annotation_usage', 'kit.dart::@Deprecated', 'Deprecated', 'private', '11:0-11:24', "@Deprecated('use Crate')"],
      // Fields of one line come by name.
      ['field', 'kit.dart::Box::_depth', '_depth', 'private', '13:2-13:26', 'final int width, _depth'],
      ['field', 'kit.dart::Box::width', 'width', 'public', '13:2-13:26', 'final int width, _depth'],
      ['field', 'kit.dart::Box::limit', 'limit', 'public', '14:2-14:25', 'static const limit = 8'],
      ['field', 'kit.dart::Box::label', 'label', 'public', '15:2-15:29', 'late String label = make()'],
      ['constructor', 'kit.dart::Box::Box', 'Box', 'public', '17:2-17:37', 'const Box(this.width, this._depth)'],
      ['constructor', 'kit.dart::Box::Box.empty', 'Box.empty', 'public', '18:2-18:27', 'Box.empty() : this(0, 0)'],
      // A factory is shown without its body.
      ['constructor', 'kit.dart::Box::Box.of', 'Box.of', 'public', '19:2-19:26', 'factory Box.of(int side)'],
      ['annotation_usage', 'kit.dart::Box::@override', 'override', 'private', '21:2-21:11', '@override'],
      ['method', 'kit.dart::Box::open', 'open', 'public', '23:2-27:3', 'void open()'],
      ['method', 'kit.dart::Box::_grow', '_grow', 'private', '29:2-29:55', 'Future<int> _grow(int by)', { async: true }],
      ['method', 'kit.dart::Box::area', 'area', 'public', '30:2-30:14', 'int get area'],
      ['method', 'kit.dart::Box::area', 'area', 'public', '31:2-31:21', 'set area(int value)'],
      ['method', 'kit.dart::Box::operator ==', 'operator ==', 'public', '32:2-32:32', 'bool operator ==(Object other)'],
      ['mixin', 'kit.dart::Lid', 'Lid', 'public', '35:0-37:1', 'mixin Lid on Base'],
      ['method', 'kit.dart::Lid::lift', 'lift', 'public', '36:2-36:16', 'void lift()'],
      ['extension', 'kit.dart::Sides', 'Sides', 'public', '39:0-41:1', 'extension Sides on Box'],
      ['method', 'kit.dart::Sides::half', 'half', 'public', '40:2-40:27', 'int half()'],
      // An extension without a name.
      ['extension', 'kit.dart::<anonymous>', '<anonymous>', 'public', '43:0-45:1', 'extension on Box'],
      ['method', 'kit.dart::<anonymous>::third', 'third', 'public', '44:2-44:28', 'int third()'],
      ['enum', 'kit.dart::Side', 'Side', 'public', '47:0-48:25', '@immutable\nenum Side'],
      ['annotation_usage', 'kit.dart::@immutable', 'immutable', 'private', '47:0-47:10', '@immutable'],
      ['enum_variant', 'kit.dart::Side::left', 'left', 'public', '48:12-48:16', 'left'],
      ['enum_variant', 'kit.dart::Side::right', 'right', 'public', '48:18-48:23', 'right'],
      ['type_alias', 'kit.dart::Check', 'Check', 'public', '50:0-50:35', 'typedef Check = bool Function(Box);'],
      ['type_alias', 'kit.dart::_Notify', '_Notify', 'private', '51:0-51:31', 'typedef void _Notify(int code);'],
      // The top-level variable below it has no row.
      ['function', 'kit.dart::_count', '_count', 'private', '53:9-53:36', 'int _count(List<Box> boxes)'],
    ],
    edges: [
      ['contains', 'kit.dart', 'kit.dart::kit.box', 0],
      ['contains', 'kit.dart', 'kit.dart::dart:math', 2],
      ['contains', 'kit.dart', 'kit.dart::src/shape.dart', 3],
      ['annotates', 'kit.dart::@sealed', 'kit.dart::Opener', 6],
      ['contains', 'kit.dart', 'kit.dart::Opener', 6],
      ['contains', 'kit.dart::Opener', 'kit.dart::Opener::open', 8],
      ['annotates', 'kit.dart::@Deprecated', 'kit.dart::Box', 11],
      ['contains', 'kit.dart', 'kit.dart::Box', 11],
      ['contains', 'kit.dart::Box', 'kit.dart::Box::_depth', 13],
      ['contains', 'kit.dart::Box', 'kit.dart::Box::width', 13],
      ['contains', 'kit.dart::Box', 'kit.dart::Box::limit', 14],
      ['contains', 'kit.dart::Box', 'kit.dart::Box::label', 15],
      ['contains', 'kit.dart::Box', 'kit.dart::Box::Box', 17],
      ['contains', 'kit.dart::Box', 'kit.dart::Box::Box.empty', 18],
      ['contains', 'kit.dart::Box', 'kit.dart::Box::Box.of', 19],
      ['annotates', 'kit.dart::Box::@override', 'kit.dart::Box::open', 21],
      ['contains', 'kit.dart::Box', 'kit.dart::Box::open', 23],
      ['contains', 'kit.dart::Box', 'kit.dart::Box::_grow', 29],
      ['contains', 'kit.dart::Box', 'kit.dart::Box::area@30:2', 30],
      ['contains', 'kit.dart::Box', 'kit.dart::Box::area@31:2', 31],
      ['contains', 'kit.dart::Box', 'kit.dart::Box::operator ==', 32],
      ['contains', 'kit.dart', 'kit.dart::Lid', 35],
      ['contains', 'kit.dart::Lid', 'kit.dart::Lid::lift', 36],
      ['contains', 'kit.dart', 'kit.dart::Sides', 39],
      ['contains', 'kit.dart::Sides', 'kit.dart::Sides::half', 40],
      ['contains', 'kit.dart', 'kit.dart::<anonymous>', 43],
      ['contains', 'kit.dart::<anonymous>', 'kit.dart::<anonymous>::third', 44],
      ['annotates', 'kit.dart::@immutable', 'kit.dart::Side', 47],
      ['contains', 'kit.dart', 'kit.dart::Side', 47],
      ['contains', 'kit.dart::Side', 'kit.dart::Side::right', 48],
      ['contains', 'kit.dart::Side', 'kit.dart::Side::left', 48],
      ['contains', 'kit.dart', 'kit.dart::Check', 50],
      ['contains', 'kit.dart', 'kit.dart::_Notify', 51],
      ['contains', 'kit.dart', 'kit.dart::_count', 53],
    ],
    references: [
      ['uses', 'kit.dart::dart:math', 'dart:math', '2:0'],
      ['uses', 'kit.dart::src/shape.dart', 'src/shape.dart', '3:0'],
      ['annotates', 'kit.dart::@sealed', 'sealed', '6:0'],
      ['annotates', 'kit.dart::@Deprecated', 'Deprecated', '11:0'],
      // Mixins and interfaces are not kept.
      ['extends', 'kit.dart::Box', 'Base', '12:10'],
      ['annotates', 'kit.dart::Box::@override', 'override', '21:2'],
      // The calls `lid.lift` and `items.forEach` are lost, and so are those of accessors and operators.
      ['calls', 'kit.dart::Box::open', 'check', '25:28'],
      ['calls', 'kit.dart::Box::open', 'hidden', '26:19'],
      ['calls', 'kit.dart::Box::_grow', 'scale', '29:42'],
      ['annotates', 'kit.dart::@immutable', 'immutable', '47:0'],
    ],
  });
});

test('dart_accessor_signature_keeps_an_arrow_in_a_comment', async () => {
  const file = await dart('abstract class Box { int get /* => */ x; }');
  assert.equal(file.node('x', 'method').signature, 'int get /* => */ x;');
});

test('dart_covariant_late_final_fields', async () => {
  const file = await dart('class C { covariant late final int x, _y; }');
  assert.deepEqual(file.all('field').map(node => [node.name, node.visibility]), [['x', 'public'], ['_y', 'private']]);
  assert.deepEqual(file.members('C'), ['x', '_y']);
});
