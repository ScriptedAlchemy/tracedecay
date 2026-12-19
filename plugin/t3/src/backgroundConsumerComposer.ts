import { COMPOSER_CONTEXT_LABEL_MAX_CHARS } from '@t3tools/contracts';
import { defineComposerContextCodec, type ComposerContextValue } from '@t3tools/plugin-api/ui';
import * as Schema from 'effect/Schema';
import { adoptedRecallCommand, adoptedRecallLimit, readAdoptedDecisions } from './adoption/readDefinition.ts';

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

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const revision = Schema.Int.check(Schema.isGreaterThan(0));
const selectableId = Schema.String.check(Schema.isPattern(/^[^\s\p{Cc}\p{Cf}]{1,256}$/u));
const isSelectableId = Schema.is(selectableId);
const selectedFact = Schema.fromJsonString(Schema.Struct({
  id: selectableId,
  revision,
  index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  digest, handoffDigest: digest, collectionRevision: revision,
}));

export const backgroundComposerCodec = defineComposerContextCodec({
  schemaVersion: 1,
  payload: Schema.Union([selectedFact, backgroundComposerPayload]),
  action: {
    label: 'Attach adopted decision',
    async search({ scope, query, invoke, signal }) {
      signal.throwIfAborted();
      if (!query.trim() || query.length > 256) return [];
      const result = await invoke(readAdoptedDecisions, { recall: { query: query.trim(), limit: adoptedRecallLimit } });
      signal.throwIfAborted();
      if (!result.ok || result.value.state !== 'matches' || result.value.adoption.source.projectId !== scope.projectId)
        throw new Error('Decision search unavailable.');
      const { digest, handoffDigest, collectionRevision } = result.value.adoption;
      return result.value.matches.flatMap(({ id, index, revision }) => {
        const label = id + ' · revision ' + revision;
        if (!isSelectableId(id) || label.length > COMPOSER_CONTEXT_LABEL_MAX_CHARS) return [];
        return [{ label, reference: JSON.stringify({ id, index, revision, digest, handoffDigest, collectionRevision }) }];
      });
    },
  },
  async prepare(payload, { scope, signal, invoke }) {
    signal.throwIfAborted();
    if ('text' in payload) {
      if (invoke) throw new Error('A cited request requires a selection.');
      return prepareBackgroundComposerContext(payload);
    }
    if (!invoke || !scope.projectId || !scope.threadId) throw new Error('A live thread is required.');
    const { digest, index, id, revision, handoffDigest, collectionRevision } = payload;
    const result = await invoke(readAdoptedDecisions, { recall: { digest, index } });
    signal.throwIfAborted();
    const hit = result.ok && result.value.state === 'recalled' ? result.value : null;
    if (!hit || hit.index !== index || hit.id !== id || hit.revision !== revision ||
      hit.adoption.source.projectId !== scope.projectId || hit.adoption.digest !== digest ||
      hit.adoption.handoffDigest !== handoffDigest || hit.adoption.collectionRevision !== collectionRevision ||
      !hit.evidenceRevision.trim() || !hit.sources.length || hit.sources.some(ref => ref.threadId !== scope.threadId))
      throw new Error('The selected decision is no longer available.');
    // Only the host contributor can deliver the body after checking the persisted user request.
    return {
      text: adoptedRecallCommand(id) + ' --cited',
      sources: [{ sourceId: 'adopted-decisions/' + id,
        sourceRevision: [digest, handoffDigest, collectionRevision, revision, hit.evidenceRevision].join(':') }],
    };
  },
});
