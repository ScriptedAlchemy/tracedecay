const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, fixture, readsInPlace } = require('../support.cjs');

test('test_fixture_swift', async () => {
  const file = await fixture('sample.swift');
  assert.deepEqual(file.names('file'), ['sample.swift']);
  assert.deepEqual(file.names('use'), ['Foundation', 'UIKit']);
  assert.deepEqual(file.names('const'), ['maxConnections']);
  assert.deepEqual(file.names('type_alias'), ['CompletionHandler']);
  assert.deepEqual(file.names('enum'), ['LogLevel']);
  assert.deepEqual(file.names('enum_variant'), ['debug', 'info', 'warning', 'error']);
  assert.deepEqual(file.names('interface'), ['Serializable']);
  assert.deepEqual(file.names('class'), ['Base', 'Connection']);
  assert.deepEqual(file.names('struct'), ['Point']);
  assert.deepEqual(file.names('extension'), ['String']);
  assert.deepEqual(file.names('constructor'), ['init', 'init']);
  assert.deepEqual(file.names('method'),
    ['toJson', 'toJsonString', 'description', 'validate', 'connect', 'disconnect', 'distance', 'toSlug']);
  assert.deepEqual(file.names('function'), ['processUsers']);
  assert.deepEqual(file.names('property'), ['name', 'port', 'connected', 'isConnected', 'x', 'y']);
  assert.deepEqual(file.refs('extends'), ['Base']);
  assert.deepEqual(file.calls(), [
    'type', 'assert', 'init', 'print', 'squareRoot', 'lowercased', 'replacingOccurrences', 'map', 'description',
  ]);
  assert.deepEqual(file.members('Connection'), ['port', 'connected', 'init', 'connect', 'disconnect', 'isConnected']);
  assert.deepEqual(file.nodes.filter(node => node.async).map(node => [node.kind, node.name]), [['method', 'connect']]);
  assert.deepEqual(file.nodes.filter(node => node.visibility === 'private').map(node => [node.kind, node.name]),
    [['method', 'validate'], ['property', 'connected']]);
});

test('test_swift_extract_imports', async () => {
  const file = await extract('sample.swift', 'import Foundation\nimport UIKit\n');
  assert.deepEqual(file.names('use'), ['Foundation', 'UIKit']);
});

test('test_swift_extract_class', async () => {
  const file = await extract('base.swift', `/// Base class.
class Base {
    let name: String

    init(name: String) {
        self.name = name
    }

    func description() -> String {
        return name
    }
}
`);
  assert.deepEqual(file.names('class'), ['Base']);
});

test('test_swift_class_inheritance', async () => {
  const file = await extract('conn.swift', 'class Base {}\nclass Connection: Base {}\n');
  assert.deepEqual(file.refs('extends'), ['Base']);
  assert.deepEqual(file.refs('extends', file.node('Connection')), ['Base']);
});

test('test_swift_function_vs_method', async () => {
  const file = await extract('funcs.swift', `func topLevel() {}

class Foo {
    func method() {}
}
`);
  assert.deepEqual(file.names('function'), ['topLevel']);
  assert.deepEqual(file.names('method'), ['method']);
});

test('test_swift_struct_with_fields_and_methods', async () => {
  const file = await extract('point.swift', `struct Point {
    let x: Double
    let y: Double

    func distance(to other: Point) -> Double {
        return 0.0
    }
}
`);
  assert.deepEqual(file.names('struct'), ['Point']);
  assert.deepEqual(file.names('property'), ['x', 'y']);
  assert.deepEqual(file.names('method'), ['distance']);
});

test('test_swift_enum_with_variants', async () => {
  const file = await extract('log.swift', `enum LogLevel {
    case debug
    case info
    case warning
    case error
}
`);
  assert.deepEqual(file.names('enum'), ['LogLevel']);
  assert.deepEqual(file.names('enum_variant'), ['debug', 'info', 'warning', 'error']);
});

test('test_swift_protocol_as_interface', async () => {
  const file = await extract('proto.swift', `/// Serializable protocol.
protocol Serializable {
    func toJson() -> [String: Any]
    func toJsonString() -> String
}
`);
  assert.deepEqual(file.names('interface'), ['Serializable']);
  assert.deepEqual(file.names('method'), ['toJson', 'toJsonString']);
});

test('test_swift_extension', async () => {
  const file = await extract('ext.swift', `extension String {
    func toSlug() -> String {
        return lowercased()
    }
}
`);
  assert.deepEqual(file.names('extension'), ['String']);
  assert.deepEqual(file.names('method'), ['toSlug']);
});

test('test_swift_constructor', async () => {
  const file = await extract('foo.swift', 'class Foo {\n    init(name: String) {}\n}\n');
  assert.deepEqual(file.names('constructor'), ['init']);
});

test('test_swift_call_sites', async () => {
  const file = await extract('main.swift', `func greet() {
    print("hello")
}

func main() {
    greet()
}
`);
  assert.deepEqual(file.callsByOwner(), [['function', 'greet', 0, ['print']], ['function', 'main', 4, ['greet']]]);
});

test('test_swift_contains_edges', async () => {
  const file = await extract('foo.swift', 'class Foo {\n    let bar: Int\n\n    func baz() {}\n}\n');
  assert.deepEqual(file.pairs('contains'), [['foo.swift', 'Foo'], ['Foo', 'bar'], ['Foo', 'baz']]);
});

test('test_swift_typealias', async () => {
  const file = await extract('alias.swift', 'typealias CompletionHandler = (Bool) -> Void\n');
  assert.deepEqual(file.names('type_alias'), ['CompletionHandler']);
});

test('test_swift_top_level_const', async () => {
  const file = await extract('const.swift', 'let maxConnections = 100\n');
  assert.deepEqual(file.names('const'), ['maxConnections']);
});

test('test_swift_visibility_private', async () => {
  const file = await extract('vis.swift', 'class Foo {\n    private func secret() {}\n    func public_method() {}\n}\n');
  assert.equal(file.node('secret').visibility, 'private');
  assert.equal(file.node('public_method').visibility, 'public');
});

test('test_swift_async_function', async () => {
  const file = await extract('async.swift', `class Conn {
    func connect() async throws {
        print("connecting")
    }
}
`);
  assert.equal(file.node('connect').async, true);
});

test('test_swift_annotation_extraction', async () => {
  const file = await extract('attrs.swift', `
@objc class MyController {
    @discardableResult
    func doWork() -> Bool {
        return true
    }

    @available(iOS 13, *)
    func newFeature() {
        print("new")
    }
}
`);
  const names = ['objc', 'discardableResult', 'available'];
  assert.deepEqual(file.names('annotation_usage'), names);
  assert.deepEqual(file.pairs('annotates'),
    [['objc', 'MyController'], ['discardableResult', 'doWork'], ['available', 'newFeature']]);
  assert.deepEqual(file.refs('annotates'), names);
});

// A local function has no row, so its calls belong to the declaration around it. A name that this
// declaration or a type around it binds is left out, because the file may have an unrelated function of that name.

test('swift_local_function_calls_belong_to_the_enclosing_function', async () => {
  const file = await extract('run.swift', `
func run(callback: () -> Void, items: Store) {
    func local(ready: () -> Void) {
        work()
        callback()
        ready()
        if let found = lookup() {
            found()
        }
        items.append(1)
    }
    local(ready: {})
    start()
}
`);
  assert.deepEqual(file.names('function'), ['run']);
  // `items.append` would keep only `append`, which proves no callee.
  assert.deepEqual(file.calls(file.node('run')), ['work', 'lookup', 'start']);
});

test('swift_local_function_keeps_calls_on_the_enclosing_self', async () => {
  const file = await extract('Page.swift', `
class Page {
    func open() {
        func retry() {
            self.refresh()
        }
        retry()
        self.retry()
    }
}
`);
  assert.deepEqual(file.names('method'), ['open']);
  assert.deepEqual(file.calls(file.node('open')), ['refresh', 'retry']);
});

test('swift_local_function_withholds_properties_of_the_enclosing_types', async () => {
  const file = await extract('Page.swift', `
class Page {
    let onOpen: () -> Void
    var onSave: () -> Void = {}

    func refresh() {}

    func open() {
        func retry() {
            onOpen()
            self.onSave()
            refresh()
            self.refresh()
        }
        retry()
    }
}
`);
  assert.deepEqual(file.names('method'), ['refresh', 'open']);
  assert.deepEqual(file.calls(file.node('open')), ['refresh', 'refresh']);
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', () =>
  readsInPlace('region.swift', 'func tiny() {}\n', line =>
    ['function', 'region.swift::tiny', 'tiny', 'public', `${line}:0-${line}:14`, 'func tiny() {}']));

test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit.swift', `import Foundation

typealias Check = (Box) -> Bool

@main
let limit = 8

protocol Opener {
    var width: Int { get }
    func open() -> Bool
}

@objc class Box: Base, Kit.Opener {
    @Published private var width: Int = make()
    internal let left, right: () -> Void

    init(width: Int) {
        self.width = scale(width)
    }

    // Opens the box.
    @discardableResult
    fileprivate func open() async -> Bool {
        lid.lift(width)
        func inner() {
            left()
            right()
            let shown = 1, (low, high) = pair
            shown()
            high()
            visit { [item] (one: Int) in one(); item(); free() }
            enum Local { case one; func skip() { never() } }
            Local()
            super.close()
        }
        width()
        return check(self)
    }

    class Lid {
        func lift() {}
    }
}

private struct Pair {
    let side: Side
}

enum Side {
    case left
    case right(Int), top
    func flip() {}
}

extension Box {
    func open() -> Int { return width / 2 }
}

public func grow(by: Int) {
    by.scaled().rounded()
}
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit.swift', 'kit.swift', 'public', '0:0-60:0', null],
      ['use', 'kit.swift::Foundation', 'Foundation', 'public', '0:0-0:17', 'import Foundation'],
      ['type_alias', 'kit.swift::Check', 'Check', 'public', '2:0-2:31', 'typealias Check = (Box) -> Bool'],
      // A declaration below an attribute is shown by the attribute's line.
      ['const', 'kit.swift::limit', 'limit', 'public', '4:0-5:13', '@main'],
      ['annotation_usage', 'kit.swift::@main', 'main', 'private', '4:0-4:5', '@main'],
      // The properties of a protocol have no rows.
      ['interface', 'kit.swift::Opener', 'Opener', 'public', '7:0-10:1', 'protocol Opener {'],
      ['method', 'kit.swift::Opener::open', 'open', 'public', '9:4-9:23', 'func open() -> Bool'],
      ['class', 'kit.swift::Box', 'Box', 'public', '12:0-42:1', '@objc class Box: Base, Kit.Opener {'],
      ['annotation_usage', 'kit.swift::@objc', 'objc', 'private', '12:0-12:5', '@objc'],
      ['property', 'kit.swift::Box::width', 'width', 'private', '13:4-13:46', '@Published private var width: Int = make()'],
      ['annotation_usage', 'kit.swift::Box::@Published', 'Published', 'private', '13:4-13:14', '@Published'],
      // Of several names in one line only the first has a row.
      ['property', 'kit.swift::Box::left', 'left', 'pub_crate', '14:4-14:40', 'internal let left, right: () -> Void'],
      ['constructor', 'kit.swift::Box::init', 'init', 'public', '16:4-18:5', 'init(width: Int) {'],
      ['method', 'kit.swift::Box::open', 'open', 'private', '21:4-37:5', '@discardableResult', { async: true }],
      ['annotation_usage', 'kit.swift::Box::@discardableResult', 'discardableResult', 'private', '21:4-21:22', '@discardableResult'],
      ['class', 'kit.swift::Box::Lid', 'Lid', 'public', '39:4-41:5', 'class Lid {'],
      ['method', 'kit.swift::Box::Lid::lift', 'lift', 'public', '40:8-40:22', 'func lift() {}'],
      // Types are always public.
      ['struct', 'kit.swift::Pair', 'Pair', 'public', '44:0-46:1', 'private struct Pair {'],
      ['property', 'kit.swift::Pair::side', 'side', 'public', '45:4-45:18', 'let side: Side'],
      ['enum', 'kit.swift::Side', 'Side', 'public', '48:0-52:1', 'enum Side {'],
      ['enum_variant', 'kit.swift::Side::left', 'left', 'public', '49:4-49:13', 'case left'],
      // Of several cases in one line only the first has a row.
      ['enum_variant', 'kit.swift::Side::right', 'right', 'public', '50:4-50:24', 'case right(Int), top'],
      ['method', 'kit.swift::Side::flip', 'flip', 'public', '51:4-51:18', 'func flip() {}'],
      ['extension', 'kit.swift::Box', 'Box', 'public', '54:0-56:1', 'extension Box {'],
      ['method', 'kit.swift::Box::open', 'open', 'public', '55:4-55:43', 'func open() -> Int { return width / 2 }'],
      ['function', 'kit.swift::grow', 'grow', 'public', '58:0-60:1', 'public func grow(by: Int) {'],
    ],
    edges: [
      ['contains', 'kit.swift', 'kit.swift::Foundation', 0],
      ['contains', 'kit.swift', 'kit.swift::Check', 2],
      ['annotates', 'kit.swift::@main', 'kit.swift::limit', 4],
      ['contains', 'kit.swift', 'kit.swift::limit', 4],
      ['contains', 'kit.swift', 'kit.swift::Opener', 7],
      ['contains', 'kit.swift::Opener', 'kit.swift::Opener::open', 9],
      ['annotates', 'kit.swift::@objc', 'kit.swift::Box@12:0', 12],
      ['contains', 'kit.swift', 'kit.swift::Box@12:0', 12],
      ['annotates', 'kit.swift::Box::@Published', 'kit.swift::Box::width', 13],
      ['contains', 'kit.swift::Box@12:0', 'kit.swift::Box::width', 13],
      ['contains', 'kit.swift::Box@12:0', 'kit.swift::Box::left', 14],
      ['contains', 'kit.swift::Box@12:0', 'kit.swift::Box::init', 16],
      ['annotates', 'kit.swift::Box::@discardableResult', 'kit.swift::Box::open@21:4', 21],
      ['contains', 'kit.swift::Box@12:0', 'kit.swift::Box::open@21:4', 21],
      ['contains', 'kit.swift::Box@12:0', 'kit.swift::Box::Lid', 39],
      ['contains', 'kit.swift::Box::Lid', 'kit.swift::Box::Lid::lift', 40],
      ['contains', 'kit.swift', 'kit.swift::Pair', 44],
      ['contains', 'kit.swift::Pair', 'kit.swift::Pair::side', 45],
      ['contains', 'kit.swift', 'kit.swift::Side', 48],
      ['contains', 'kit.swift::Side', 'kit.swift::Side::left', 49],
      ['contains', 'kit.swift::Side', 'kit.swift::Side::right', 50],
      ['contains', 'kit.swift::Side', 'kit.swift::Side::flip', 51],
      ['contains', 'kit.swift', 'kit.swift::Box@54:0', 54],
      ['contains', 'kit.swift::Box@54:0', 'kit.swift::Box::open@55:4', 55],
      ['contains', 'kit.swift', 'kit.swift::grow', 58],
    ],
    references: [
      ['annotates', 'kit.swift::@main', 'main', '4:0'],
      ['annotates', 'kit.swift::@objc', 'objc', '12:0'],
      ['extends', 'kit.swift::Box@12:0', 'Base', '12:17'],
      // A qualified base is named by its first part.
      ['extends', 'kit.swift::Box@12:0', 'Kit', '12:23'],
      ['annotates', 'kit.swift::Box::@Published', 'Published', '13:4'],
      // The initial value of a property has no calls.
      ['calls', 'kit.swift::Box::init', 'scale', '17:21'],
      ['annotates', 'kit.swift::Box::@discardableResult', 'discardableResult', '21:4'],
      ['calls', 'kit.swift::Box::open@21:4', 'lift', '23:11'],
      // Every other call of `inner` names something that is bound around it.
      ['calls', 'kit.swift::Box::open@21:4', 'visit', '30:12'],
      ['calls', 'kit.swift::Box::open@21:4', 'free', '30:56'],
      ['calls', 'kit.swift::Box::open@21:4', 'width', '35:8'],
      ['calls', 'kit.swift::Box::open@21:4', 'check', '36:15'],
      ['calls', 'kit.swift::grow', 'scaled', '59:6'],
      ['calls', 'kit.swift::grow', 'rounded', '59:15'],
    ],
  });
});

test('an extension of a nested type keeps its whole name', async () => {
  const file = await extract('nested.swift', 'extension Outer.Inner<Int> { func run() {} }\n');
  assert.deepEqual(file.names('extension'), ['Outer.Inner']);
  assert.deepEqual(file.members('Outer.Inner'), ['run']);
});

test('a qualified attribute is not named after its module', async () => {
  const file = await extract('marker.swift', '@Kit.Marker var size: Int\n');
  assert.deepEqual(file.names('annotation_usage'), ['Kit.Marker']);
  assert.deepEqual(file.pairs('annotates'), [['Kit.Marker', 'size']]);
});

test('each name of a tuple binding is a declaration', async () => {
  const file = await extract('tuple.swift', 'let (left, (mid, _)) = pair\nstruct Box { var (x, y) = point }\n');
  assert.deepEqual(file.names('const'), ['mid', 'left']);
  assert.deepEqual(file.names('property'), ['y', 'x']);
});

test('an enum and an extension keep their attributes', async () => {
  const file = await extract('side.swift', '@objc enum Side: Int { case left }\n@MainActor extension Side {}\n');
  assert.deepEqual(file.pairs('annotates'), [['objc', 'Side'], ['MainActor', 'Side']]);
});
