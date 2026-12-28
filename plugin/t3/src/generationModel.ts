import { FeatureProviderSelection } from '@t3tools/plugin-api/feature-generation';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';

// Consent binds the exact listed ID. Reject padding before the SDK decoder can trim it.
const { instanceId, model, revision } = FeatureProviderSelection.fields;
const target = { instanceId, model: Schema.toType(model).check(Schema.isTrimmed()) };
export const ProviderChoice = Schema.Struct({ ...target, revision });
const isChoice = Schema.is(ProviderChoice);

/** A successful empty list is distinct from a failed or unavailable invocation read. */
export const readProviderChoices = <E>(read: Effect.Effect<readonly FeatureProviderSelection[], E> | undefined) =>
  read ? read.pipe(Effect.map(choices => choices.filter(isChoice)), Effect.orElseSucceed(() => null)) : Effect.succeed(null);

/** T3 ended a request before this plugin's dispatch check, so no reservation is held and nothing
 * was sent. `not-started` covers every code this release does not know. */
export const generationRefusals = ['background-off', 'daily-limit', 'not-started'] as const;
export type GenerationRefusal = (typeof generationRefusals)[number];
const selection = Schema.Struct({
  ...target,
  source: Schema.optionalKey(Schema.Literal('provider')),
  revision: Schema.optionalKey(revision),
});
// Only the provider route can carry the host's account/configuration revision.
// Dropping it on an HTTP request could charge a different, same-ID generator.
export const Model = Schema.StructWithRest(selection, [Schema.Record(Schema.String, Schema.Unknown)]).check(
  Schema.makeFilter(value => Object.keys(value).every(key => Object.hasOwn(selection.fields, key)) &&
    (value.revision === undefined || value.source === 'provider'), {
    toJsonSchema: () => ({ propertyNames: { enum: Object.keys(selection.fields) }, dependentRequired: { revision: ['source'] } }),
  }),
).pipe(Schema.decodeTo(selection));
type Selection = typeof Model.Type;

// V4 treats modelSelection as consent to use an HTTP generator. A decoder
// that strips unknown fields must never turn a provider choice into that consent.
export const providerFields = {
  providerSelection: Schema.Struct({ ...selection.fields, source: Schema.Literal('provider') }),
  modelSelection: Schema.optionalKey(Schema.Never),
};
export const generatorFields = {
  providerSelection: Schema.optionalKey(Schema.Never),
  modelSelection: Schema.Struct({
    ...selection.fields, source: Schema.optionalKey(Schema.Never), revision: Schema.optionalKey(Schema.Never),
  }),
};
export const storeModel = ({ instanceId, model, source, revision }: Selection) =>
  source === 'provider'
    ? { providerSelection: { instanceId, model, source, ...(revision === undefined ? {} : { revision }) } }
    : { modelSelection: { instanceId, model } };

export const configuredModel = (stored: ReturnType<typeof storeModel>): Selection =>
  stored.providerSelection ?? stored.modelSelection;

export const sameProviderChoice = (left: FeatureProviderSelection, right: FeatureProviderSelection) =>
  left.instanceId === right.instanceId && left.model === right.model && left.revision === right.revision;
