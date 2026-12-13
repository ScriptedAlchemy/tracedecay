import { ProviderInstanceId } from '@t3tools/contracts';
import * as Schema from 'effect/Schema';

export const ModelTarget = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(256)),
});
export const Model = Schema.Struct({
  ...ModelTarget.fields,
  source: Schema.optionalKey(Schema.Literal('provider')),
});
type Selection = typeof Model.Type;

// V4 treats modelSelection as consent to use an HTTP generator. A decoder
// that strips unknown fields must never turn a provider choice into that consent.
export const providerFields = {
  providerSelection: Schema.Struct({ ...Model.fields, source: Schema.Literal('provider') }),
  modelSelection: Schema.optionalKey(Schema.Never),
};
export const generatorFields = {
  providerSelection: Schema.optionalKey(Schema.Never),
  modelSelection: Schema.Struct({ ...Model.fields, source: Schema.optionalKey(Schema.Never) }),
};
export const storeModel = ({ instanceId, model, source }: Selection) =>
  source === 'provider' ? { providerSelection: { instanceId, model, source } } : { modelSelection: { instanceId, model } };

export const configuredModel = (stored: ReturnType<typeof storeModel>): Selection =>
  stored.providerSelection ?? stored.modelSelection;

export const sameModel = (left: Selection, right: Selection) =>
  left.source === right.source && left.instanceId === right.instanceId && left.model === right.model;
