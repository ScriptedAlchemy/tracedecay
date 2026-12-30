const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, padded } = require('../support.cjs');

test('parsed_walks_preserve_canonical_rows_and_borrow_source', async () => {
  const { source, lines } = padded(' ', 'tiny() -> ok.\n');
  const file = await extract('region.erl', source);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'region.erl', 'region.erl', 'public', `0:0-${lines}:0`, null],
      ['function', 'region.erl::tiny/0', 'tiny/0', 'public', `${lines}:0-${lines}:13`, 'tiny() -> ok.'],
    ],
    edges: [['contains', 'region.erl', 'region.erl::tiny/0', lines]],
  });
  file.assertBorrowed();
});

// Every row that small files have.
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
      // A type does not find its name.
      ['class', 'kit/kit.erl::type', '?', 'public', '3:0-3:26', '-type side() :: integer().'],
      ['class', 'kit/kit.erl::type', '?', 'public', '4:0-4:27', '-opaque pile() :: [side()].'],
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
      // A spec refers to its function as a call of the file. The calls of functions have no rows.
      ['calls', 'kit/kit.erl', 'area', '5:0'],
    ],
  });
});
