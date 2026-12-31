const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, readsInPlace } = require('../support.cjs');

test('parsed_walks_preserve_canonical_rows_and_borrow_source', () =>
  readsInPlace('region.fs', 'let tiny () = 1\n', line =>
    ['function', 'region.fs::tiny', 'tiny', 'public', `${line}:0-${line}:15`, 'let tiny () = 1']));

// The members of a type have no rows.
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
      ['use', 'Box.fs::open', 'System', 'private', '2:0-2:11', 'open System'],
      ['const', 'Box.fs::Example.Kit::limit', 'limit', 'public', '4:0-4:13', 'let limit = 8'],
      // `private` does not count.
      ['function', 'Box.fs::Example.Kit::add', 'add', 'public', '6:0-6:33', 'let private add x y = combine x y'],
      ['function', 'Box.fs::Example.Kit::outer', 'outer', 'public', '8:0-10:11', 'let outer x ='],
      ['function', 'Box.fs::Example.Kit::(+.)', '(+.)', 'public', '12:0-12:16', 'let (+.) a b = a'],
      ['class', 'Box.fs::Example.Kit::Side', 'Side', 'public', '14:0-14:27', 'type Side = { Length: int }'],
      ['class', 'Box.fs::Example.Kit::Box', 'Box', 'public', '16:0-17:46', 'type Box(side: Side) ='],
      ['module', 'Box.fs::Example.Kit::Inner', 'Inner', 'public', '19:0-20:29', null],
      ['function', 'Box.fs::Example.Kit::Inner::go', 'go', 'public', '20:4-20:29', 'let rec go n = go (n - 1)'],
    ],
    edges: [
      ['contains', 'Box.fs', 'Box.fs::Example.Kit', 0],
      ['contains', 'Box.fs::Example.Kit', 'Box.fs::open', 2],
      ['contains', 'Box.fs::Example.Kit', 'Box.fs::Example.Kit::limit', 4],
      ['contains', 'Box.fs::Example.Kit', 'Box.fs::Example.Kit::add', 6],
      ['contains', 'Box.fs::Example.Kit', 'Box.fs::Example.Kit::outer', 8],
      ['contains', 'Box.fs::Example.Kit', 'Box.fs::Example.Kit::(+.)', 12],
      ['contains', 'Box.fs::Example.Kit', 'Box.fs::Example.Kit::Side', 14],
      ['contains', 'Box.fs::Example.Kit', 'Box.fs::Example.Kit::Box', 16],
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

test('a namespace holds its modules', async () => {
  const file = await extract('Kit.fs', `namespace Example.Kit

module Tools =
    let go x = run x
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'Kit.fs', 'Kit.fs', 'public', '0:0-3:0', null],
      ['module', 'Kit.fs::Example.Kit', 'Example.Kit', 'public', '0:0-3:0', null],
      ['module', 'Kit.fs::Example.Kit::Tools', 'Tools', 'public', '2:0-3:20', null],
      ['function', 'Kit.fs::Example.Kit::Tools::go', 'go', 'public', '3:4-3:20', 'let go x = run x'],
    ],
    edges: [
      ['contains', 'Kit.fs', 'Kit.fs::Example.Kit', 0],
      ['contains', 'Kit.fs::Example.Kit', 'Kit.fs::Example.Kit::Tools', 2],
      ['contains', 'Kit.fs::Example.Kit::Tools', 'Kit.fs::Example.Kit::Tools::go', 3],
    ],
    references: [['calls', 'Kit.fs::Example.Kit::Tools::go', 'run', '3:15']],
  });
});

test('values, operators and opened names have rows', async () => {
  for (const [source, kind, name] of [
    ['let answer = 42', 'const', 'answer'],
    ['let mutable count = 0', 'const', 'count'],
    ['let (+.) a b = a', 'function', '(+.)'],
    ['open System', 'use', 'System'],
    ['open type System.Math', 'use', 'System.Math'],
    ['type Side = { Length: int }', 'class', 'Side'],
  ]) {
    const file = await extract('a.fs', `${source}\n`);
    assert.deepEqual(file.names(kind), [name], source);
  }
});

test('a type holds the local functions of its body', async () => {
  const file = await extract('a.fs', 'type Box() =\n    let read x = invoke x\n    member this.Run() = read 0\n');
  assert.deepEqual(file.names('class'), ['Box']);
  assert.deepEqual(file.pairs('contains'), [['a.fs', 'Box'], ['Box', 'read']]);
  assert.deepEqual(file.calls(), ['invoke']);
});

test('the namespace keyword is no second namespace', async () => {
  const file = await extract('a.fs', 'namespace Kit\n\nmodule Tools =\n    let go x = run x\n');
  assert.deepEqual(file.names('module'), ['Kit', 'Tools']);
});
