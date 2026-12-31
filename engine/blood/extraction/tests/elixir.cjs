const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, readsInPlace } = require('../support.cjs');

test('parsed_walks_preserve_canonical_rows_and_borrow_source', () =>
  readsInPlace('region.ex', 'defmodule Tiny do end\n', line =>
    ['module', 'region.ex::Tiny', 'Tiny', 'public', `${line}:0-${line}:21`, null]));

test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit/kit.ex', String.raw`defmodule Kit.Box do
  use GenServer
  require Logger
  alias Kit.Pile, as: P

  defstruct side: 1

  def area(side, by \\ 1) do
    side |> grow(by)
    require Logger
    def late, do: 1
    fn -> P.run() end
  end
  def area(0), do: zero()

  defp grow(x), do: helper(x)

  defmacro twice(x) do
    quoted(x)
  end

  if true do
    defmodule Inner do
      defmacrop hidden, do: 1
      defstruct [:a]
    end
  end
end

import Kit.Box
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit/kit.ex', 'kit/kit.ex', 'public', '0:0-29:0', null],
      ['module', 'kit/kit.ex::Kit.Box', 'Kit.Box', 'public', '0:0-27:3', null],
      // Directives share one qualified name and stand for the file.
      ['use', 'kit/kit.ex::use', 'GenServer', 'private', '1:2-1:15', 'use GenServer'],
      ['use', 'kit/kit.ex::use', 'Logger', 'private', '2:2-2:16', 'require Logger'],
      ['use', 'kit/kit.ex::use', 'Kit.Pile', 'private', '3:2-3:23', 'alias Kit.Pile, as: P'],
      // A struct has the name of its module.
      ['class', 'kit/kit.ex::Kit.Box::Kit.Box', 'Kit.Box', 'public', '5:2-5:19', 'defstruct side: 1'],
      // A function is named without its parameters.
      ['function', 'kit/kit.ex::Kit.Box::area', 'area', 'public', '7:2-12:5', String.raw`def area(side, by \\ 1) do`],
      ['function', 'kit/kit.ex::Kit.Box::area', 'area', 'public', '13:2-13:25', 'def area(0), do: zero()'],
      ['function', 'kit/kit.ex::Kit.Box::grow', 'grow', 'private', '15:2-15:29', 'defp grow(x), do: helper(x)'],
      ['function', 'kit/kit.ex::Kit.Box::twice', 'twice', 'public', '17:2-19:5', 'defmacro twice(x) do'],
      ['module', 'kit/kit.ex::Kit.Box::Inner', 'Inner', 'public', '22:4-25:7', null],
      ['function', 'kit/kit.ex::Kit.Box::Inner::hidden', 'hidden', 'private', '23:6-23:29', 'defmacrop hidden, do: 1'],
      ['class', 'kit/kit.ex::Kit.Box::Inner::Inner', 'Inner', 'public', '24:6-24:20', 'defstruct [:a]'],
      ['use', 'kit/kit.ex::use', 'Kit.Box', 'private', '29:0-29:14', 'import Kit.Box'],
    ],
    edges: [
      ['contains', 'kit/kit.ex', 'kit/kit.ex::Kit.Box', 0],
      ['contains', 'kit/kit.ex::Kit.Box', 'kit/kit.ex::use@1:2', 1],
      ['contains', 'kit/kit.ex::Kit.Box', 'kit/kit.ex::use@2:2', 2],
      ['contains', 'kit/kit.ex::Kit.Box', 'kit/kit.ex::use@3:2', 3],
      ['contains', 'kit/kit.ex::Kit.Box', 'kit/kit.ex::Kit.Box::Kit.Box', 5],
      ['contains', 'kit/kit.ex::Kit.Box', 'kit/kit.ex::Kit.Box::area@7:2', 7],
      ['contains', 'kit/kit.ex::Kit.Box', 'kit/kit.ex::Kit.Box::area@13:2', 13],
      ['contains', 'kit/kit.ex::Kit.Box', 'kit/kit.ex::Kit.Box::grow', 15],
      ['contains', 'kit/kit.ex::Kit.Box', 'kit/kit.ex::Kit.Box::twice', 17],
      ['contains', 'kit/kit.ex::Kit.Box', 'kit/kit.ex::Kit.Box::Inner', 22],
      ['contains', 'kit/kit.ex::Kit.Box::Inner', 'kit/kit.ex::Kit.Box::Inner::hidden', 23],
      ['contains', 'kit/kit.ex::Kit.Box::Inner', 'kit/kit.ex::Kit.Box::Inner::Inner', 24],
      ['contains', 'kit/kit.ex', 'kit/kit.ex::use@29:0', 29],
    ],
    references: [
      // Only a `do` block gives calls, so `zero` and `helper` have no rows. Macros give none at all.
      // A directive in a body is a call, and a definition is not.
      ['calls', 'kit/kit.ex::Kit.Box::area@7:2', 'grow', '8:12'],
      ['calls', 'kit/kit.ex::Kit.Box::area@7:2', 'require', '9:4'],
      ['calls', 'kit/kit.ex::Kit.Box::area@7:2', 'P.run', '11:10'],
    ],
  });
});

test('a guard and an operator head give the function name alone', async () => {
  const file = await extract('a.ex', 'defmodule A do\n  def f(x) when x > 0, do: x\n  def left + right, do: left\n  defmacrop m(x) do\n    x\n  end\nend\n');
  assert.deepEqual(file.nodes.slice(2).map(node => node.name), ['f', '+', 'm']);
});
