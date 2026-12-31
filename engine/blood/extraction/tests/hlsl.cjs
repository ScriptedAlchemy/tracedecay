const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, readsInPlace } = require('../support.cjs');

test('constant buffers own their fields with and without a register binding', async () => {
  const file = await extract('buffers.hlsl', `cbuffer Params { float power; };
cbuffer Bound : register(b0) /* binding */ {
  float intensity;
};
float shade() { return saturate(power); }
`);
  assert.deepEqual(file.nodes.slice(1).map(node => [
    node.kind, node.name, node.visibility, node.startLine, node.endLine, node.endColumn, node.signature,
  ]), [
    ['struct', 'Params', 'public', 0, 0, 31, 'cbuffer'],
    ['field', 'power', 'public', 0, 0, 29, 'float power'],
    ['struct', 'Bound', 'public', 1, 3, 1, 'cbuffer'],
    ['field', 'intensity', 'public', 2, 2, 18, 'float intensity'],
    ['function', 'shade', 'public', 4, 4, 41, 'float shade()'],
  ]);
  assert.deepEqual(file.pairs('contains'), [
    ['buffers.hlsl', 'Params'], ['Params', 'power'], ['buffers.hlsl', 'Bound'], ['Bound', 'intensity'],
    ['buffers.hlsl', 'shade'],
  ]);
  assert.deepEqual(file.callsByOwner(), [['function', 'shade', 4, ['saturate']]]);
});

test('hlsl_keeps_struct_fields_and_body_calls_with_their_owners', async () => {
  const file = await extract('light.hlsl', `struct Light { float3 tint; float weights[2]; };
float shade(float x);
float shade(float x) { return saturate(abs(x)); }
[numthreads(8, 1, 1)]
void main() { shade(1.0); }
`);
  assert.deepEqual(file.nodes.filter(node => node.kind !== 'file').map(node => [node.kind, node.name, node.signature]), [
    ['struct', 'Light', null],
    ['field', 'tint', 'float3 tint'],
    ['field', 'weights', 'float weights[2]'],
    ['function', 'shade', 'float shade(float x)'],
    ['function', 'main', '[numthreads(8, 1, 1)]\nvoid main()'],
  ]);
  assert.deepEqual(file.pairs('contains'), [
    ['light.hlsl', 'Light'], ['Light', 'tint'], ['Light', 'weights'], ['light.hlsl', 'shade'], ['light.hlsl', 'main'],
  ]);
  assert.deepEqual(file.callsByOwner(), [
    ['function', 'shade', 2, ['saturate', 'abs']], ['function', 'main', 3, ['shade']],
  ]);
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', () =>
  readsInPlace('region.hlsl', 'float tiny() { return 1.0; }\n', line =>
    ['function', 'region.hlsl::tiny', 'tiny', 'public', `${line}:0-${line}:28`, 'float tiny()']));

test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit/kit.hlsl', `#include "common.hlsl"
#include COMMON
#define LIMIT 8
#define SQUARE(x) ((x) * (x))
struct Light { float3 tint, glow; float weights[2]; };
struct Lamp { float on; } lamp;
static const float SCALE = 2.0;
const float bound = 1.0;
Texture2D<float4> albedo : register(t0);
float2 pair[2] = { a, b };
float bias = 0.5;
float table[4];
float fade(float x);
float fade(float x) : SV_Target { return saturate(x * SCALE); }
float Kit::outside() { return fade(1.0); }
[numthreads(8, 1, 1)]
void main() { fade(bias); }
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit/kit.hlsl', 'kit/kit.hlsl', 'public', '0:0-16:0', null],
      // Includes have no node. A macro with parameters has no row at all.
      ['const', 'kit/kit.hlsl::LIMIT', 'LIMIT', 'public', '2:0-3:0', '#define LIMIT 8'],
      // A struct has no signature.
      ['struct', 'kit/kit.hlsl::Light', 'Light', 'public', '4:0-4:53', null],
      ['field', 'kit/kit.hlsl::Light::tint', 'tint', 'public', '4:15-4:33', 'float3 tint, glow'],
      ['field', 'kit/kit.hlsl::Light::weights', 'weights', 'public', '4:34-4:51', 'float weights[2]'],
      ['struct', 'kit/kit.hlsl::Lamp', 'Lamp', 'public', '5:0-5:25', null],
      ['field', 'kit/kit.hlsl::Lamp::on', 'on', 'public', '5:14-5:23', 'float on'],
      ['const', 'kit/kit.hlsl::SCALE', 'SCALE', 'public', '6:0-6:31', 'static const float SCALE = 2.0'],
      ['const', 'kit/kit.hlsl::bound', 'bound', 'public', '7:0-7:24', 'const float bound = 1.0'],
      // Only constants are public.
      ['static', 'kit/kit.hlsl::albedo', 'albedo', 'private', '8:0-8:40', 'Texture2D<float4> albedo : register(t0)'],
      ['static', 'kit/kit.hlsl::pair', 'pair', 'private', '9:0-9:26', 'float2 pair[2] = { a, b }'],
      ['static', 'kit/kit.hlsl::bias', 'bias', 'private', '10:0-10:17', 'float bias = 0.5'],
      ['static', 'kit/kit.hlsl::table', 'table', 'private', '11:0-11:15', 'float table[4]'],
      // A prototype has no row.
      ['function', 'kit/kit.hlsl::fade', 'fade', 'public', '13:0-13:63', 'float fade(float x) : SV_Target'],
      ['function', 'kit/kit.hlsl::Kit::outside', 'Kit::outside', 'public', '14:0-14:42', 'float Kit::outside()'],
      ['function', 'kit/kit.hlsl::main', 'main', 'public', '15:0-16:27', '[numthreads(8, 1, 1)]\nvoid main()'],
    ],
    edges: [
      ['contains', 'kit/kit.hlsl', 'kit/kit.hlsl::LIMIT', 2],
      ['contains', 'kit/kit.hlsl', 'kit/kit.hlsl::Light', 4],
      ['contains', 'kit/kit.hlsl::Light', 'kit/kit.hlsl::Light::tint', 4],
      ['contains', 'kit/kit.hlsl::Light', 'kit/kit.hlsl::Light::weights', 4],
      ['contains', 'kit/kit.hlsl', 'kit/kit.hlsl::Lamp', 5],
      ['contains', 'kit/kit.hlsl::Lamp', 'kit/kit.hlsl::Lamp::on', 5],
      ['contains', 'kit/kit.hlsl', 'kit/kit.hlsl::SCALE', 6],
      ['contains', 'kit/kit.hlsl', 'kit/kit.hlsl::bound', 7],
      ['contains', 'kit/kit.hlsl', 'kit/kit.hlsl::albedo', 8],
      ['contains', 'kit/kit.hlsl', 'kit/kit.hlsl::pair', 9],
      ['contains', 'kit/kit.hlsl', 'kit/kit.hlsl::bias', 10],
      ['contains', 'kit/kit.hlsl', 'kit/kit.hlsl::table', 11],
      ['contains', 'kit/kit.hlsl', 'kit/kit.hlsl::fade', 13],
      ['contains', 'kit/kit.hlsl', 'kit/kit.hlsl::Kit::outside', 14],
      ['contains', 'kit/kit.hlsl', 'kit/kit.hlsl::main', 15],
    ],
    references: [
      // An include keeps its quotes.
      ['uses', 'kit/kit.hlsl', '"common.hlsl"', '0:0'],
      ['uses', 'kit/kit.hlsl', '<unknown>', '1:0'],
      ['calls', 'kit/kit.hlsl::fade', 'saturate', '13:41'],
      ['calls', 'kit/kit.hlsl::Kit::outside', 'fade', '14:30'],
      ['calls', 'kit/kit.hlsl::main', 'fade', '16:14'],
    ],
  });
});
