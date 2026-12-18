import { PluginOperationScope } from '@t3tools/contracts';
import { defineFeatureOperation } from '@t3tools/plugin-api/feature';
import { FeatureEvidence, FeatureEvidenceError, FeatureEvidencePage } from '@t3tools/plugin-api/feature-evidence';
import type { FeatureToolDeclaration } from '@t3tools/plugin-api/feature-release';
import { FeatureDomainReadError, FeatureInvocation, implementFeatureOperation } from '@t3tools/plugin-api/feature-server';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';

// Preserve extra keys until validation because T3's MCP codecs normally strip them.
function exactStruct<const Fields extends Schema.Struct.Fields>(fields: Fields) {
  return Schema.StructWithRest(Schema.Struct(fields), [Schema.Record(Schema.String, Schema.Unknown)])
    .check(Schema.isMaxProperties(Object.keys(fields).length));
}

const activityLimit = 100;
const count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: activityLimit }));
const Activity = exactStruct({
  revision: FeatureEvidencePage.fields.revision,
  counts: exactStruct({ messages: count, runs: count }),
  coverage: Schema.Literals(['complete', 'partial']),
});

export const readActivity = defineFeatureOperation({
  localId: 'thread-activity', version: '1', scope: 'thread', access: 'read',
  input: Schema.Record(Schema.String, Schema.Never),
  output: Activity,
  error: Schema.Never,
});

export const threadActivityTool = {
  localId: readActivity.localId, access: 'read', operationId: readActivity.localId, linkedEnvironments: true,
  title: 'Count thread activity',
  description: `Count messages and runs at one thread revision. Pass empty input. For a linked environment, specify its environmentId and threadId. Counts stop at ${activityLimit} each. Partial coverage means at least one count is a lower bound.`,
} satisfies FeatureToolDeclaration;

const id = Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(512));
export const comparePeerActivity = defineFeatureOperation({
  localId: 'compare-thread-activity', version: '1', scope: 'thread', access: 'read',
  input: exactStruct({ environmentId: id, threadId: id }),
  output: Schema.Struct({ local: Activity, peer: Activity }),
  error: Schema.Never,
});

export const comparePeerActivityTool = {
  localId: comparePeerActivity.localId, access: 'read', operationId: comparePeerActivity.localId,
  title: 'Compare thread activity with a linked environment',
  description: 'Compare message and run counts on your active thread with a linked thread. Pass the destination environmentId and threadId inside input. Each side reports its own revision and coverage. Partial coverage means at least one count is a lower bound.',
} satisfies FeatureToolDeclaration;

const sameScope = Schema.toEquivalence(PluginOperationScope);
const activeRevision = Effect.fn('TraceDecay.activityRevision')(function* (expected?: string) {
  const { scope } = yield* FeatureInvocation;
  const evidence = yield* FeatureEvidence;
  const workspace = yield* evidence.readWorkspace;
  if (!sameScope(workspace.scope, scope) || workspace.threadArchived || workspace.threadDeleted ||
      workspace.projectArchived || workspace.projectDeleted)
    return yield* new FeatureEvidenceError({ reason: 'invalid-scope' });
  if (expected !== undefined && workspace.revision !== expected)
    return yield* new FeatureEvidenceError({ reason: 'stale' });
  return workspace.revision;
});

const readThreadActivity = Effect.fn('TraceDecay.threadActivity')(function* () {
  const evidence = yield* FeatureEvidence;
  const revision = yield* activeRevision();
  const readCount = Effect.fn('TraceDecay.activityCount')(function* (kind: 'message' | 'run') {
    const page = yield* evidence.query({ kind, revision, limit: activityLimit });
    if (page.revision !== revision) return yield* new FeatureEvidenceError({ reason: 'stale' });
    if ((page.completeness === 'complete') !== (page.nextCursor === null) || page.items.length > activityLimit ||
        new Set(page.items.map(item => item.id)).size !== page.items.length)
      return yield* new FeatureEvidenceError({ reason: 'internal' });
    return { count: page.items.length, partial: page.completeness === 'more' };
  });
  const messages = yield* readCount('message');
  const runs = yield* readCount('run');
  yield* activeRevision(revision);
  return {
    revision,
    counts: { messages: messages.count, runs: runs.count },
    coverage: messages.partial || runs.partial ? 'partial' : 'complete',
  } as const;
});

export const threadActivity = implementFeatureOperation(readActivity, readThreadActivity);

const decodePeerActivity = Schema.decodeUnknownEffect(Activity);
const unavailable = () => new FeatureDomainReadError({ reason: 'unavailable' });
const incompatible = () => new FeatureDomainReadError({ reason: 'incompatible' });

export const peerActivity = implementFeatureOperation(comparePeerActivity, Effect.fn('TraceDecay.peerActivity')(function* ({ environmentId, threadId }) {
  const { readPeer, scope } = yield* FeatureInvocation;
  if (!readPeer || environmentId === scope.environmentId) return yield* unavailable();

  const local = yield* readThreadActivity();
  // T3 checks the selected link before forwarding and again before releasing the result.
  const result = yield* readPeer({ environmentId, threadId, toolId: threadActivityTool.localId, input: {} });
  const peer = yield* decodePeerActivity(result).pipe(Effect.mapError(incompatible));
  yield* activeRevision(local.revision);
  return { local, peer };
}));
