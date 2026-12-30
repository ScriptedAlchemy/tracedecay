const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, padded } = require('../support.cjs');

test('parsed_walks_preserve_canonical_rows_and_borrow_source', async () => {
  const { source, lines } = padded(' ', 'function tiny(); return 1; end\n');
  const file = await extract('region.jl', source);
  // The function has no node, so this shows only that the walk copies nothing.
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'region.jl', 'region.jl', 'public', `0:0-${lines}:0`, null],
    ],
  });
  file.assertBorrowed();
});

// Every row that small files have.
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
      // A list of names leaves its colon on the module.
      ['use', 'kit/kit.jl::Base:', 'Base:', 'private', '1:0-1:25', 'import Base: show, length'],
      // A module hides what it holds. Functions and types have no nodes anywhere.
      ['module', 'kit/kit.jl::Kit', 'Kit', 'public', '9:0-11:3', null],
      ['use', 'kit/kit.jl::Dates', 'Dates', 'private', '14:4-14:15', 'using Dates'],
    ],
    edges: [
      ['contains', 'kit/kit.jl', 'kit/kit.jl::LinearAlgebra', 0],
      ['contains', 'kit/kit.jl', 'kit/kit.jl::Base:', 1],
      ['contains', 'kit/kit.jl', 'kit/kit.jl::Kit', 9],
      ['contains', 'kit/kit.jl', 'kit/kit.jl::Dates', 14],
    ],
  });
});
