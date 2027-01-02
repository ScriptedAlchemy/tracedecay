import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { isOptional } from 'effect/SchemaAST';

const strict = { onExcessProperty: 'error' } as const;
const Property = Schema.Record(Schema.String, Schema.Unknown);
const Shape = Schema.Struct({
  type: Schema.Literal('object'),
  properties: Schema.Record(Schema.String, Property),
  required: Schema.optionalKey(Schema.Array(Schema.String)),
  additionalProperties: Schema.Literal(false),
});
type Shape = typeof Shape.Type;
const Operation = Schema.Struct({ type: Schema.Literal('string'), enum: Schema.Tuple([Schema.String]) });
const Alternatives = Schema.Struct({ anyOf: Schema.NonEmptyArray(Shape) });
const readAlternatives = Schema.decodeUnknownSync(Alternatives, strict);
const readOperation = Schema.decodeUnknownSync(Operation, strict);

const quantified = (names: readonly string[], required: readonly string[]) => {
  const needed = names.filter(name => required.includes(name));
  const optional = names.filter(name => !required.includes(name));
  return [...(needed.length ? [needed.join(', ')] : []), ...(optional.length ? [`[${optional.join(', ')}]`] : [])].join(' ');
};

/** One closed object for the shapes of a request that `operation` tells apart. */
function mergeOperations(shapes: readonly Shape[]) {
  const requests = shapes.map(({ properties: { operation, ...properties }, required = [] }) =>
    ({ operation: readOperation(operation).enum[0], properties, required }));
  const names = [...new Set(requests.flatMap(({ properties }) => Object.keys(properties)))];
  const inAll = (name: string) => requests.every(({ properties }) => Object.hasOwn(properties, name));
  const required = names.filter(name => requests.every(request => request.required.includes(name)));
  // A field that every operation takes on the same terms needs no mention beside each of them.
  const shared = names.filter(name => required.includes(name) ||
    (inAll(name) && requests.every(request => !request.required.includes(name))));

  const fields = new Map<string, string[]>();
  for (const { operation, properties, required } of requests) {
    const own = quantified(Object.keys(properties).filter(name => !shared.includes(name)), required);
    fields.set(operation, [...(fields.get(operation) ?? []), own]);
  }
  const merged = names.map(name => {
    const variants = new Map<string, { schema: typeof Property.Type; operations: Set<string> }>();
    for (const { operation, properties } of requests) {
      const schema = properties[name];
      if (!schema) continue;
      const key = JSON.stringify(schema);
      const variant = variants.get(key) ?? { schema, operations: new Set() };
      variants.set(key, { ...variant, operations: variant.operations.add(operation) });
    }
    const [only, ...others] = variants.values();
    if (only && !others.length) return [name, only.schema] as const;
    return [name, { anyOf: [...variants.values()].map(({ schema, operations }) => ({
      ...schema, description: [`For ${[...operations].join(', ')}.`, schema.description].filter(Boolean).join(' '),
    })) }] as const;
  });
  return {
    type: 'object' as const,
    properties: {
      operation: {
        type: 'string', enum: [...fields.keys()],
        description: 'Each operation accepts only its own fields. Optional ones are in brackets. ' +
          [...fields].map(([operation, own]) => own.some(Boolean) ? `${operation}: ${own.join(' or ')}` : operation).join('; ') + '.',
      },
      ...Object.fromEntries(merged),
    },
    required: ['operation', ...required],
    additionalProperties: false,
  };
}

/**
 * The JSON Schema that describes a request to a host or a command line.
 *
 * Model providers refuse a tool whose schema has anyOf, oneOf or allOf beside its root, and hosts then drop the tool
 * or its arguments. So a request with several shapes is published as one object, and its decoder still enforces them.
 */
export function requestSchema(request: Schema.Top) {
  const { schema, definitions } = Schema.toJsonSchemaDocument(request, strict);
  return {
    ...('anyOf' in schema ? mergeOperations(readAlternatives(schema).anyOf) : schema),
    ...(Object.keys(definitions).length > 0 && { $defs: definitions }),
  };
}

type OperationShape = Schema.Decoder<unknown> & { readonly fields: Schema.Struct.Fields & { readonly operation: Schema.Literal<string> } };

/** Why no shape of a request accepts an input. A failed union decode also reports every unrelated operation. */
export function explainOperation(shapes: readonly OperationShape[], input: unknown) {
  const given = typeof input === 'object' && input !== null ? input : {};
  const operation = 'operation' in given ? given.operation : undefined;
  const own = shapes.filter(({ fields }) => fields.operation.literal === operation);
  if (!own.length) return `Choose an operation: ${[...new Set(shapes.map(({ fields }) => fields.operation.literal))].join(', ')}.`;
  const needs = ({ fields }: OperationShape) =>
    Object.keys(fields).filter(name => name !== 'operation' && !isOptional(Schema.toEncoded(fields[name]!).ast));
  const meant = own.length === 1 ? own : own.filter(shape => needs(shape).every(name => Object.hasOwn(given, name)));
  if (!meant.length) return `The ${operation} operation requires ${own.map(shape => needs(shape).join(', ')).join(' or ')}.`;
  return [...new Set(meant.flatMap(shape => {
    const decoded = Schema.decodeUnknownResult(shape, strict)(input);
    return Result.isFailure(decoded) ? [decoded.failure.message] : [];
  }))].join('\nor: ');
}
