const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, padded } = require('../support.cjs');

test('haskell_unicode_constructors_and_qualified_imports', async () => {
  const file = await extract('Demo.hs', 'module Demo where\nimport qualified Δ.Tools as T\ndata Ωmega = Done\n');
  assert.deepEqual(file.nodes.map(node => [node.kind, node.name]), [
    ['file', 'Demo.hs'], ['use', 'Δ.Tools'], ['class', 'Ωmega'],
  ]);
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', async () => {
  const { source, lines } = padded(' ', 'tiny = 1\n');
  const file = await extract('Region.hs', source);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'Region.hs', 'Region.hs', 'public', `0:0-${lines}:0`, null],
      ['function', 'Region.hs::tiny', 'tiny', 'public', `${lines}:0-${lines}:8`, 'tiny = 1'],
    ],
    edges: [['contains', 'Region.hs', 'Region.hs::tiny', lines]],
  });
  file.assertBorrowed();
});

test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('Kit.hs', `module Kit.Box where

import qualified Data.Map as M
import Data.List (sort)

data Shape = Circle Double | Square
newtype Side = Side Int
class Area a where
  area :: a -> Double
  scale k s = k
instance Area Shape where
  area Square = 1

limit = 8
grow :: Int -> Int
grow n = sort n
(<+>) n m = n
n <-> m = n
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      // The module itself has no row.
      ['file', 'Kit.hs', 'Kit.hs', 'public', '0:0-17:0', null],
      // Every import has the same qualified name.
      ['use', 'Kit.hs::import', 'Data.Map', 'private', '2:0-2:30', 'import qualified Data.Map as M'],
      ['use', 'Kit.hs::import', 'Data.List', 'private', '3:0-3:23', 'import Data.List (sort)'],
      ['class', 'Kit.hs::Shape', 'Shape', 'public', '5:0-5:35', 'data Shape = Circle Double | Square'],
      ['class', 'Kit.hs::Side', 'Side', 'public', '6:0-6:23', 'newtype Side = Side Int'],
      // The members of a class and of an instance have no rows.
      ['class', 'Kit.hs::Area', 'Area', 'public', '7:0-9:15', 'class Area a where'],
      ['class', 'Kit.hs::instance Area Shape', 'Area Shape', 'public', '10:0-11:17', 'instance Area Shape where'],
      ['function', 'Kit.hs::limit', 'limit', 'public', '13:0-13:9', 'limit = 8'],
      // Haskell has no calls yet, so `sort` is not one.
      ['function', 'Kit.hs::grow', 'grow', 'public', '15:0-15:15', 'grow n = sort n'],
      // An operator is found in front of its operands, but not between them.
      ['function', 'Kit.hs::(<+>)', '(<+>)', 'public', '16:0-16:13', '(<+>) n m = n'],
    ],
    edges: [
      ['contains', 'Kit.hs', 'Kit.hs::import@2:0', 2],
      ['contains', 'Kit.hs', 'Kit.hs::import@3:0', 3],
      ['contains', 'Kit.hs', 'Kit.hs::Shape', 5],
      ['contains', 'Kit.hs', 'Kit.hs::Side', 6],
      ['contains', 'Kit.hs', 'Kit.hs::Area', 7],
      ['contains', 'Kit.hs', 'Kit.hs::instance Area Shape', 10],
      ['contains', 'Kit.hs', 'Kit.hs::limit', 13],
      ['contains', 'Kit.hs', 'Kit.hs::grow', 15],
      ['contains', 'Kit.hs', 'Kit.hs::(<+>)', 16],
    ],
  });
});
