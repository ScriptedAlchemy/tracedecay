const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, readsInPlace } = require('../support.cjs');

test('parsed_walks_preserve_canonical_rows_and_borrow_source', () =>
  readsInPlace('region.jl', 'function tiny(); return 1; end\n', line =>
    ['function', 'region.jl::tiny', 'tiny', 'public', `${line}:0-${line}:30`, 'function tiny(); return 1; end']));

test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit/kit.jl', `using LinearAlgebra
import Base: show, length

function area(x)
    grow(x)
end

struct Box end

module Kit
using Statistics
end

if ready
    using Dates
end
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit/kit.jl', 'kit/kit.jl', 'public', '0:0-15:0', null],
      ['use', 'kit/kit.jl::LinearAlgebra', 'LinearAlgebra', 'private', '0:0-0:19', 'using LinearAlgebra'],
      ['use', 'kit/kit.jl::Base', 'Base', 'private', '1:0-1:25', 'import Base: show, length'],
      ['function', 'kit/kit.jl::area', 'area', 'public', '3:0-5:3', 'function area(x)'],
      ['class', 'kit/kit.jl::Box', 'Box', 'public', '7:0-7:14', 'struct Box end'],
      ['module', 'kit/kit.jl::Kit', 'Kit', 'public', '9:0-11:3', null],
      ['use', 'kit/kit.jl::Kit::Statistics', 'Statistics', 'private', '10:0-10:16', 'using Statistics'],
      ['use', 'kit/kit.jl::Dates', 'Dates', 'private', '14:4-14:15', 'using Dates'],
    ],
    edges: [
      ['contains', 'kit/kit.jl', 'kit/kit.jl::LinearAlgebra', 0],
      ['contains', 'kit/kit.jl', 'kit/kit.jl::Base', 1],
      ['contains', 'kit/kit.jl', 'kit/kit.jl::area', 3],
      ['contains', 'kit/kit.jl', 'kit/kit.jl::Box', 7],
      ['contains', 'kit/kit.jl', 'kit/kit.jl::Kit', 9],
      ['contains', 'kit/kit.jl::Kit', 'kit/kit.jl::Kit::Statistics', 10],
      ['contains', 'kit/kit.jl', 'kit/kit.jl::Dates', 14],
    ],
    references: [['calls', 'kit/kit.jl::area', 'grow', '4:4']],
  });
});

test('lists, aliases and relative imports preserve their module paths', async () => {
  const file = await extract('Imports.jl', `using A, B
import C: f, g
using.M
import.N
import ..Rel.Tools as Names
`);
  assert.deepEqual(file.names('use').sort(), ['..Rel.Tools', '.M', '.N', 'A', 'B', 'C']);
});

test('module traversal reads declaration heads and keeps function calls in their scope', async () => {
  const file = await extract('Outer.jl', `module Outer
abstract type Root end
struct Box{T} <: Root end
macro m() end
function run(x = default())::T where T
  function localfn()
    hidden()
  end
  work(x)
end
end
`);
  file.assertNames({ module: ['Outer'], class: ['Root', 'Box'], function: ['@m', 'run'] });
  assert.deepEqual(file.members('Outer'), ['Root', 'Box', '@m', 'run']);
  assert.deepEqual(file.calls(), ['work']);
  assert.deepEqual(file.calls(file.node('run')), ['work']);
});

test('Julia declaration discovery finds named functions', async () => {
  const file = await extract('a.jl', 'function foo(x)\n x\nend\n', { declarations: true });
  assert.deepEqual(file.names('function'), ['foo']);
});
