const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, fixture, readsInPlace } = require('../support.cjs');

// Uniforms, defines and global constants are constants. Stage inputs and outputs are fields beside the struct members.
test('test_glsl_declarations_by_kind', async () => {
  const file = await fixture('sample.glsl');
  file.assertNames({
    file: ['sample.glsl'],
    function: ['fresnelSchlick', 'distributionGGX', 'geometrySchlickGGX', 'calculatePointLight', 'main'],
    struct: ['PointLight', 'Material'],
    field: [
      'aPosition', 'aNormal', 'aTexCoord', 'vWorldPos', 'vNormal', 'vTexCoord', 'position', 'color', 'intensity', 'radius',
      'albedo', 'metallic', 'roughness',
    ],
    const: [
      'MAX_LIGHTS', 'uModelMatrix', 'uViewMatrix', 'uProjectionMatrix', 'uTime', 'uLights', 'uNumLights', 'uMaterial', 'PI',
    ],
  });
});

test('test_glsl_function_signatures', async () => {
  const file = await fixture('sample.glsl');
  assert.equal(file.node('distributionGGX').signature, 'float distributionGGX(vec3 N, vec3 H, float roughness)');
});

test('multidimensional arrays use the declarator name at every scope', async () => {
  const file = await extract('arrays.glsl', `uniform float a[2][N];
float data[2][3];
struct Box { float field[2][3]; };
`);
  assert.deepEqual(file.nodes.slice(1).map(node => [node.kind, node.name, node.signature]), [
    ['const', 'a', 'uniform float a[2][N]'],
    ['static', 'data', 'float data[2][3]'],
    ['struct', 'Box', 'struct Box { float field[2][3]; }'],
    ['field', 'field', 'float field[2][3]'],
  ]);
  assert.deepEqual(file.pairs('contains'), [
    ['arrays.glsl', 'a'], ['arrays.glsl', 'data'], ['arrays.glsl', 'Box'], ['Box', 'field'],
  ]);
});

test('test_glsl_contains_edges', async () => {
  const file = await fixture('sample.glsl');
  assert.deepEqual(file.pairs('contains').filter(([owner]) => owner !== 'sample.glsl'), [
    ['PointLight', 'position'], ['PointLight', 'color'], ['PointLight', 'intensity'], ['PointLight', 'radius'],
    ['Material', 'albedo'], ['Material', 'metallic'], ['Material', 'roughness'],
  ]);
  assert.deepEqual(file.members('sample.glsl'), [
    'MAX_LIGHTS', 'aPosition', 'aNormal', 'aTexCoord', 'vWorldPos', 'vNormal', 'vTexCoord', 'uModelMatrix', 'uViewMatrix',
    'uProjectionMatrix', 'uTime', 'PointLight', 'Material', 'uLights', 'uNumLights', 'uMaterial', 'PI', 'fresnelSchlick',
    'distributionGGX', 'geometrySchlickGGX', 'calculatePointLight', 'main',
  ]);
});

test('test_glsl_call_sites', async () => {
  const calls = (await fixture('sample.glsl')).calls();
  for (const name of ['fresnelSchlick', 'distributionGGX', 'geometrySchlickGGX', 'calculatePointLight']) {
    assert.ok(calls.includes(name), name);
  }
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', () =>
  readsInPlace('region.glsl', 'float tiny() { return 1.0; }\n', line =>
    ['function', 'region.glsl::tiny', 'tiny', 'public', `${line}:0-${line}:28`, 'float tiny()']));

test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit/kit.glsl', `#version 450
#include "common.glsl"
#include COMMON
#define LIMIT 8
#define SQUARE(x) ((x) * (x))
layout(location = 0) in vec3 position;
layout(location = 1) in vec2 corners[4];
varying vec2 passed;
attribute vec3 normal;
out vec4 color;
uniform mat4 view;
const float SCALE = 2.0;
float bias = 0.5;
int steps[2];
struct Later;
struct Light {
	vec3 tint, glow;
	float weights[4];
};
struct Lamp { float on; } lamp;
layout(std140) uniform Block { mat4 model; } block;
float fade(float x);
float fade(float x) { return clamp(x, 0.0, SCALE); }
void main() { color = vec4(fade(bias)); }
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit/kit.glsl', 'kit/kit.glsl', 'public', '0:0-23:0', null],
      // Includes have no node. A macro with parameters has no row at all.
      ['const', 'kit/kit.glsl::LIMIT', 'LIMIT', 'public', '3:0-4:0', '#define LIMIT 8'],
      // What a stage reads or writes is a field of the file.
      ['field', 'kit/kit.glsl::position', 'position', 'public', '5:0-5:38', 'layout(location = 0) in vec3 position'],
      ['field', 'kit/kit.glsl::corners', 'corners', 'public', '6:0-6:40', 'layout(location = 1) in vec2 corners[4]'],
      ['field', 'kit/kit.glsl::passed', 'passed', 'public', '7:0-7:20', 'varying vec2 passed'],
      ['field', 'kit/kit.glsl::normal', 'normal', 'public', '8:0-8:22', 'attribute vec3 normal'],
      ['field', 'kit/kit.glsl::color', 'color', 'public', '9:0-9:15', 'out vec4 color'],
      ['const', 'kit/kit.glsl::view', 'view', 'public', '10:0-10:18', 'uniform mat4 view'],
      // Anything that no other stage sees is private.
      ['const', 'kit/kit.glsl::SCALE', 'SCALE', 'private', '11:0-11:24', 'const float SCALE = 2.0'],
      ['static', 'kit/kit.glsl::bias', 'bias', 'private', '12:0-12:17', 'float bias = 0.5'],
      ['static', 'kit/kit.glsl::steps', 'steps', 'private', '13:0-13:13', 'int steps[2]'],
      // `struct Later;` declares nothing. The signature of a struct is its whole text.
      ['struct', 'kit/kit.glsl::Light', 'Light', 'public', '15:0-18:1', 'struct Light {\n\tvec3 tint, glow;\n\tfloat weights[4];\n}'],
      ['field', 'kit/kit.glsl::Light::tint', 'tint', 'public', '16:1-16:17', 'vec3 tint, glow'],
      ['field', 'kit/kit.glsl::Light::weights', 'weights', 'public', '17:1-17:18', 'float weights[4]'],
      ['struct', 'kit/kit.glsl::Lamp', 'Lamp', 'public', '19:0-19:25', 'struct Lamp { float on; }'],
      ['field', 'kit/kit.glsl::Lamp::on', 'on', 'public', '19:14-19:23', 'float on'],
      // A block is one constant with the name of its type. Its members have no rows.
      ['const', 'kit/kit.glsl::Block', 'Block', 'public', '20:0-20:51', 'layout(std140) uniform Block { mat4 model; } block'],
      ['function', 'kit/kit.glsl::fade', 'fade', 'public', '21:0-21:20', 'float fade(float x)'],
      ['function', 'kit/kit.glsl::fade', 'fade', 'public', '22:0-22:52', 'float fade(float x)'],
      ['function', 'kit/kit.glsl::main', 'main', 'public', '23:0-23:41', 'void main()'],
    ],
    edges: [
      ['contains', 'kit/kit.glsl', 'kit/kit.glsl::LIMIT', 3],
      ['contains', 'kit/kit.glsl', 'kit/kit.glsl::position', 5],
      ['contains', 'kit/kit.glsl', 'kit/kit.glsl::corners', 6],
      ['contains', 'kit/kit.glsl', 'kit/kit.glsl::passed', 7],
      ['contains', 'kit/kit.glsl', 'kit/kit.glsl::normal', 8],
      ['contains', 'kit/kit.glsl', 'kit/kit.glsl::color', 9],
      ['contains', 'kit/kit.glsl', 'kit/kit.glsl::view', 10],
      ['contains', 'kit/kit.glsl', 'kit/kit.glsl::SCALE', 11],
      ['contains', 'kit/kit.glsl', 'kit/kit.glsl::bias', 12],
      ['contains', 'kit/kit.glsl', 'kit/kit.glsl::steps', 13],
      ['contains', 'kit/kit.glsl', 'kit/kit.glsl::Light', 15],
      ['contains', 'kit/kit.glsl::Light', 'kit/kit.glsl::Light::tint', 16],
      ['contains', 'kit/kit.glsl::Light', 'kit/kit.glsl::Light::weights', 17],
      ['contains', 'kit/kit.glsl', 'kit/kit.glsl::Lamp', 19],
      ['contains', 'kit/kit.glsl::Lamp', 'kit/kit.glsl::Lamp::on', 19],
      ['contains', 'kit/kit.glsl', 'kit/kit.glsl::Block', 20],
      ['contains', 'kit/kit.glsl', 'kit/kit.glsl::fade@21:0', 21],
      ['contains', 'kit/kit.glsl', 'kit/kit.glsl::fade@22:0', 22],
      ['contains', 'kit/kit.glsl', 'kit/kit.glsl::main', 23],
    ],
    references: [
      // An include keeps its quotes.
      ['uses', 'kit/kit.glsl', '"common.glsl"', '1:0'],
      ['uses', 'kit/kit.glsl', '<unknown>', '2:0'],
      ['calls', 'kit/kit.glsl::fade@22:0', 'clamp', '22:29'],
      ['calls', 'kit/kit.glsl::main', 'vec4', '23:22'],
      ['calls', 'kit/kit.glsl::main', 'fade', '23:27'],
    ],
  });
});
