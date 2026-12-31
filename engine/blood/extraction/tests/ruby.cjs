const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, fixture, readsInPlace } = require('../support.cjs');

test('test_ruby_top_level_method', async () => {
  const file = await extract('greet.rb', `
def greet(name)
  "Hello #{name}"
end
`);
  assert.deepEqual(file.names('function', 'method'), ['greet']);
});

test('test_ruby_class_with_methods', async () => {
  const file = await extract('dog.rb', `
class Dog
  def initialize(name)
    @name = name
  end

  def bark
    "Woof!"
  end

  def self.species
    "Canis"
  end
end
`);
  assert.deepEqual(file.names('class'), ['Dog']);
  assert.deepEqual(file.names('method'), ['initialize', 'bark', 'species']);
  assert.deepEqual(file.pairs('contains'), [['dog.rb', 'Dog'], ['Dog', 'initialize'], ['Dog', 'bark'], ['Dog', 'species']]);
});

test('test_ruby_module', async () => {
  const file = await extract('utils.rb', `
module Utils
  def self.format(val)
    val.to_s
  end
end
`);
  assert.deepEqual(file.names('module'), ['Utils']);
});

test('test_ruby_class_inheritance', async () => {
  const file = await extract('animals.rb', `
class Animal
  def speak; end
end

class Cat < Animal
  def speak
    "Meow"
  end
end
`);
  assert.equal(file.all('class').length, 2);
  assert.deepEqual(file.refs('extends', file.node('Cat')), ['Animal']);
});

test('test_ruby_constants', async () => {
  const file = await extract('config.rb', `
module Config
  MAX_RETRIES = 3
  TIMEOUT = 30
end
`);
  assert.deepEqual(file.names('const'), ['MAX_RETRIES', 'TIMEOUT']);
});

test('test_ruby_nested_class', async () => {
  const file = await extract('nested.rb', `
class Outer
  class Inner
    def work; end
  end
end
`);
  assert.deepEqual(file.names('class'), ['Outer', 'Inner']);
});

test('Ruby retains operator names for instance and singleton methods', async () => {
  const file = await extract('operators.rb', `class Box
  def +(other) = combine(other)
  def self.[](index) = lookup(index)
end
`);
  assert.deepEqual(file.members('Box'), ['+', '[]']);
  assert.deepEqual(file.calls(file.node('+', 'method')), ['combine']);
  assert.deepEqual(file.calls(file.node('[]', 'method')), ['lookup']);
});

test('Ruby retains requires nested in a later argument', async () => {
  const file = await extract('nested.rb', "require 'a', require_relative('b')\n");
  assert.deepEqual(file.imports.map(row => row.module), ['a', './b']);
});

test('test_ruby_empty_source', async () => {
  const file = await extract('empty.rb', '');
  assert.deepEqual(file.names('file'), ['empty.rb']);
});

test('test_fixture_ruby', async () => {
  const file = await fixture('sample.rb');
  assert.deepEqual(file.names('file'), ['sample.rb']);
  file.node('Networking', 'module');
  file.node('MAX_CONNECTIONS', 'const');
  file.node('DEFAULT_TIMEOUT', 'const');
  for (const name of ['Base', 'Connection', 'Pool', 'Config']) file.node(name, 'class');
  // `log` is defined in a module, so it is a method of Networking.
  assert.deepEqual(file.members('Networking'), ['MAX_CONNECTIONS', 'DEFAULT_TIMEOUT', 'log', 'Base', 'Connection', 'Pool']);
  assert.deepEqual(file.members('Connection'), ['initialize', 'connect', 'disconnect', 'connected?', 'Config']);
  assert.deepEqual(file.members('Config'), ['initialize', 'valid?']);
  assert.deepEqual(file.refs('extends'), ['Base', 'Connection']);
  assert.deepEqual(file.calls(), [
    'puts', 'class', 'self.class.name', 'raise', 'super', 'log', 'super', '@connections.empty?', 'Connection.new',
    'conn.connect', '@connections.pop', '@connections.push',
  ]);
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', () =>
  readsInPlace('region.rb', 'def tiny; 1; end\n', line =>
    ['function', 'region.rb::tiny', 'tiny', 'public', `${line}:0-${line}:16`, 'def tiny; 1; end']));

test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit/kit.rb', `require 'json'
require_relative 'base'
require_relative '../more'
loader.require 'late'
require "a#{b}"
load 'other'
LIMIT = 3
lower = 4

module Kit
  class Box < Base
    SIDE = 1

    def initialize(side)
      super()
      self.grow
      items.each { |x| show(x) }
    end

    def self.make(by) = new(by)
    def ==(other); end
    private def hidden; end
  end

  class Box
    def grow; end
  end

  class Pile < Other::Base; end
end

def top(x)
  require 'lazy'
  Kit::Box.new(x).area
  def inner; deep(1); end
end

setup do
  LATE = 5
end
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit/kit.rb', 'kit/kit.rb', 'public', '0:0-39:0', null],
      ['const', 'kit/kit.rb::LIMIT', 'LIMIT', 'public', '6:0-6:9', 'LIMIT = 3'],
      ['module', 'kit/kit.rb::Kit', 'Kit', 'public', '9:0-29:3', 'module Kit'],
      ['class', 'kit/kit.rb::Kit::Box', 'Box', 'public', '10:2-22:5', 'class Box < Base'],
      ['const', 'kit/kit.rb::Kit::Box::SIDE', 'SIDE', 'public', '11:4-11:12', 'SIDE = 1'],
      ['method', 'kit/kit.rb::Kit::Box::initialize', 'initialize', 'public', '13:4-17:7', 'def initialize(side)'],
      ['method', 'kit/kit.rb::Kit::Box::make', 'make', 'public', '19:4-19:31', 'def self.make(by) = new(by)'],
      // A method after `private` has no node.
      ['method', 'kit/kit.rb::Kit::Box::==', '==', 'public', '20:4-20:22', 'def ==(other); end'],
      // A reopened class is a node of its own.
      ['class', 'kit/kit.rb::Kit::Box', 'Box', 'public', '24:2-26:5', 'class Box'],
      ['method', 'kit/kit.rb::Kit::Box::grow', 'grow', 'public', '25:4-25:17', 'def grow; end'],
      ['class', 'kit/kit.rb::Kit::Pile', 'Pile', 'public', '28:2-28:31', 'class Pile < Other::Base; end'],
      ['function', 'kit/kit.rb::top', 'top', 'public', '31:0-35:3', 'def top(x)'],
    ],
    edges: [
      ['contains', 'kit/kit.rb', 'kit/kit.rb::LIMIT', 6],
      ['contains', 'kit/kit.rb', 'kit/kit.rb::Kit', 9],
      ['contains', 'kit/kit.rb::Kit', 'kit/kit.rb::Kit::Box@10:2', 10],
      ['contains', 'kit/kit.rb::Kit::Box@10:2', 'kit/kit.rb::Kit::Box::SIDE', 11],
      ['contains', 'kit/kit.rb::Kit::Box@10:2', 'kit/kit.rb::Kit::Box::initialize', 13],
      ['contains', 'kit/kit.rb::Kit::Box@10:2', 'kit/kit.rb::Kit::Box::make', 19],
      ['contains', 'kit/kit.rb::Kit::Box@10:2', 'kit/kit.rb::Kit::Box::==', 20],
      ['contains', 'kit/kit.rb::Kit', 'kit/kit.rb::Kit::Box@24:2', 24],
      ['contains', 'kit/kit.rb::Kit::Box@24:2', 'kit/kit.rb::Kit::Box::grow', 25],
      ['contains', 'kit/kit.rb::Kit', 'kit/kit.rb::Kit::Pile', 28],
      ['contains', 'kit/kit.rb', 'kit/kit.rb::top', 31],
    ],
    references: [
      ['extends', 'kit/kit.rb::Kit::Box@10:2', 'Base', '10:12'],
      ['calls', 'kit/kit.rb::Kit::Box::initialize', 'super', '14:6'],
      // A call on `self` drops it. Other calls keep their receiver.
      ['calls', 'kit/kit.rb::Kit::Box::initialize', 'grow', '15:6'],
      ['calls', 'kit/kit.rb::Kit::Box::initialize', 'items.each', '16:6'],
      ['calls', 'kit/kit.rb::Kit::Box::initialize', 'show', '16:23'],
      ['calls', 'kit/kit.rb::Kit::Box::make', 'new', '19:24'],
      ['extends', 'kit/kit.rb::Kit::Pile', 'Other::Base', '28:13'],
      // The call in `inner` has no row.
      ['calls', 'kit/kit.rb::top', 'require', '32:2'],
      ['calls', 'kit/kit.rb::top', 'Kit::Box.new', '33:2'],
      ['calls', 'kit/kit.rb::top', 'Kit::Box.new(x).area', '33:2'],
    ],
    imports: [
      // Only a literal path without a receiver is an import. A relative one always starts with a dot.
      ['json', null, null, 'side_effect', '0-14', '0:0'],
      ['./base', null, null, 'side_effect', '15-38', '1:0', { relative: true }],
      ['../more', null, null, 'side_effect', '39-65', '2:0', { relative: true }],
      ['lazy', null, null, 'side_effect', '456-470', '32:2'],
    ],
  });
});
