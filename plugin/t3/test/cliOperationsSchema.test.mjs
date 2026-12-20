import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as Schema from 'effect/Schema';
import { describeOperations, operations, options } from '../src/core/cliOperations.ts';
import { ProjectCodeQuery } from '../src/core/projectCode.ts';

const strict = { onExcessProperty: 'error' };
const sortedSet = values => [...new Set(values)].sort();
const operationLiterals = branch => {
  const discriminator = branch.properties.operation;
  return discriminator.enum ?? [discriminator.const];
};

function inputBranches(name) {
  const { inputSchema } = describeOperations().operations.find(operation => operation.name === name);
  const branches = inputSchema.anyOf ?? inputSchema.oneOf ?? [inputSchema];
  assert.ok(branches.length > 0, `${name} must describe at least one input shape`);
  for (const branch of branches) {
    assert.equal(branch.type, 'object', `${name} input must be an object`);
    assert.equal(branch.additionalProperties, false, `${name} input must disallow excess properties`);
  }
  return branches;
}

function checkObjectInput(name, sample, invalid) {
  const { input } = operations.find(operation => operation.name === name);
  const decode = Schema.decodeUnknownSync(input, strict);
  assert.deepEqual(decode(sample), sample);
  assert.throws(() => decode({ ...sample, extra: true }), Schema.SchemaError, 'rejects excess properties');
  for (const [description, changes] of invalid) {
    assert.throws(() => decode({ ...sample, ...changes }), Schema.SchemaError, description);
  }
  return inputBranches(name);
}

test('file-impact accepts a file and bounded symbol in a closed object', () => {
  const [input] = checkObjectInput('file-impact', { path: 'src/lib.rs', symbol: 'target' }, [
    ['rejects a 257-character symbol', { symbol: 'x'.repeat(257) }],
  ]);
  assert.equal(input.properties.symbol.maxLength, 256);
});

test('project-code accepts only declared operations and bounds the tests query depth', () => {
  const branches = checkObjectInput('project-code', { operation: 'tests', symbol: { name: 'greet' }, depth: 2 }, [
    ['rejects depth 5 for tests', { depth: 5 }],
    ['rejects an unknown operation', { operation: 'unknown-operation' }],
  ]);
  const tests = branches.find(branch => operationLiterals(branch).includes('tests'));
  assert.ok(tests, 'describes the tests query');
  assert.partialDeepStrictEqual(tests.properties.depth, { type: 'integer', exclusiveMinimum: 0, maximum: 4 });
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
  assert.partialDeepStrictEqual(input.properties.maxBytes, { type: 'integer', minimum: 1, maximum: 65_536 });
  assert.equal(input.properties.symbol.additionalProperties, false);
});

test('survey accepts the root directory and requires a nonnegative offset', () => {
  const [input] = checkObjectInput('survey', { directory: '', offset: 0, branches: false }, [
    ['rejects a negative offset', { offset: -1 }],
  ]);
  assert.partialDeepStrictEqual(input.properties.offset, { type: 'integer', minimum: 0 });
});

test('deadline-ms is an integer with inclusive bounds in the decoder and discovery schema', () => {
  const { value } = options.find(option => option.name === 'deadline-ms');
  const decode = Schema.decodeUnknownSync(value, strict);
  for (const valid of [1, 600_000]) assert.equal(decode(valid), valid);
  for (const invalid of [0, 600_001, 1.5, { value: 1, extra: true }]) {
    assert.throws(() => decode(invalid), Schema.SchemaError, `rejects ${JSON.stringify(invalid)}`);
  }
  const { valueSchema } = describeOperations().options.find(option => option.name === 'deadline-ms');
  assert.partialDeepStrictEqual(valueSchema, { type: 'integer', maximum: 600_000 });
  // An integer bound of 1 may be published as minimum 1 or exclusiveMinimum 0.
  assert.equal(valueSchema.minimum ?? valueSchema.exclusiveMinimum + 1, 1);
});

test('the discovery document round-trips through JSON in less than 65536 bytes', () => {
  const document = describeOperations();
  const json = JSON.stringify(document);
  assert.deepEqual(JSON.parse(json), document);
  const bytes = Buffer.byteLength(json);
  assert.ok(bytes < 65_536, `discovery document uses ${bytes} bytes`);
});

test('project-code discovery enumerates the authoritative ProjectCodeQuery discriminators', () => {
  const declared = ProjectCodeQuery.members.flatMap(({ fields: { operation } }) =>
    operation.literals ?? [operation.literal]);
  const described = inputBranches('project-code').flatMap(operationLiterals);
  assert.deepEqual(sortedSet(described), sortedSet(declared));
});
