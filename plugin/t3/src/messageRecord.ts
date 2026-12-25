import { OrchestrationV2ConversationMessageJson } from '@t3tools/contracts';
import { FeatureEvidence } from '@t3tools/plugin-api/feature-evidence';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';

const decodeMessage = Schema.decodeEffect(Schema.fromJsonString(OrchestrationV2ConversationMessageJson));
const pageSize = 8192;
const maxPages = 16;

/** One message of the invoking thread at one evidence revision. Undefined if it is too long to read whole. */
export const readMessage = Effect.fn('TraceDecay.readMessage')(function* (id: string, revision: string) {
  const evidence = yield* FeatureEvidence;
  let json = '';
  let offset = 0;
  for (let page = 0; page < maxPages; page++) {
    const part = yield* evidence.readRecord({ kind: 'message', id, revision, offset, limit: pageSize });
    if (part.revision !== revision) return undefined;
    json += part.json;
    if (part.completeness === 'complete' && part.nextOffset === null) return yield* decodeMessage(json);
    if (part.nextOffset === null || part.nextOffset <= offset) return undefined;
    offset = part.nextOffset;
  }
  return undefined;
});
