import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { isOptional } from 'effect/SchemaAST';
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
const property = (input: { readonly [key: string]: unknown }, name: string) => object(object(input.properties)[name]);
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
const strings = Schema.decodeUnknownSync(Schema.Array(Schema.String));

function inputSchema(name: string) {
  const schema = object(named(describeOperations().operations, name).inputSchema);
  assert.equal(schema.type, 'object', `${name} input must be an object`);
  assert.equal(schema.additionalProperties, false, `${name} input must disallow excess properties`);
  return schema;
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
  return inputSchema(name);
}

test('file-impact accepts a file and bounded symbol in a closed object', () => {
  const input = checkObjectInput('file-impact', { path: 'src/lib.rs', symbol: 'target' }, [
    ['rejects a 257-character symbol', { symbol: 'x'.repeat(257) }],
  ]);
  assert.equal(property(input, 'symbol').maxLength, 256);
});

test('project-code accepts only declared operations and bounds the tests query depth', () => {
  const input = checkObjectInput('project-code', { operation: 'tests', symbol: { name: 'greet' }, depth: 2 }, [
    ['rejects depth 5 for tests', { depth: 5 }],
    ['rejects an unknown operation', { operation: 'unknown-operation' }],
  ]);
  const tests = objects(property(input, 'depth').anyOf).find(({ description }) => /\btests\b/.test(String(description)));
  assert.ok(tests, 'describes the depth of the tests query');
  const depth = integerBounds(tests);
  assert.partialDeepStrictEqual(depth, { type: 'integer', maximum: 4 });
  assert.equal(depth.minimum ?? Number(depth.exclusiveMinimum) + 1, 1);
});

test('source accepts a relative symbol selector and a bounded byte limit', () => {
  const symbol = { name: 'greet', filePath: 'src/a.ts', line: 3 };
  const input = checkObjectInput('source', { symbol, maxBytes: 4096 }, [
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
  const input = checkObjectInput('survey', { directory: '', offset: 0, branches: false }, [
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
  const described = strings(property(inputSchema('project-code'), 'operation').enum);
  assert.deepEqual(described.toSorted(), sortedSet(declared));
});

type Member = { fields: Schema.Struct.Fields & { operation: Schema.Literal<string> } };
const members = (input: object): readonly Member[] =>
  'members' in input ? (input.members as readonly object[]).flatMap(members) : [input as Member];

test('each operation is described with exactly the fields that its decoder requires and allows', () => {
  for (const name of ['project-code', 'decisions', 'conversation', 'automation']) {
    const { input } = named(operations, name);
    assert.ok(input);
    const schema = inputSchema(name);
    const required = new Set(strings(schema.required));
    const described = new Map(String(property(schema, 'operation').description).split('brackets. ')[1]!.slice(0, -1).split('; ')
      .map(entry => {
        const [operation = '', shapes = ''] = entry.split(': ');
        return [operation, shapes.split(' or ').map(shape => {
          const [, needed, optional] = /^([^[]*?) ?(?:\[(.*)\])?$/.exec(shape)!;
          return { needed: needed ? needed.split(', ') : [], optional: optional ? optional.split(', ') : [] };
        })] as const;
      }));
    assert.deepEqual([...described.keys()], strings(property(schema, 'operation').enum), name);
    for (const member of members(input)) {
      const operation = member.fields.operation.literal;
      const needed = Object.keys(member.fields).filter(key => !isOptional(Schema.toEncoded(member.fields[key]!).ast));
      assert.ok(described.get(operation)?.some(shape => {
        const all = new Set(['operation', ...required, ...shape.needed]);
        return needed.length === all.size && needed.every(key => all.has(key)) &&
          shape.optional.every(key => Object.hasOwn(member.fields, key));
      }), `${name} ${operation} needs ${needed.join(', ')}`);
    }
  }
});
