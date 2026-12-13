import { defineComposerContextCodec, type ComposerContextValue } from '@t3tools/plugin-api/ui';
import * as Schema from 'effect/Schema';

export const backgroundComposerPayload = Schema.Struct({
  kind: Schema.Literals(['decision', 'summary']),
  localId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),
  title: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200)),
  text: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(60_000)),
  sourceId: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(2_048)),
  sourceRevision: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(2_048)),
}).check(Schema.makeFilter(value => JSON.stringify(value).length <= 64_000));

export type BackgroundComposerPayload = typeof backgroundComposerPayload.Type;

export function prepareBackgroundComposerContext(payload: BackgroundComposerPayload): ComposerContextValue {
  const source = Object.freeze({ sourceId: payload.sourceId, sourceRevision: payload.sourceRevision });
  return Object.freeze({
    text: payload.text,
    sources: Object.freeze([source]),
  });
}

export const backgroundComposerCodec = defineComposerContextCodec({
  schemaVersion: 1,
  payload: backgroundComposerPayload,
  prepare: prepareBackgroundComposerContext,
});
