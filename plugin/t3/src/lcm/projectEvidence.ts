import { OrchestrationV2ConversationMessageJson, OrchestrationV2RunJson } from '@t3tools/contracts';
import { type FeatureEvidence, FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { jsonDigest } from '../core/digest.ts';
import { isRetainableMessage } from '../core/messageText.ts';
import { recordReader } from '../recordReader.ts';
import { readWhole } from './turnEvidence.ts';
import type { ProjectSummaryRecord } from './projectDefinition.ts';

const decodeRun = Schema.decodeUnknownEffect(Schema.fromJsonString(OrchestrationV2RunJson));
const decodeMessage = Schema.decodeUnknownEffect(Schema.fromJsonString(OrchestrationV2ConversationMessageJson));
type Cited = Pick<Extract<typeof ProjectSummaryRecord.Type, { sources: unknown }>, 'runId' | 'threadId' | 'completedAt' | 'sources'>;
/**
 * The whole messages that each summary cites, as T3 holds them now. The citations tell which parts the model saw.
 * Null for a summary if a cited message or its turn changed or is gone. All of them must come from the
 * thread that `evidence` reads. The records come in batches and nothing else of the thread is read.
 */
export const readCited = Effect.fn('TraceDecay.readCitedMessages')(function* (
  evidence: FeatureEvidence['Service'], revision: string, summaries: readonly Cited[],
) {
  const runs = recordReader(evidence, 'run', revision);
  const messages = recordReader(evidence, 'message', revision);
  runs.want(summaries.map(({ runId }) => runId));
  messages.want(summaries.flatMap(({ sources }) => sources.map(({ messageId }) => messageId)));
  const one = Effect.fnUntraced(function* ({ runId, threadId, completedAt, sources }: Cited) {
    const run = yield* readWhole(runs, runId).pipe(Effect.flatMap(decodeRun));
    if (run.id !== runId || run.threadId !== threadId || run.status !== 'completed' || run.completedAt === null ||
        DateTime.toEpochMillis(run.completedAt) !== Date.parse(completedAt)) return null;
    const texts = [];
    for (const source of sources) {
      const message = yield* readWhole(messages, source.messageId).pipe(Effect.flatMap(decodeMessage));
      const { text } = message;
      if (message.id !== source.messageId || message.runId !== runId || message.threadId !== threadId || message.streaming ||
          jsonDigest(text) !== source.digest || !isRetainableMessage(text)) return null;
      texts.push({ text,
        // Attachments and added context never reach the model.
        textOnly: !message.attachments.length && message.context === undefined });
    }
    return texts;
  });
  return yield* Effect.forEach(summaries, summary => one(summary).pipe(
    // A moving thread is read again by the caller. Anything else cannot be verified.
    Effect.catchIf(error => !(error instanceof FeatureEvidenceError && error.reason === 'stale'), () => Effect.succeed(null))));
});
