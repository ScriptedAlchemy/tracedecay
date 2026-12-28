import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { describeOperations, operations, options } from '../../src/core/cliOperations.ts';
import { ProjectCodeQuery } from '../../src/core/projectCode.ts';

// A discovered schema is JSON, so each test parses the part it reads.
const JsonObject = Schema.Record(Schema.String, Schema.Unknown);
const object = Schema.decodeUnknownSync(JsonObject);
const objects = Schema.decodeUnknownSync(Schema.Array(JsonObject));
const integerBounds = Schema.decodeUnknownSync(Schema.Struct({
  type: Schema.String, minimum: Schema.optionalKey(Schema.Number),
  exclusiveMinimum: Schema.optionalKey(Schema.Number), maximum: Schema.optionalKey(Schema.Number),
}));
const discriminated = Schema.decodeUnknownSync(Schema.Struct({
  operation: Schema.Struct({ enum: Schema.optionalKey(Schema.Array(Schema.String)), const: Schema.optionalKey(Schema.String) }),
}));
const property = (branch: { readonly [key: string]: unknown }, name: string) => object(object(branch.properties)[name]);
const runSync = Effect.runSyncWith(Context.makeUnsafe<unknown>(new Map()));
// The registry types its inputs as Schema.Top, so a decoder may name services. None needs one.
function decoder(schema: Schema.Top) {
  const decode = Schema.decodeUnknownEffect(schema, { onExcessProperty: 'error' });
  return (input: unknown) => runSync(decode(input));
}
function named<Row extends { readonly name: string }>(rows: readonly Row[], name: string): Row {
  const row = rows.find(row => row.name === name);
  assert.ok(row, `${name} is not registered`);
  return row;
}
const sortedSet = (values: readonly string[]) => [...new Set(values)].sort();
const operationLiterals = (branch: { readonly [key: string]: unknown }) => {
  const discriminator = discriminated(branch.properties).operation;
  return discriminator.enum ?? (discriminator.const === undefined ? [] : [discriminator.const]);
};

function inputBranches(name: string) {
  const inputSchema = object(named(describeOperations().operations, name).inputSchema);
  const branches = objects(inputSchema.anyOf ?? inputSchema.oneOf ?? [inputSchema]);
  assert.ok(branches.length > 0, `${name} must describe at least one input shape`);
  for (const branch of branches) {
    assert.equal(branch.type, 'object', `${name} input must be an object`);
    assert.equal(branch.additionalProperties, false, `${name} input must disallow excess properties`);
  }
  return branches;
}

function checkObjectInput(name: string, sample: object, invalid: readonly (readonly [description: string, changes: object])[]) {
  const { input } = named(operations, name);
  assert.ok(input);
  const decode = decoder(input);
  assert.deepEqual(decode(sample), sample);
  assert.throws(() => decode({ ...sample, extra: true }), Schema.SchemaError, 'rejects excess properties');
  for (const [description, changes] of invalid) {
    assert.throws(() => decode({ ...sample, ...changes }), Schema.SchemaError, description);
  }
  const [first, ...rest] = inputBranches(name);
  assert.ok(first);
  return [first, ...rest] as const;
}

test('file-impact accepts a file and bounded symbol in a closed object', () => {
  const [input] = checkObjectInput('file-impact', { path: 'src/lib.rs', symbol: 'target' }, [
    ['rejects a 257-character symbol', { symbol: 'x'.repeat(257) }],
  ]);
  assert.equal(property(input, 'symbol').maxLength, 256);
});

test('project-code accepts only declared operations and bounds the tests query depth', () => {
  const branches = checkObjectInput('project-code', { operation: 'tests', symbol: { name: 'greet' }, depth: 2 }, [
    ['rejects depth 5 for tests', { depth: 5 }],
    ['rejects an unknown operation', { operation: 'unknown-operation' }],
  ]);
  const tests = branches.find(branch => operationLiterals(branch).includes('tests'));
  assert.ok(tests, 'describes the tests query');
  const depth = integerBounds(property(tests, 'depth'));
  assert.partialDeepStrictEqual(depth, { type: 'integer', maximum: 4 });
  assert.equal(depth.minimum ?? Number(depth.exclusiveMinimum) + 1, 1);
});

test('source accepts a relative symbol selector and a bounded byte limit', () => {
  const symbol = { name: 'greet', filePath: 'src/a.ts', line: 3 };
  const [input] = checkObjectInput('source', { symbol, maxBytes: 4096 }, [
    ['rejects a zero-byte limit', { maxBytes: 0 }],
    ['rejects a byte limit above 65536', { maxBytes: 65_537 }],
    ['rejects a parent-relative file path', { symbol: { ...symbol, filePath: '../x' } }],
    ['rejects a zero line number', { symbol: { ...symbol, line: 0 } }],
    ['rejects an undeclared selector field', { symbol: { ...symbol, extra: true } }],
  ]);
  assert.partialDeepStrictEqual(property(input, 'maxBytes'), { type: 'integer', minimum: 1, maximum: 65_536 });
  assert.equal(property(input, 'symbol').additionalProperties, false);
});

test('survey accepts the root directory and requires a nonnegative offset', () => {
  const [input] = checkObjectInput('survey', { directory: '', offset: 0, branches: false }, [
    ['rejects a negative offset', { offset: -1 }],
  ]);
  assert.partialDeepStrictEqual(property(input, 'offset'), { type: 'integer', minimum: 0 });
});

test('deadline-ms is an integer with inclusive bounds in the decoder and discovery schema', () => {
  const { value } = named(options, 'deadline-ms');
  assert.ok(value);
  const decode = decoder(value);
  for (const valid of [1, 600_000]) assert.equal(decode(valid), valid);
  for (const invalid of [0, 600_001, 1.5, { value: 1, extra: true }]) {
    assert.throws(() => decode(invalid), Schema.SchemaError, `rejects ${JSON.stringify(invalid)}`);
  }
  const valueSchema = integerBounds(named(describeOperations().options, 'deadline-ms').valueSchema);
  assert.partialDeepStrictEqual(valueSchema, { type: 'integer', maximum: 600_000 });
  // An integer bound of 1 may be published as minimum 1 or exclusiveMinimum 0.
  assert.equal(valueSchema.minimum ?? Number(valueSchema.exclusiveMinimum) + 1, 1);
});

test('the discovery document round-trips through JSON in less than 65536 bytes', () => {
  const document = describeOperations();
  const json = JSON.stringify(document);
  assert.deepEqual(JSON.parse(json), document);
  const bytes = Buffer.byteLength(json);
  assert.ok(bytes < 65_536, `discovery document uses ${bytes} bytes`);
});

test('project-code discovery enumerates the authoritative ProjectCodeQuery discriminators', () => {
  const declared = ProjectCodeQuery.members.map(({ fields: { operation } }) => operation.literal);
  const described = inputBranches('project-code').flatMap(operationLiterals);
  assert.deepEqual(sortedSet(described), sortedSet(declared));
});
