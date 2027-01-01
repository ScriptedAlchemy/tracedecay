import { ThreadId } from '@t3tools/contracts';
import { FeatureEvidence, FeatureProjectEvidence } from '@t3tools/plugin-api/feature-evidence';
import { implementFeatureOperation } from '@t3tools/plugin-api/feature-server';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { jsonDigest } from './core/digest.ts';
import { isRetainableMessage } from './core/messageText.ts';
import { canRecall, loadFacts, readFactSettings } from './facts/host.ts';
import { threadSearchEvidence, type ThreadSearchSource } from './lcm/projectDefinition.ts';
import { summarySources } from './lcm/projectRead.ts';
import { readProjectSettingsSnapshot } from './lcm/projectSummaries.ts';
import { readMessage } from './messageRecord.ts';
import { indexTerms, wordTerms } from './recall/rank.ts';

const isThread = Schema.is(ThreadId);

const factSources = Effect.fn('TraceDecay.factSources')(function* (matches: (text: string) => boolean, limit: number) {
  if (!(yield* readFactSettings()).recall) return;
  const memory = yield* loadFacts();
  if (!memory.recall) return;
  const project = yield* FeatureProjectEvidence;
  const found = new Map<ThreadId, ThreadSearchSource>();
  let checked = 0;
  for (const fact of memory.items) {
    if (!canRecall(fact) || !matches([fact.statement, ...fact.tags].join(' '))) continue;
    for (const citation of fact.citations) {
      if (citation.type !== 'message' || !isThread(citation.threadId) || found.has(citation.threadId)) continue;
      const { threadId, messageId, quote } = citation;
      const message = yield* project.thread(threadId).pipe(
        Effect.flatMap(evidence => evidence.readWorkspace.pipe(
          Effect.flatMap(({ revision }) => readMessage(messageId, revision)),
          Effect.provideService(FeatureEvidence, evidence))),
        Effect.orElseSucceed(() => undefined));
      if (message && message.threadId === threadId && message.id === messageId && !message.streaming &&
          isRetainableMessage(message.text) && message.text.includes(quote))
        found.set(threadId, { threadId, messageId: message.id, digest: jsonDigest(message.text) });
      if (found.size === limit || ++checked >= limit * 2) break;
    }
    if (found.size === limit || checked >= limit * 2) break;
  }
  return { revision: memory.revision, sources: [...found.values()] };
});

export const threadSearch = implementFeatureOperation(threadSearchEvidence, ({ query, limit }) => Effect.gen(function* () {
  const wanted = [...new Set(wordTerms(query))];
  if (!wanted.length) return { matches: [] };
  const matches = (text: string) => {
    const words = new Set(indexTerms(text));
    return wanted.every(word => words.has(word));
  };
  const [memory, saved] = yield* Effect.all([
    factSources(matches, limit).pipe(Effect.orElseSucceed(() => undefined)),
    summarySources(matches, limit).pipe(Effect.orElseSucceed(() => undefined)),
  ], { concurrency: 2 });
  // Either collection can change while the other one is still verifying citations.
  const [facts, summaries] = yield* Effect.all([
    memory?.sources.length ? readFactSettings().pipe(
      Effect.map(({ recall, revision }) => recall && revision === memory.revision ? memory.sources : []),
      Effect.orElseSucceed(() => [])) : Effect.succeed([]),
    saved?.sources.length ? readProjectSettingsSnapshot().pipe(
      Effect.map(({ settings, revision }) => settings?.enabled && revision === saved.revision ? saved.sources : []),
      Effect.orElseSucceed(() => [])) : Effect.succeed([]),
  ], { concurrency: 2 });
  const found = new Map<ThreadId, ThreadSearchSource>();
  for (const source of [...facts, ...summaries]) {
    if (!found.has(source.threadId)) found.set(source.threadId, source);
    if (found.size === limit) break;
  }
  return { matches: [...found.values()] };
}));
