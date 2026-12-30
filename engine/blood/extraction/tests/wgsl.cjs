const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, padded } = require('../support.cjs');

test('wgsl_keeps_attribute_arguments_in_signatures', async () => {
  const file = await extract('work.wgsl', `type Scalar = f32;
struct Params { gain: Scalar, }
@group(0) @binding(1) var<uniform> params: Params;
fn prepare(gain: Scalar) { workgroupBarrier(); }
@compute
@workgroup_size(8) fn main() { prepare(abs(params.gain)); }
`);
  assert.deepEqual(file.nodes.filter(node => node.kind !== 'file').map(node => [node.kind, node.name, node.signature]), [
    ['type_alias', 'Scalar', 'type Scalar = f32'],
    ['struct', 'Params', null],
    ['static', 'params', '@group(0) @binding(1) var<uniform> params: Params'],
    ['function', 'prepare', 'fn prepare(gain: Scalar)'],
    ['function', 'main', '@compute\n@workgroup_size(8) fn main()'],
  ]);
  assert.deepEqual(file.pairs('contains'),
    ['Scalar', 'Params', 'params', 'prepare', 'main'].map(name => ['work.wgsl', name]));
  // Only a call that is a statement counts. The one in its argument does not.
  assert.deepEqual(file.callsByOwner(), [
    ['function', 'prepare', 3, ['workgroupBarrier']], ['function', 'main', 4, ['prepare']],
  ]);
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', async () => {
  const { source, lines } = padded('//', 'fn tiny() -> i32 { return 1; }\n');
  const file = await extract('region.wgsl', source);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'region.wgsl', 'region.wgsl', 'public', `0:0-${lines}:0`, null],
      ['function', 'region.wgsl::tiny', 'tiny', 'public', `${lines}:0-${lines}:30`, 'fn tiny() -> i32'],
    ],
    edges: [['contains', 'region.wgsl', 'region.wgsl::tiny', lines]],
  });
  file.assertBorrowed();
});

// Every row that a small file has.
test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit/kit.wgsl', `type Scalar = f32;
struct Params { gain: Scalar, @size(16) bias: f32 }
@group(0) @binding(1) var<uniform> params: Params;
var<private> count: i32 = 0;
const LIMIT = 8;
const WIDTH: i32 = 4;
@id(3) override depth: f32;
fn helper(gain: Scalar) -> f32 { workgroupBarrier(); return abs(gain); }
@compute
@workgroup_size(8) fn main() { helper(abs(params.gain)); if (true) { storageBarrier(); } }
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit/kit.wgsl', 'kit/kit.wgsl', 'public', '0:0-9:0', null],
      ['type_alias', 'kit/kit.wgsl::Scalar', 'Scalar', 'public', '0:0-0:17', 'type Scalar = f32'],
      // A struct has no signature, and its members have no rows.
      ['struct', 'kit/kit.wgsl::Params', 'Params', 'public', '1:0-1:51', null],
      ['static', 'kit/kit.wgsl::params', 'params', 'public', '2:0-2:49', '@group(0) @binding(1) var<uniform> params: Params'],
      ['static', 'kit/kit.wgsl::count', 'count', 'public', '3:0-3:27', 'var<private> count: i32 = 0'],
      ['const', 'kit/kit.wgsl::LIMIT', 'LIMIT', 'public', '4:0-4:15', 'const LIMIT = 8'],
      ['const', 'kit/kit.wgsl::WIDTH', 'WIDTH', 'public', '5:0-5:20', 'const WIDTH: i32 = 4'],
      ['const', 'kit/kit.wgsl::depth', 'depth', 'public', '6:0-6:26', '@id(3) override depth: f32'],
      ['function', 'kit/kit.wgsl::helper', 'helper', 'public', '7:0-7:72', 'fn helper(gain: Scalar) -> f32'],
      ['function', 'kit/kit.wgsl::main', 'main', 'public', '8:0-9:90', '@compute\n@workgroup_size(8) fn main()'],
    ],
    edges: [
      ['contains', 'kit/kit.wgsl', 'kit/kit.wgsl::Scalar', 0],
      ['contains', 'kit/kit.wgsl', 'kit/kit.wgsl::Params', 1],
      ['contains', 'kit/kit.wgsl', 'kit/kit.wgsl::params', 2],
      ['contains', 'kit/kit.wgsl', 'kit/kit.wgsl::count', 3],
      ['contains', 'kit/kit.wgsl', 'kit/kit.wgsl::LIMIT', 4],
      ['contains', 'kit/kit.wgsl', 'kit/kit.wgsl::WIDTH', 5],
      ['contains', 'kit/kit.wgsl', 'kit/kit.wgsl::depth', 6],
      ['contains', 'kit/kit.wgsl', 'kit/kit.wgsl::helper', 7],
      ['contains', 'kit/kit.wgsl', 'kit/kit.wgsl::main', 8],
    ],
    references: [
      // Only a call that is a statement counts, so `abs` and the calls in arguments are missing.
      ['calls', 'kit/kit.wgsl::helper', 'workgroupBarrier', '7:33'],
      ['calls', 'kit/kit.wgsl::main', 'helper', '9:31'],
      ['calls', 'kit/kit.wgsl::main', 'storageBarrier', '9:69'],
    ],
  });
});
