const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, fixture, padded } = require('../support.cjs');

test('test_fixture_zig', async () => {
  const file = await fixture('sample.zig');
  assert.deepEqual(file.names('file'), ['sample.zig']);
  assert.deepEqual(file.names('use'), ['std', 'std']);
  assert.deepEqual(file.names('const'), ['max_connections']);
  assert.deepEqual(file.names('enum'), ['LogLevel']);
  assert.deepEqual(file.names('enum_variant'), ['debug', 'info', 'warning', 'err']);
  assert.deepEqual(file.names('struct'), ['Point', 'Connection']);
  const members = owner => file.pairs('contains').filter(([name]) => name === owner).map(([, member]) => member);
  assert.deepEqual(members('Point'), ['x', 'y', 'distance', 'origin']);
  assert.deepEqual(members('Connection'),
    ['host', 'port', 'connected', 'init', 'connect', 'disconnect', 'isConnected']);
  assert.deepEqual(file.all('function').map(node => [node.name, node.visibility]),
    [['log', 'public'], ['processConnections', 'public'], ['point distance', 'private']]);
  assert.deepEqual(file.calls(),
    ['std.debug.print', 'std.debug.print', 'conn.connect', 'p1.distance', 'std.testing.expectEqual']);
});

test('test_zig_extract_imports', async () => {
  const file = await extract('sample.zig', 'const std = @import("std");\nconst mem = @import("std").mem;\n');
  // A member of an import is named by its module.
  assert.deepEqual(file.names('use'), ['std', 'std']);
});

test('test_zig_extract_enum', async () => {
  const file = await extract('log.zig', `/// Represents a log level.
const LogLevel = enum {
    debug,
    info,
    warning,
    err,
};
`);
  assert.deepEqual(file.names('enum'), ['LogLevel']);
  assert.deepEqual(file.names('enum_variant'), ['debug', 'info', 'warning', 'err']);
});

test('test_zig_function_vs_method', async () => {
  const file = await extract('funcs.zig', `pub fn topLevel() void {}

const Foo = struct {
    pub fn method(self: Foo) void {}
};
`);
  assert.deepEqual(file.names('function'), ['topLevel']);
  assert.deepEqual(file.names('method'), ['method']);
});

test('test_zig_const_extraction', async () => {
  const file = await extract('const.zig', `/// Maximum number of connections allowed.
const max_connections: u32 = 100;
`);
  assert.deepEqual(file.names('const'), ['max_connections']);
});

test('test_zig_visibility', async () => {
  const file = await extract('vis.zig', `const Foo = struct {
    pub fn publicMethod() void {}
    fn privateMethod() void {}
};

pub fn publicFn() void {}
fn privateFn() void {}
`);
  assert.deepEqual(file.all('method', 'function').map(node => [node.name, node.visibility]), [
    ['publicMethod', 'public'], ['privateMethod', 'private'], ['publicFn', 'public'], ['privateFn', 'private'],
  ]);
});

test('test_zig_test_declaration', async () => {
  const file = await extract('test.zig', `const std = @import("std");

test "point distance" {
    const x: u32 = 3;
    try std.testing.expectEqual(@as(u32, 3), x);
}
`);
  assert.deepEqual(file.all('function').map(node => [node.name, node.visibility]), [['point distance', 'private']]);
});

test('test_zig_call_sites', async () => {
  const file = await extract('main.zig', `const std = @import("std");

pub fn greet() void {
    std.debug.print("hello\\n", .{});
}

pub fn main() void {
    greet();
}
`);
  assert.deepEqual(file.callsByOwner(), [
    ['function', 'greet', 2, ['std.debug.print']], ['function', 'main', 6, ['greet']],
  ]);
});

test('test_zig_contains_edges', async () => {
  const file = await extract('foo.zig', `const Foo = struct {
    x: u32,

    pub fn bar(self: Foo) void {}
};
`);
  assert.deepEqual(file.pairs('contains'), [['foo.zig', 'Foo'], ['Foo', 'x'], ['Foo', 'bar']]);
});

test('test_zig_struct_with_multiple_methods', async () => {
  const file = await extract('conn.zig', `const Connection = struct {
    host: []const u8,
    port: u16,
    connected: bool,

    /// Creates a new connection.
    pub fn init(host: []const u8, port: u16) Connection {
        return .{
            .host = host,
            .port = port,
            .connected = false,
        };
    }

    /// Establishes the connection.
    pub fn connect(self: *Connection) !void {
        self.connected = true;
    }

    pub fn disconnect(self: *Connection) void {
        self.connected = false;
    }

    pub fn isConnected(self: Connection) bool {
        return self.connected;
    }
};
`);
  assert.deepEqual(file.names('struct'), ['Connection']);
  assert.deepEqual(file.names('field'), ['host', 'port', 'connected']);
  assert.deepEqual(file.names('method'), ['init', 'connect', 'disconnect', 'isConnected']);
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', async () => {
  const { source, lines } = padded(' ', 'pub fn tiny() void {}\n');
  const file = await extract('region.zig', source);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'region.zig', 'region.zig', 'public', `0:0-${lines}:0`, null],
      ['function', 'region.zig::tiny', 'tiny', 'public', `${lines}:0-${lines}:21`, 'pub fn tiny() void {}'],
    ],
    edges: [['contains', 'region.zig', 'region.zig::tiny', lines]],
  });
  file.assertBorrowed();
});

test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit.zig', `const std = @import("std");
const math = @import("std").math;

/// Bounds a box.
pub const limit: u8 = 8;
var count = compute(limit);

pub const Box = struct {
    width: u32,
    depth: u32 = 1,

    pub fn open(self: *Box) !void {
        try self.lid.lift(@intCast(self.width));
        const Lid = struct {
            fn hidden() void { skipped(); }
        };
    }

    fn grow(self: Box, by: u32) u32 {
        return scale(self.width, by);
    }
};

const Side = enum { left, right, fn flip() void {} };

const Shape = union(enum) { box: Box, none };

export fn area(box: Box) u32 {
    return box.width * box.depth;
}

test "a box opens" {
    try std.testing.expect(area(box) == 1);
}

test {
    _ = Box;
}
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit.zig', 'kit.zig', 'public', '0:0-37:0', null],
      ['use', 'kit.zig::std', 'std', 'private', '0:0-0:27', 'const std = @import("std");'],
      ['use', 'kit.zig::std', 'std', 'private', '1:0-1:33', 'const math = @import("std").math;'],
      // Every constant and variable is private, even with `pub`, and its calls are not kept.
      ['const', 'kit.zig::limit', 'limit', 'private', '4:0-4:24', 'pub const limit: u8 = 8;'],
      ['const', 'kit.zig::count', 'count', 'private', '5:0-5:27', 'var count = compute(limit);'],
      // Every struct and enum is public, even without `pub`.
      ['struct', 'kit.zig::Box', 'Box', 'public', '7:0-21:2', 'pub const Box = struct {'],
      ['field', 'kit.zig::Box::width', 'width', 'public', '8:4-8:14', 'width: u32'],
      ['field', 'kit.zig::Box::depth', 'depth', 'public', '9:4-9:18', 'depth: u32 = 1'],
      // The signature leaves out the brace that ends the line.
      ['method', 'kit.zig::Box::open', 'open', 'public', '11:4-16:5', 'pub fn open(self: *Box) !void'],
      ['method', 'kit.zig::Box::grow', 'grow', 'private', '18:4-20:5', 'fn grow(self: Box, by: u32) u32'],
      // A variant has no signature, and the functions of an enum have no rows.
      ['enum', 'kit.zig::Side', 'Side', 'public', '23:0-23:53', 'const Side = enum { left, right, fn flip() void {} };'],
      ['enum_variant', 'kit.zig::Side::left', 'left', 'public', '23:20-23:24', null],
      ['enum_variant', 'kit.zig::Side::right', 'right', 'public', '23:26-23:31', null],
      // A union is a constant without members.
      ['const', 'kit.zig::Shape', 'Shape', 'private', '25:0-25:45', 'const Shape = union(enum) { box: Box, none };'],
      // Only `pub` makes a function public.
      ['function', 'kit.zig::area', 'area', 'private', '27:0-29:1', 'export fn area(box: Box) u32'],
      ['function', 'kit.zig::test::a box opens', 'a box opens', 'private', '31:0-33:1', 'test "a box opens" {'],
      ['function', 'kit.zig::test::<anonymous test>', '<anonymous test>', 'private', '35:0-37:1', 'test {'],
    ],
    edges: [
      ['contains', 'kit.zig', 'kit.zig::std@0:0', 0],
      ['contains', 'kit.zig', 'kit.zig::std@1:0', 1],
      ['contains', 'kit.zig', 'kit.zig::limit', 4],
      ['contains', 'kit.zig', 'kit.zig::count', 5],
      ['contains', 'kit.zig', 'kit.zig::Box', 7],
      ['contains', 'kit.zig::Box', 'kit.zig::Box::width', 8],
      ['contains', 'kit.zig::Box', 'kit.zig::Box::depth', 9],
      ['contains', 'kit.zig::Box', 'kit.zig::Box::open', 11],
      ['contains', 'kit.zig::Box', 'kit.zig::Box::grow', 18],
      ['contains', 'kit.zig::Side', 'kit.zig::Side::left', 23],
      ['contains', 'kit.zig::Side', 'kit.zig::Side::right', 23],
      ['contains', 'kit.zig', 'kit.zig::Side', 23],
      ['contains', 'kit.zig', 'kit.zig::Shape', 25],
      ['contains', 'kit.zig', 'kit.zig::area', 27],
      ['contains', 'kit.zig', 'kit.zig::test::a box opens', 31],
      ['contains', 'kit.zig', 'kit.zig::test::<anonymous test>', 35],
    ],
    references: [
      // Builtins such as @intCast and the functions of a local type are no calls of `open`.
      ['calls', 'kit.zig::Box::open', 'self.lid.lift', '12:12'],
      ['calls', 'kit.zig::Box::grow', 'scale', '19:15'],
      ['calls', 'kit.zig::test::a box opens', 'std.testing.expect', '32:8'],
      ['calls', 'kit.zig::test::a box opens', 'area', '32:27'],
    ],
  });
});
