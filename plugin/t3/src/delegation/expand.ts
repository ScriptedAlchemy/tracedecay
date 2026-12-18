import { PluginOperationJson, ThreadId } from '@t3tools/contracts';
import { defineFeatureOperation } from '@t3tools/plugin-api/feature';
import { FeatureDomainReadError, FeatureInvocation, implementFeatureOperation } from '@t3tools/plugin-api/feature-server';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { readRepositories } from '../codeQueryDefinition.ts';
import { hostedSummaryHistoryDefinition, readHostedSummary } from '../lcm/hostedDefinition.ts';
import { readCodeLineage } from '../lineage/definition.ts';

// Keep this list closed. Neither an operation ID nor a checkout path comes from
// the caller. T3 re-enters the original handler with the descendant's scope.
const reads = {
  summary: readHostedSummary,
  history: hostedSummaryHistoryDefinition,
  repositories: readRepositories,
  lineage: readCodeLineage,
} as const;
const threadId = ThreadId.check(Schema.isMaxLength(512));
const request = <K extends keyof typeof reads, I>(kind: K, input: Schema.Codec<I, unknown>) =>
  Schema.Struct({ threadId, read: Schema.Literal(kind), input });
export const readDelegation = defineFeatureOperation({
  localId: 'expand-delegation', version: '1', scope: 'thread', access: 'read',
  input: Schema.Union([
    request('summary', reads.summary.input), request('history', reads.history.input),
    request('repositories', reads.repositories.input), request('lineage', reads.lineage.input),
  ]),
  // Return the original bounded reply unchanged, including its coverage and revision.
  output: Schema.Union([reads.history.output, reads.summary.output, reads.repositories.output, reads.lineage.output]),
  error: Schema.Never,
});

const unavailable = () => new FeatureDomainReadError({ reason: 'unavailable' });
const encodeRequest = Schema.decodeUnknownEffect(PluginOperationJson);
export const expandDelegation = implementFeatureOperation(readDelegation, Effect.fn('TraceDecay.expandDelegation')(
  function* ({ threadId, read, input }) {
    const { scope, readDescendantTool } = yield* FeatureInvocation;
    if (!readDescendantTool || threadId === scope.threadId) return yield* unavailable();
    const tool = reads[read];
    const result = yield* readDescendantTool({
      threadId, toolId: tool.localId, input: yield* encodeRequest(input).pipe(Effect.mapError(unavailable)),
    });
    const value = yield* Schema.decodeUnknownEffect(tool.output, { onExcessProperty: 'error' })(result)
      .pipe(Effect.mapError(unavailable));
    if (('summary' in value && value.summary.scope.threadId !== threadId) ||
        ('edits' in value && value.edits.some(edit => edit.owner.threadId !== threadId))) return yield* unavailable();
    return value;
  },
));
