const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, read } = require('../support.cjs');

// Metal has the grammar and the rules of C++, so cpp.cjs covers what both share.
const SHADER = `#include <metal_stdlib>
using namespace metal;

struct VertexIn {
    float3 position [[attribute(0)]];
    float2 uv [[attribute(1)]];
};

struct VertexOut {
    float4 position [[position]];
    float2 uv;
};

namespace lighting {
    float lambert(float3 normal, float3 light) {
        return max(dot(normal, light), 0.0f);
    }
}

class Material {
public:
    float roughness;
    float shade(float3 normal, float3 light) const {
        return lighting::lambert(normal, light) * (1.0f - roughness);
    }
};
`;

test('metal_dispatches_on_its_extension', async () => {
  // C++ would give the same rows, so only the name of the parser tells them apart.
  const file = await read('shaders/lit.metal', 'float lit() { return 1.0f; }\n');
  assert.equal(file.language, 'Metal');
  assert.deepEqual(file.names('function'), ['lit']);
});

test('metal_extracts_cpp_structure_through_the_medium_bundle_grammar', async () => {
  const file = await extract('shader.metal', SHADER);
  const names = {
    file: ['shader.metal'],
    struct: ['VertexIn', 'VertexOut'],
    field: ['position', 'uv', 'position', 'uv', 'roughness'],
    namespace: ['lighting'],
    function: ['lambert'],
    class: ['Material'],
    method: ['shade'],
  };
  for (const [kind, expected] of Object.entries(names)) assert.deepEqual(file.names(kind), expected, kind);
  const shade = file.node('shade', 'method');
  assert.equal(shade.qualifiedName, 'shader.metal::Material::shade');
  assert.deepEqual(file.calls(shade), ['lighting::lambert']);
});

test('metal_indexes_the_rows_of_its_own_extraction', async () => {
  // There is one way to read a file now, so this says that a second read gives the same rows.
  const { heapBytes, ...first } = await extract('shader.metal', SHADER);
  const { heapBytes: _, ...second } = await extract('shader.metal', SHADER);
  assert.deepEqual(second, first);
});

test('a file has the rows that C++ gives the same source', async () => {
  const rows = async path => JSON.parse(JSON.stringify((await extract(path, SHADER)).everything()).replaceAll(path, 'shader'));
  assert.deepEqual(await rows('shader.metal'), await rows('shader.cpp'));
});

// Every row that a small file has.
test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit/kit.metal', `#include <metal_stdlib>
using namespace metal;

constant float SCALE = 2.0f;

struct Light {
	float3 tint [[attribute(0)]];
	float on;
};

vertex float4 project(uint id [[vertex_id]], constant Light *lights [[buffer(0)]]) {
	return float4(lights[id].tint, 1.0f);
}

kernel void fill(texture2d<float, access::write> image [[texture(0)]], uint2 at [[thread_position_in_grid]]) {
	image.write(saturate(float4(SCALE)), at);
}
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit/kit.metal', 'kit/kit.metal', 'public', '0:0-16:0', null],
      ['include', 'kit/kit.metal::metal_stdlib', 'metal_stdlib', 'public', '0:0-1:0', '#include <metal_stdlib>'],
      ['use', 'kit/kit.metal::metal', 'metal', 'public', '1:0-1:22', 'using namespace metal'],
      ['static', 'kit/kit.metal::SCALE', 'SCALE', 'public', '3:0-3:28', 'constant float SCALE = 2.0f'],
      ['struct', 'kit/kit.metal::Light', 'Light', 'public', '5:0-8:1', 'struct Light'],
      ['field', 'kit/kit.metal::Light::tint', 'tint', 'public', '6:1-6:30', 'float3 tint [[attribute(0)]]'],
      ['field', 'kit/kit.metal::Light::on', 'on', 'public', '7:1-7:10', 'float on'],
      ['function', 'kit/kit.metal::project', 'project', 'public', '10:0-12:1', 'vertex float4 project(uint id [[vertex_id]], constant Light *lights [[buffer(0)]])'],
      ['function', 'kit/kit.metal::fill', 'fill', 'public', '14:0-16:1', 'kernel void fill(texture2d<float, access::write> image [[texture(0)]], uint2 at [[thread_position_in_grid]])'],
    ],
    edges: [
      ['contains', 'kit/kit.metal', 'kit/kit.metal::metal_stdlib', 0],
      ['contains', 'kit/kit.metal', 'kit/kit.metal::metal', 1],
      ['contains', 'kit/kit.metal', 'kit/kit.metal::SCALE', 3],
      ['contains', 'kit/kit.metal', 'kit/kit.metal::Light', 5],
      ['contains', 'kit/kit.metal::Light', 'kit/kit.metal::Light::tint', 6],
      ['contains', 'kit/kit.metal::Light', 'kit/kit.metal::Light::on', 7],
      ['contains', 'kit/kit.metal', 'kit/kit.metal::project', 10],
      ['contains', 'kit/kit.metal', 'kit/kit.metal::fill', 14],
    ],
    references: [
      ['calls', 'kit/kit.metal::project', 'float4', '11:8'],
      ['calls', 'kit/kit.metal::fill', 'image.write', '15:1'],
      ['calls', 'kit/kit.metal::fill', 'saturate', '15:13'],
      ['calls', 'kit/kit.metal::fill', 'float4', '15:22'],
    ],
    lost: [
      // The C++ grammar does not know the address space `constant` of a variable.
      'retained parse incomplete: [SyntaxErrors]; first Error at 4:10',
    ],
  });
});
