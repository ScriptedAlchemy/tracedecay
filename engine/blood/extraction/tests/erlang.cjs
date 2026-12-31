const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, readsInPlace } = require('../support.cjs');

test('parsed_walks_preserve_canonical_rows_and_borrow_source', () =>
  readsInPlace('region.erl', 'tiny() -> ok.\n', line =>
    ['function', 'region.erl::tiny/0', 'tiny/0', 'public', `${line}:0-${line}:13`, 'tiny() -> ok.']));

test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit/kit.erl', `-module(kit).
-export([area/1]).
-record(box, {side = 1}).
-type side() :: integer().
-opaque pile() :: [side()].
-spec area(side()) -> side().

area(0) -> zero();
area(X) ->
    grow(X, 1).

grow(X, Y) -> X * Y.
'quoted atom'() -> ok.
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit/kit.erl', 'kit/kit.erl', 'public', '0:0-12:0', null],
      // The module and the types qualify with their keyword instead of their name.
      ['module', 'kit/kit.erl::module', 'kit', 'public', '0:0-0:13', '-module(kit).'],
      ['class', 'kit/kit.erl::type', 'side', 'public', '3:0-3:26', '-type side() :: integer().'],
      ['class', 'kit/kit.erl::type', 'pile', 'public', '4:0-4:27', '-opaque pile() :: [side()].'],
      // Every clause is a node of its own.
      ['function', 'kit/kit.erl::area/1', 'area/1', 'public', '7:0-7:18', 'area(0) -> zero();'],
      ['function', 'kit/kit.erl::area/1', 'area/1', 'public', '8:0-9:15', 'area(X) ->'],
      ['function', 'kit/kit.erl::grow/2', 'grow/2', 'public', '11:0-11:20', 'grow(X, Y) -> X * Y.'],
      ['function', "kit/kit.erl::'quoted atom'/0", "'quoted atom'/0", 'public', '12:0-12:22', "'quoted atom'() -> ok."],
    ],
    edges: [
      ['contains', 'kit/kit.erl', 'kit/kit.erl::module', 0],
      ['contains', 'kit/kit.erl', 'kit/kit.erl::type@3:0', 3],
      ['contains', 'kit/kit.erl', 'kit/kit.erl::type@4:0', 4],
      ['contains', 'kit/kit.erl', 'kit/kit.erl::area/1@7:0', 7],
      ['contains', 'kit/kit.erl', 'kit/kit.erl::area/1@8:0', 8],
      ['contains', 'kit/kit.erl', 'kit/kit.erl::grow/2', 11],
      ['contains', 'kit/kit.erl', "kit/kit.erl::'quoted atom'/0", 12],
    ],
    references: [
      // A spec refers to its function as a call of the file.
      ['calls', 'kit/kit.erl', 'area', '5:0'],
      ['calls', 'kit/kit.erl::area/1@7:0', 'zero', '7:11'],
      ['calls', 'kit/kit.erl::area/1@8:0', 'grow', '9:4'],
    ],
  });
});

test('local and remote calls have rows, and calls of variables do not', async () => {
  const file = await extract('a.erl', 'f(M, F) -> g(), m:h(), F(), M.\n');
  assert.deepEqual(file.callsByOwner(), [['function', 'f/2', 0, ['g', 'm:h']]]);
});

test('keyword atoms and a spaced dash keep their names', async () => {
  for (const name of ['module', 'type', 'opaque', 'spec', 'callback']) {
    const file = await extract('a.erl', `- module(${name}).\n-spec ${name}() -> ok.\n`);
    assert.deepEqual(file.nodes.map(node => node.name), ['a.erl', name]);
    assert.deepEqual(file.references.map(row => row.name), [name]);
  }
});
