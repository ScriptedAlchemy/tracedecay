const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, padded } = require('../support.cjs');

test('parsed_walks_preserve_canonical_rows_and_borrow_source', async () => {
  const { source, lines } = padded(' ', 'let tiny () = 1\n');
  const file = await extract('region.fs', source);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'region.fs', 'region.fs', 'public', `0:0-${lines}:0`, null],
      ['function', 'region.fs::tiny', 'tiny', 'public', `${lines}:0-${lines}:15`, 'let tiny () = 1'],
    ],
    edges: [
      ['contains', 'region.fs', 'region.fs::tiny', lines],
    ],
  });
  file.assertBorrowed();
});

// Every row that a small file has. Opened modules, values, operators, types and their members have none.
test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('Box.fs', `module Example.Kit

open System

let limit = 8

let private add x y = combine x y

let outer x =
    let inner y = hidden y
    inner x

let (+.) a b = a

type Side = { Length: int }

type Box(side: Side) =
    member this.Open(name: string) = grow name

module Inner =
    let rec go n = go (n - 1)
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'Box.fs', 'Box.fs', 'public', '0:0-20:0', null],
      ['module', 'Box.fs::Example.Kit', 'Example.Kit', 'public', '0:0-20:29', null],
      // `private` does not count.
      ['function', 'Box.fs::Example.Kit::add', 'add', 'public', '6:0-6:33', 'let private add x y = combine x y'],
      ['function', 'Box.fs::Example.Kit::outer', 'outer', 'public', '8:0-10:11', 'let outer x ='],
      ['module', 'Box.fs::Example.Kit::Inner', 'Inner', 'public', '19:0-20:29', null],
      ['function', 'Box.fs::Example.Kit::Inner::go', 'go', 'public', '20:4-20:29', 'let rec go n = go (n - 1)'],
    ],
    edges: [
      ['contains', 'Box.fs', 'Box.fs::Example.Kit', 0],
      ['contains', 'Box.fs::Example.Kit', 'Box.fs::Example.Kit::add', 6],
      ['contains', 'Box.fs::Example.Kit', 'Box.fs::Example.Kit::outer', 8],
      ['contains', 'Box.fs::Example.Kit', 'Box.fs::Example.Kit::Inner', 19],
      ['contains', 'Box.fs::Example.Kit::Inner', 'Box.fs::Example.Kit::Inner::go', 20],
    ],
    references: [
      ['calls', 'Box.fs::Example.Kit::add', 'combine', '6:22'],
      // A call with two arguments is two applications.
      ['calls', 'Box.fs::Example.Kit::add', 'combine x', '6:22'],
      // A nested function is no node, and its calls have no rows.
      ['calls', 'Box.fs::Example.Kit::outer', 'inner', '10:4'],
      ['calls', 'Box.fs::Example.Kit::Inner::go', 'go', '20:19'],
    ],
  });
});

test('a namespace holds its modules and one without a name', async () => {
  const file = await extract('Kit.fs', `namespace Example.Kit

module Tools =
    let go x = run x
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'Kit.fs', 'Kit.fs', 'public', '0:0-3:0', null],
      ['module', 'Kit.fs::Example.Kit', 'Example.Kit', 'public', '0:0-3:0', null],
      // The keyword has the same kind as the declaration, so it counts as a second namespace.
      ['module', 'Kit.fs::?', '?', 'public', '0:0-0:0', null],
      ['module', 'Kit.fs::Example.Kit::Tools', 'Tools', 'public', '2:0-3:20', null],
      ['function', 'Kit.fs::Example.Kit::Tools::go', 'go', 'public', '3:4-3:20', 'let go x = run x'],
    ],
    edges: [
      ['contains', 'Kit.fs', 'Kit.fs::Example.Kit', 0],
      ['contains', 'Kit.fs::Example.Kit', 'Kit.fs::?', 0],
      ['contains', 'Kit.fs::Example.Kit', 'Kit.fs::Example.Kit::Tools', 2],
      ['contains', 'Kit.fs::Example.Kit::Tools', 'Kit.fs::Example.Kit::Tools::go', 3],
    ],
    references: [['calls', 'Kit.fs::Example.Kit::Tools::go', 'run', '3:15']],
  });
});
