import * as Schema from 'effect/Schema';

export function strictStruct<Fields extends Schema.Struct.Fields>(fields: Fields) {
  const shape = Schema.Struct(fields);
  return Schema.StructWithRest(shape, [Schema.Record(Schema.String, Schema.Unknown)]).check(
    Schema.makeFilter(value => Object.keys(value).every(key => Object.hasOwn(fields, key)), {
      toJsonSchema: () => ({ propertyNames: { enum: Object.keys(fields) } }),
    }),
  ).pipe(Schema.decodeTo(shape));
}
