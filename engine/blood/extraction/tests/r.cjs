const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, readsInPlace } = require('../support.cjs');

test('parsed_walks_preserve_canonical_rows_and_borrow_source', () =>
  readsInPlace('region.r', 'tiny <- function() 1\n', line =>
    ['function', 'region.r::tiny', 'tiny', 'public', `${line}:0-${line}:20`, 'function()']));

test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit/kit.R', `library(stats)

grow <- function(x, by = 1) {
  inner <- function() deep()
  stats::sd(x) + inner()
}
shrink = function() 1
count <<- function() 2
limit <- 3
box <- list(open = function() run())
kit::pack <- function(x) x
f <- g <- function(y) y
setup({ late <- function() grow(1) })
grow <- function() shrink()
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit/kit.R', 'kit/kit.R', 'public', '0:0-13:0', null],
      ['function', 'kit/kit.R::grow', 'grow', 'public', '2:0-5:1', 'function(x, by = 1)'],
      ['function', 'kit/kit.R::shrink', 'shrink', 'public', '6:0-6:21', 'function()'],
      ['function', 'kit/kit.R::count', 'count', 'public', '7:0-7:22', 'function()'],
      // A qualified name keeps its last part. A list entry is no assignment.
      ['function', 'kit/kit.R::pack', 'pack', 'public', '10:0-10:26', 'function(x)'],
      // In a chain the variable beside the function names it.
      ['function', 'kit/kit.R::g', 'g', 'public', '11:5-11:23', 'function(y)'],
      ['function', 'kit/kit.R::late', 'late', 'public', '12:8-12:34', 'function()'],
      ['function', 'kit/kit.R::grow', 'grow', 'public', '13:0-13:27', 'function()'],
    ],
    edges: [
      ['contains', 'kit/kit.R', 'kit/kit.R::grow@2:0', 2],
      ['contains', 'kit/kit.R', 'kit/kit.R::shrink', 6],
      ['contains', 'kit/kit.R', 'kit/kit.R::count', 7],
      ['contains', 'kit/kit.R', 'kit/kit.R::pack', 10],
      ['contains', 'kit/kit.R', 'kit/kit.R::g', 11],
      ['contains', 'kit/kit.R', 'kit/kit.R::late', 12],
      ['contains', 'kit/kit.R', 'kit/kit.R::grow@13:0', 13],
    ],
    references: [
      // A nested function has no node, and its calls have no rows.
      ['calls', 'kit/kit.R::grow@2:0', 'stats::sd', '4:2'],
      ['calls', 'kit/kit.R::grow@2:0', 'inner', '4:17'],
      ['calls', 'kit/kit.R::late', 'grow', '12:27'],
      ['calls', 'kit/kit.R::grow@13:0', 'shrink', '13:19'],
    ],
  });
});

test('R records the whole unbraced body call and its argument calls', async () => {
  const file = await extract('body.R', `run <- function(x) outer(inner(x))
factory <- function() function() hidden()
`);
  assert.deepEqual(file.names('function'), ['run', 'factory']);
  assert.deepEqual(file.calls(file.node('run', 'function')), ['outer', 'inner']);
  assert.deepEqual(file.calls(file.node('factory', 'function')), []);
});
