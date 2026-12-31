const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, fixture, read } = require('../support.cjs');

test('test_py_function_declaration', async () => {
  const file = await extract('math.py', `
def add(a, b):
    return a + b

def helper():
    pass
`);
  assert.equal(file.all('function').length, 2);
  const add = file.node('add', 'function');
  assert.equal(add.visibility, 'public');
  assert.ok(add.signature.includes('add'));
  assert.ok(add.signature.includes('a, b'));
  assert.equal(file.node('helper', 'function').visibility, 'public');
});

test('test_py_async_function', async () => {
  const file = await extract('async_mod.py', `
async def fetch_data(url):
    pass
`);
  assert.deepEqual(file.all('function').map(node => [node.name, node.async]), [['fetch_data', true]]);
});

test('test_py_class_extraction', async () => {
  const file = await extract('classes.py', `
class MyClass:
    pass
`);
  assert.deepEqual(file.all('class').map(node => [node.name, node.visibility]), [['MyClass', 'public']]);
});

test('test_py_method_extraction', async () => {
  const file = await extract('dog.py', `
class Dog:
    def bark(self):
        print("Woof!")

    def fetch(self, item):
        return item
`);
  assert.equal(file.all('method').length, 2);
  assert.equal(file.node('bark', 'method').visibility, 'public');
  assert.equal(file.node('fetch', 'method').visibility, 'public');
});

test('test_py_decorator_extraction', async () => {
  const file = await extract('decorators.py', `
@staticmethod
def my_func():
    pass
`);
  assert.deepEqual(file.names('decorator'), ['staticmethod']);
  assert.deepEqual(file.pairs('annotates'), [['staticmethod', 'my_func']]);
});

test('test_py_decorator_with_args', async () => {
  const file = await extract('props.py', `
class MyClass:
    @property
    def name(self):
        return self._name

    @name.setter
    def name(self, value):
        self._name = value
`);
  assert.deepEqual(file.names('decorator'), ['property', 'name.setter']);
  assert.deepEqual(file.pairs('annotates'), [['property', 'name'], ['name.setter', 'name']]);
});

test('test_py_import_statement', async () => {
  const file = await extract('imports.py', `
import os
import sys
`);
  assert.deepEqual(file.names('use'), ['os', 'sys']);
});

test('test_py_from_import_statement', async () => {
  const file = await extract('imports.py', `
from os.path import join, exists
from collections import defaultdict
`);
  // One node for each imported name. Those of one line come in the order of their names.
  assert.deepEqual(file.names('use'), ['os.path.exists', 'os.path.join', 'collections.defaultdict']);
});

test('test_py_visibility_private_underscore', async () => {
  const file = await extract('vis.py', `
def _private_func():
    pass

def public_func():
    pass
`);
  assert.equal(file.node('_private_func', 'function').visibility, 'private');
  assert.equal(file.node('public_func', 'function').visibility, 'public');
});

test('test_py_visibility_dunder', async () => {
  const file = await extract('vis2.py', `
class MyClass:
    def __init__(self):
        pass

    def __mangled(self):
        pass

    def normal(self):
        pass
`);
  assert.equal(file.node('__init__', 'method').visibility, 'public', 'a dunder name is public');
  assert.equal(file.node('__mangled', 'method').visibility, 'private', 'a mangled name is private');
  assert.equal(file.node('normal', 'method').visibility, 'public');
});

test('test_py_module_level_constants', async () => {
  const file = await extract('consts.py', `
MAX_SIZE = 1024
MIN_VALUE = 0
some_var = "hello"
`);
  // Only an uppercase name is a constant.
  assert.deepEqual(file.names('const'), ['MAX_SIZE', 'MIN_VALUE']);
});

test('test_py_call_site_tracking', async () => {
  const file = await extract('main.py', `
def main():
    print("hello")
    some_func(42)
`);
  assert.deepEqual(file.calls(), ['print', 'some_func']);
});

test('test_py_nested_class', async () => {
  const file = await extract('nested.py', `
class Outer:
    class Inner:
        def method(self):
            pass
`);
  assert.deepEqual(file.names('class'), ['Outer', 'Inner']);
});

test('test_py_contains_edges', async () => {
  const file = await extract('edges.py', `
class Dog:
    def bark(self):
        pass

def standalone():
    pass
`);
  assert.deepEqual(file.pairs('contains'), [['edges.py', 'Dog'], ['Dog', 'bark'], ['edges.py', 'standalone']]);
});

test('test_py_class_inheritance', async () => {
  const file = await extract('inherit.py', `
class Animal:
    pass

class Dog(Animal):
    pass
`);
  assert.deepEqual(file.refs('extends'), ['Animal']);
});

test('test_py_class_multiple_inheritance', async () => {
  const file = await extract('multi.py', `
class Mixin:
    pass

class Base:
    pass

class Child(Base, Mixin):
    pass
`);
  assert.deepEqual(file.refs('extends'), ['Base', 'Mixin']);
});

test('test_py_qualified_names', async () => {
  const file = await extract('pkg/module.py', `
class MyClass:
    def method(self):
        pass
`);
  assert.deepEqual(file.all('method').map(node => node.qualifiedName), ['pkg/module.py::MyClass::method']);
});

test('test_py_async_method', async () => {
  const file = await extract('server.py', `
class Server:
    async def handle_request(self, request):
        pass
`);
  assert.deepEqual(file.all('method').map(node => node.async), [true]);
});

test('test_py_calls_inside_nested_defs_and_lambdas_belong_to_the_enclosing_function', async () => {
  const file = await extract('traced.py', `
def traced(fn):
    def wrapper(*args):
        record(fn)
        return fn(*args)
    return sorted([wrapper], key=lambda item: rank(item))
`);
  // `fn(*args)` calls the parameter, so it names no function.
  assert.deepEqual(file.calls(file.node('traced')), ['record', 'sorted', 'rank']);
});

test('test_py_module_class_and_decorator_calls_have_owners', async () => {
  const file = await extract('app.py', `import logging

logger = logging.getLogger(__name__)
MAX_ROWS = compute_limit()

@app.route("/")
def index():
    return render()

class Config(Base, metaclass=registry()):
    rows = field(default_factory=list)

    @cached(ttl=5)
    def load(self, timeout=default_timeout()):
        return read(timeout)

if __name__ == "__main__":
    main()
`);
  assert.deepEqual(file.callsByOwner(), [
    ['init_block', '<module>', 2, ['logging.getLogger']],
    ['const', 'MAX_ROWS', 3, ['compute_limit']],
    ['function', 'index', 6, ['app.route', 'render']],
    ['class', 'Config', 9, ['registry', 'field']],
    ['method', 'load', 13, ['cached', 'default_timeout', 'read']],
    ['init_block', '<module>', 16, ['main']],
  ]);
});

test('imported_calls_respect_callable_bindings_and_default_scope', async () => {
  const file = await extract('bindings.py', `from dep import callback
import dep as ns
def direct():
    return callback()
def param(callback):
    return callback()
def local():
    callback = lambda: 1
    return callback()
def namespace(ns):
    return ns.callback()
def defaults(callback=callback()):
    return callback()
def decorated():
    @wrap
    def callback():
        pass
    return callback()
`);
  const counts = ['direct', 'param', 'local', 'namespace', 'defaults', 'decorated']
    .map(name => [name, file.calls(file.node(name)).length]);
  assert.deepEqual(counts, [['direct', 1], ['param', 0], ['local', 0], ['namespace', 0], ['defaults', 1], ['decorated', 0]]);
});

test('python_parameters_shadow_module_imports_in_calls', async () => {
  const file = await extract('sample.py', `import dep as ns
from utils import helper as h
if enabled: import plugin as p
def changed(ns, h, p): return ns.new(), h.get(), p.run(), visible()
`);
  assert.deepEqual(file.callsByOwner(), [['function', 'changed', 3, ['visible']]]);
});

test('local_python_imports_do_not_hide_calls_in_sibling_functions', async () => {
  const file = await extract('example.py', `def helper(): import dep as p
class C: import pkg as q
def f(p, q): return p.run(), q.get()
`);
  assert.equal(file.imports.length, 2);
  assert.deepEqual(file.callsByOwner(), [['function', 'f', 2, ['p.run', 'q.get']]]);
});

test('Python relative and mixed imports retain every original path', async () => {
  const file = await extract('pkg/consumer.py', `from .a import b
from . import c
from .. import d as renamed
from m import (first, second as alias, third)
`);
  const paths = ['..d', '.a.b', '.c', 'm.first', 'm.second', 'm.third'];
  assert.deepEqual(file.names('use').sort(), paths);
  assert.deepEqual(file.refs('uses').sort(), paths);
});

test('Python local classes own their methods and receiver calls', async () => {
  const file = await extract('local.py', `class Outer:
    def outer(self):
        before()
        class Local:
            def method(self): self.work()
            def work(self): render()
        after()
if enabled:
    class Conditional:
        def method(self): self.load()
    launch()
`);
  const local = file.node('Local', 'class');
  assert.equal(local.qualifiedName, 'local.py::Outer::outer::Local');
  assert.deepEqual(file.members('outer'), ['Local']);
  assert.deepEqual(file.members('Local'), ['method', 'work']);
  assert.deepEqual(file.callsByOwner(), [
    ['method', 'outer', 1, ['before', 'after']],
    ['method', 'method', 4, ['Outer::outer::Local::work']],
    ['method', 'work', 5, ['render']],
    ['init_block', '<module>', 7, ['launch']],
    ['method', 'method', 9, ['Conditional::load']],
  ]);
});

test('Python instance decorators retain self qualification', async () => {
  const file = await extract('decorated.py', `def same(fn): return fn
class Box:
    @same
    def wrapped(self): self.work()
    @property
    def value(self: Box): return self.work()
    @staticmethod
    def static(self): self.work()
    @classmethod
    def factory(self): self.work()
`);
  for (const name of ['wrapped', 'value']) {
    assert.deepEqual(file.calls(file.node(name, 'method')), ['Box::work']);
  }
  for (const name of ['static', 'factory']) {
    assert.deepEqual(file.calls(file.node(name, 'method')), ['self.work']);
  }
});

test('test_fixture_python', async () => {
  const file = await fixture('sample.py');
  assert.deepEqual(file.names('file'), ['sample.py']);
  assert.deepEqual(file.names('use'), ['os', 'pathlib.Path', 'typing.List', 'typing.Optional']);
  file.node('MAX_CONNECTIONS', 'const');
  file.node('DEFAULT_TIMEOUT', 'const');
  // A signature keeps its type annotations.
  assert.equal(file.node('log', 'function').signature, 'def log(message: str) -> None');
  assert.deepEqual(file.names('decorator'), ['retry', 'property']);
  for (const name of ['Base', 'Connection', 'Pool']) file.node(name, 'class');
  assert.deepEqual(file.members('Base'), ['__init__', '__repr__', '_internal_method']);
  assert.deepEqual(file.members('Connection'), ['__init__', 'connect', 'disconnect', 'is_connected', 'Config']);
  assert.deepEqual(file.members('Pool'), ['__init__', 'acquire', 'release']);
  assert.equal(file.node('connect', 'method').async, true);
  assert.equal(file.node('_internal_method', 'method').visibility, 'private');
  assert.deepEqual(file.refs('extends'), ['Base', 'Connection']);
  // `retry` owns the calls of its nested `wrapper`, except `func(...)`, which calls its parameter.
  assert.deepEqual(file.calls(), [
    'print', 'range', 'super', 'super().__init__', 'log', 'super', 'super().__init__', 'self._connections.pop',
    'Connection', 'conn.connect', 'self._connections.append',
  ]);
});

/** A small header before a body of 600 KB, and a string of 200 KB on the line of its function. */
const HOT = `def hot_path(seed):
    """Hot fixture: tiny header, huge body."""
    acc = seed
${`    acc = (acc ^ 251) & 1023 # ${'x'.repeat(960)}\n`.repeat(640)}    return acc


def hot_inline(seed): return "${'x'.repeat(200_000)}"


class Marker:
    """Marker class after the hot function."""

    def tiny(self):
        return 1
`;

test('python_hot_walk_owns_only_signature_prefixes', async () => {
  const file = await extract('hot.py', HOT);
  assert.equal(file.node('hot_path', 'function').signature, 'def hot_path(seed)');
  assert.equal(file.node('hot_inline', 'function').signature, 'def hot_inline(seed)');
  assert.equal(file.node('Marker', 'class').signature, 'class Marker');
  assert.equal(file.node('tiny', 'method').signature, 'def tiny(self)');
  // The call walk took 891 KB for 640 statements. A copy of this source or of a body adds 200 to 830 KB.
  file.assertBorrowed(1_000_000);
});

test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit/kit.py', `import os, sys as system
from pathlib import Path, PurePath as Pure
from collections import deque, OrderedDict
from .base import *

LIMIT_2 = bound(3)
_ = lower = make()

@cached(ttl=scale(1))
async def grow(x, by=default()):
    """Grow."""
    def inner(y): return deep(y)
    fit = lambda n: n(rank(kept := n), by())
    return fit(kept(os.path.join(x)), y())

class Box(Base, mixin.Shape, metaclass=meta()):
    side = field()

    def __init__(self):
        self.grow(other.side())

    @property
    def area(self) -> int:
        return self.grow(1)

    @area.setter
    def area(self, side): pass

    class Inner:
        import json
        from .late import thing
        def __len__(self): return self.count()

    def _last(self): return self.grow(2)

    def late(self):
        self = walk()
        return self.grow(3)

if LIMIT_2:
    run(
        walk())
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit/kit.py', 'kit/kit.py', 'public', '0:0-41:0', null],
      ['use', 'kit/kit.py::sys', 'sys', 'private', '0:0-0:24', 'import os, sys as system'],
      ['use', 'kit/kit.py::os', 'os', 'private', '0:0-0:24', 'import os, sys as system'],
      ['use', 'kit/kit.py::pathlib.Path', 'pathlib.Path', 'private', '1:0-1:42',
        'from pathlib import Path, PurePath as Pure'],
      ['use', 'kit/kit.py::pathlib.PurePath', 'pathlib.PurePath', 'private', '1:0-1:42',
        'from pathlib import Path, PurePath as Pure'],
      ['use', 'kit/kit.py::collections.deque', 'collections.deque', 'private', '2:0-2:42',
        'from collections import deque, OrderedDict'],
      ['use', 'kit/kit.py::collections.OrderedDict', 'collections.OrderedDict', 'private', '2:0-2:42',
        'from collections import deque, OrderedDict'],
      ['use', 'kit/kit.py::.base.*', '.base.*', 'private', '3:0-3:19', 'from .base import *'],
      ['const', 'kit/kit.py::LIMIT_2', 'LIMIT_2', 'public', '5:0-5:18', 'LIMIT_2 = bound(3)'],
      // A module statement with calls is a block that owns them.
      ['init_block', 'kit/kit.py::<module>', '<module>', 'private', '6:0-6:18', '_ = lower = make()'],
      ['decorator', 'kit/kit.py::@cached', 'cached', 'private', '8:0-8:21', '@cached(ttl=scale(1))'],
      ['function', 'kit/kit.py::grow', 'grow', 'public', '9:0-13:42', 'async def grow(x, by=default())', { async: true }],
      ['class', 'kit/kit.py::Box', 'Box', 'public', '15:0-37:27', 'class Box(Base, mixin.Shape, metaclass=meta())'],
      ['method', 'kit/kit.py::Box::__init__', '__init__', 'public', '18:4-19:31', 'def __init__(self)'],
      ['decorator', 'kit/kit.py::Box::@property', 'property', 'private', '21:4-21:13', '@property'],
      ['method', 'kit/kit.py::Box::area', 'area', 'public', '22:4-23:27', 'def area(self) -> int'],
      ['decorator', 'kit/kit.py::Box::@area.setter', 'area.setter', 'private', '25:4-25:16', '@area.setter'],
      ['method', 'kit/kit.py::Box::area', 'area', 'public', '26:4-26:30', 'def area(self, side)'],
      ['class', 'kit/kit.py::Box::Inner', 'Inner', 'public', '28:4-31:46', 'class Inner'],
      ['use', 'kit/kit.py::Box::Inner::json', 'json', 'private', '29:8-29:19', 'import json'],
      ['use', 'kit/kit.py::Box::Inner::.late.thing', '.late.thing', 'private', '30:8-30:31', 'from .late import thing'],
      ['method', 'kit/kit.py::Box::Inner::__len__', '__len__', 'public', '31:8-31:46', 'def __len__(self)'],
      ['method', 'kit/kit.py::Box::_last', '_last', 'private', '33:4-33:40', 'def _last(self)'],
      ['method', 'kit/kit.py::Box::late', 'late', 'public', '35:4-37:27', 'def late(self)'],
      ['init_block', 'kit/kit.py::<module>', '<module>', 'private', '39:0-41:15', 'if LIMIT_2:'],
    ],
    edges: [
      ['contains', 'kit/kit.py', 'kit/kit.py::sys', 0],
      ['contains', 'kit/kit.py', 'kit/kit.py::os', 0],
      ['contains', 'kit/kit.py', 'kit/kit.py::pathlib.Path', 1],
      ['contains', 'kit/kit.py', 'kit/kit.py::pathlib.PurePath', 1],
      ['contains', 'kit/kit.py', 'kit/kit.py::collections.deque', 2],
      ['contains', 'kit/kit.py', 'kit/kit.py::collections.OrderedDict', 2],
      ['contains', 'kit/kit.py', 'kit/kit.py::.base.*', 3],
      ['contains', 'kit/kit.py', 'kit/kit.py::LIMIT_2', 5],
      ['contains', 'kit/kit.py', 'kit/kit.py::<module>@6:0', 6],
      ['annotates', 'kit/kit.py::@cached', 'kit/kit.py::grow', 8],
      ['contains', 'kit/kit.py', 'kit/kit.py::grow', 9],
      ['contains', 'kit/kit.py', 'kit/kit.py::Box', 15],
      ['contains', 'kit/kit.py::Box', 'kit/kit.py::Box::__init__', 18],
      ['annotates', 'kit/kit.py::Box::@property', 'kit/kit.py::Box::area@22:4', 21],
      ['contains', 'kit/kit.py::Box', 'kit/kit.py::Box::area@22:4', 22],
      ['annotates', 'kit/kit.py::Box::@area.setter', 'kit/kit.py::Box::area@26:4', 25],
      ['contains', 'kit/kit.py::Box', 'kit/kit.py::Box::area@26:4', 26],
      ['contains', 'kit/kit.py::Box', 'kit/kit.py::Box::Inner', 28],
      ['contains', 'kit/kit.py::Box::Inner', 'kit/kit.py::Box::Inner::json', 29],
      ['contains', 'kit/kit.py::Box::Inner', 'kit/kit.py::Box::Inner::.late.thing', 30],
      ['contains', 'kit/kit.py::Box::Inner', 'kit/kit.py::Box::Inner::__len__', 31],
      ['contains', 'kit/kit.py::Box', 'kit/kit.py::Box::_last', 33],
      ['contains', 'kit/kit.py::Box', 'kit/kit.py::Box::late', 35],
      ['contains', 'kit/kit.py', 'kit/kit.py::<module>@39:0', 39],
    ],
    references: [
      ['uses', 'kit/kit.py::sys', 'sys', '0:0'],
      ['uses', 'kit/kit.py::os', 'os', '0:0'],
      ['uses', 'kit/kit.py::pathlib.Path', 'pathlib.Path', '1:0'],
      ['uses', 'kit/kit.py::pathlib.PurePath', 'pathlib.PurePath', '1:0'],
      ['uses', 'kit/kit.py::collections.deque', 'collections.deque', '2:0'],
      ['uses', 'kit/kit.py::collections.OrderedDict', 'collections.OrderedDict', '2:0'],
      ['uses', 'kit/kit.py::.base.*', '.base.*', '3:0'],
      ['calls', 'kit/kit.py::LIMIT_2', 'bound', '5:10'],
      ['calls', 'kit/kit.py::<module>@6:0', 'make', '6:12'],
      ['calls', 'kit/kit.py::grow', 'cached', '8:1'],
      ['calls', 'kit/kit.py::grow', 'scale', '8:12'],
      ['calls', 'kit/kit.py::grow', 'default', '9:21'],
      // A nested function gives its calls to `grow`. Calls of `fit`, `n` and `by` name bound values,
      // while `y` and `kept` are bound only inside.
      ['calls', 'kit/kit.py::grow', 'deep', '11:25'],
      ['calls', 'kit/kit.py::grow', 'rank', '12:22'],
      ['calls', 'kit/kit.py::grow', 'kept', '13:15'],
      ['calls', 'kit/kit.py::grow', 'os.path.join', '13:20'],
      ['calls', 'kit/kit.py::grow', 'y', '13:38'],
      ['extends', 'kit/kit.py::Box', 'Base', '15:10'],
      ['extends', 'kit/kit.py::Box', 'mixin.Shape', '15:16'],
      ['calls', 'kit/kit.py::Box', 'meta', '15:39'],
      ['calls', 'kit/kit.py::Box', 'field', '16:11'],
      ['calls', 'kit/kit.py::Box::__init__', 'Box::grow', '19:13'],
      ['calls', 'kit/kit.py::Box::__init__', 'other.side', '19:18'],
      ['calls', 'kit/kit.py::Box::area@22:4', 'Box::grow', '23:20'],
      ['uses', 'kit/kit.py::Box::Inner::json', 'json', '29:8'],
      ['uses', 'kit/kit.py::Box::Inner::.late.thing', '.late.thing', '30:8'],
      ['calls', 'kit/kit.py::Box::Inner::__len__', 'Box::Inner::count', '31:39'],
      ['calls', 'kit/kit.py::Box::_last', 'Box::grow', '33:33'],
      ['calls', 'kit/kit.py::Box::late', 'walk', '36:15'],
      ['calls', 'kit/kit.py::Box::late', 'self.grow', '37:15'],
      ['calls', 'kit/kit.py::<module>@39:0', 'run', '40:4'],
      ['calls', 'kit/kit.py::<module>@39:0', 'walk', '41:8'],
    ],
    imports: [
      ['os', '*', 'os', 'value', '7-9', '0:7'],
      ['sys', '*', 'system', 'value', '11-24', '0:11'],
      // Import evidence has every name.
      ['pathlib', 'Path', 'Path', 'value', '45-49', '1:20'],
      ['pathlib', 'PurePath', 'Pure', 'value', '51-67', '1:26'],
      ['collections', 'deque', 'deque', 'value', '92-97', '2:24'],
      ['collections', 'OrderedDict', 'OrderedDict', 'value', '99-110', '2:31'],
      ['.base', '*', null, 'value', '111-130', '3:0', { relative: true, glob: true }],
      ['json', '*', 'json', 'value', '640-644', '29:15'],
      ['.late', 'thing', 'thing', 'value', '671-676', '30:26', { relative: true }],
    ],
  });
});
