const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, padded } = require('../support.cjs');

test('parsed_walks_preserve_canonical_rows_and_borrow_source', async () => {
  const { source, lines } = padded(' ', 'let tiny () = 1\n');
  const file = await extract('region.ml', source);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'region.ml', 'region.ml', 'public', `0:0-${lines}:0`, null],
      ['const', 'region.ml::tiny', 'tiny', 'public', `${lines}:4-${lines}:15`, 'tiny () = 1'],
    ],
    edges: [['contains', 'region.ml', 'region.ml::tiny', lines]],
  });
  file.assertBorrowed();
});

test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit.ml', `open Map.Tools;;

let limit = 8
let grow by n = add by (scale n)
let apply = fun f -> run f
let pick = function
  | 0 -> zero ()
  | _ -> let local = hidden 1 in each (fun i -> skipped i); local
let (left, right) = (1, 2)

type side = int and pair = side * side

class box = object end

module Kit = struct
  let inner = fun n -> deep n
end
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit.ml', 'kit.ml', 'public', '0:0-16:0', null],
      ['use', 'kit.ml::open', 'Map.Tools', 'private', '0:0-0:14', 'open Map.Tools'],
      // A binding has the span and the text after `let`.
      ['const', 'kit.ml::limit', 'limit', 'public', '2:4-2:13', 'limit = 8'],
      // Parameters do not make a function, and a constant has no calls.
      ['const', 'kit.ml::grow', 'grow', 'public', '3:4-3:32', 'grow by n = add by (scale n)'],
      ['function', 'kit.ml::apply', 'apply', 'public', '4:4-4:26', 'apply = fun f -> run f'],
      ['function', 'kit.ml::pick', 'pick', 'public', '5:4-7:65', 'pick = function'],
      // A pattern names nothing. Classes, modules and what a module holds have no rows.
      ['class', 'kit.ml::side', 'side', 'public', '10:5-10:15', 'side = int'],
      ['class', 'kit.ml::pair', 'pair', 'public', '10:20-10:38', 'pair = side * side'],
    ],
    edges: [
      ['contains', 'kit.ml', 'kit.ml::open', 0],
      ['contains', 'kit.ml', 'kit.ml::limit', 2],
      ['contains', 'kit.ml', 'kit.ml::grow', 3],
      ['contains', 'kit.ml', 'kit.ml::apply', 4],
      ['contains', 'kit.ml', 'kit.ml::pick', 5],
      ['contains', 'kit.ml', 'kit.ml::pair', 10],
      ['contains', 'kit.ml', 'kit.ml::side', 10],
    ],
    references: [
      ['calls', 'kit.ml::apply', 'run', '4:21'],
      ['calls', 'kit.ml::pick', 'zero', '6:9'],
      // The calls of a local binding and of an inner function belong to nobody.
      ['calls', 'kit.ml::pick', 'each', '7:33'],
    ],
  });
});
