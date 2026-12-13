import { MessageId, NodeId, PluginOperationScope, RunId, TurnItemId } from '@t3tools/contracts';
import { defineFeatureOperation } from '@t3tools/plugin-api/feature';
import { defineFeatureCommand, type FeatureDomainDeclaration, type FeatureTaskDeclaration } from '@t3tools/plugin-api/feature-domain';
import type { FeatureFinalizationDeclaration } from '@t3tools/plugin-api/feature-finalization';
import type { FeatureProjectCollectionDeclaration } from '@t3tools/plugin-api/feature-project-storage';
import type { FeatureToolDeclaration } from '@t3tools/plugin-api/feature-release';
import * as Schema from 'effect/Schema';
import { generatorFields, Model, providerFields } from '../generationModel.ts';

export const summaryPolicyVersion = 1;
export const maxSummarySources = 12;
export const maxHistoryPrevious = 23;
export const maxHistoryMatches = 5;
export const maxSourceExcerpt = 4_000;
export const maxHistoryExcerpt = 8_000;
const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const sourceIdLength = Schema.isMaxLength(512);
const Position = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Config = Schema.Union([
  Schema.Struct({ enabled: Schema.Literal(false) }),
  Schema.Struct({ enabled: Schema.Literal(true), modelSelection: Model }),
]);
const Publication = Schema.Struct({ runId: RunId, ordinal: Position, revision: Digest });
const generationIssue = Schema.optionalKey(Schema.Literals(['generator-unavailable', 'no-publication', 'interrupted']));
export const HostedSummaryState = Schema.Struct({
  generationIssue,
  configuration: Schema.Union([
    Schema.Struct({ enabled: Schema.Literal(false) }),
    Schema.Struct({ enabled: Schema.Literal(true), ...providerFields }),
    Schema.Struct({ enabled: Schema.Literal(true), ...generatorFields }),
  ]),
  enabledSince: Schema.optionalKey(Schema.String),
  optInRevision: Schema.optionalKey(Position),
  tracksLatestAttempt: Schema.optionalKey(Schema.Literal(true)),
  publication: Schema.optionalKey(Publication),
  previousPublications: Schema.optionalKey(Schema.Array(Publication).check(Schema.isMaxLength(maxHistoryPrevious))),
});
export const initialHostedSummaryState = { configuration: { enabled: false } } as const;

export const SummaryCitation = Schema.Struct({
  key: Digest,
  messageId: MessageId.check(sourceIdLength),
  itemId: TurnItemId.check(sourceIdLength),
  runId: RunId.check(sourceIdLength),
  nodeId: Schema.NullOr(NodeId.check(sourceIdLength)),
  ordinal: Position,
  provenance: Schema.Literals(['web', 'mobile', 'provider']),
  role: Schema.Literals(['user', 'assistant']),
  digest: Digest,
  start: Schema.Literal(0),
  end: Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(24_000)),
});
export const SummaryOutput = Schema.Struct({
  statements: Schema.Array(Schema.Struct({
    text: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(600)),
    sourceKeys: Schema.Array(Digest).check(Schema.isMinLength(1), Schema.isMaxLength(maxSummarySources)),
  })).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
});
const lineage = {
  scope: PluginOperationScope,
  checkout: Digest,
  interval: Digest,
  policyVersion: Schema.Literal(summaryPolicyVersion),
  runId: RunId,
  ordinal: Position,
  modelSelection: Model,
  sources: Schema.NonEmptyArray(SummaryCitation).check(Schema.isMaxLength(maxSummarySources)),
};
const Published = Schema.Struct({
  ...lineage, ...SummaryOutput.fields,
  status: Schema.Literal('published'),
  revision: Digest,
});
export const HostedSummaryRecord = Schema.Union([
  Schema.Struct({ ...lineage, status: Schema.Literal('reserved'),
    outcome: Schema.optionalKey(Schema.Literals(['completed', 'not-dispatched'])),
  }),
  Published,
]);

export const HostedSummaryLatestAttempt = Schema.Struct({ status: Schema.Literal('latest-attempt'), runId: RunId });

export const hostedSummaryCollection = {
  localId: 'summaries', schemaVersion: 1, minimumReaderVersion: 1, migrations: [],
} as const satisfies FeatureProjectCollectionDeclaration;
export const hostedSummaryTask = {
  localId: 'summarize-completed-run', version: 1, lane: 'maintenance', resourceClass: 'generation',
  cancellation: 'thread', recovery: 'process-bound', maxAttempts: 1, timeoutMs: 30_000, retryDelayMs: 0,
} as const satisfies FeatureTaskDeclaration;
export const configureHostedSummary = defineFeatureCommand({
  localId: 'configure', version: '1', input: Config, output: Config, error: Schema.Literal('already-enabled'),
});
// V3 completion replaced the aggregate and dropped the opt-in revision and history.
const preserveSummaryHistory = {
  id: 'preserve-summary-history', fromVersion: 1, toVersion: 2,
  checksum: '240e530615a0b8fb231987060690d35c962a9e2bf248ef545e89739a00023006',
} as const;
export const hostedSummaryDomain = {
  localId: 'summary', stateVersion: 2, migrations: [preserveSummaryHistory], events: [], tasks: [hostedSummaryTask],
  commands: [{ localId: configureHostedSummary.localId, version: configureHostedSummary.version }],
} as const satisfies FeatureDomainDeclaration;
export const hostedSummaryFinalization = {
  // T3 pins the domain state version in each immutable finalization declaration.
  localId: 'summarize-completed-run', version: 2, phase: 'terminal', statuses: ['completed'], includeResultText: false,
  domainId: hostedSummaryDomain.localId, taskId: hostedSummaryTask.localId, taskVersion: hostedSummaryTask.version,
} as const satisfies FeatureFinalizationDeclaration;

export const readHostedSummary = defineFeatureOperation({
  localId: 'thread-summary', version: '1', scope: 'thread', access: 'read',
  input: Schema.Record(Schema.String, Schema.Never),
  output: Schema.Union([
    Schema.Struct({ state: Schema.Literals(['disabled', 'unavailable']) }),
    Schema.Struct({ state: Schema.Literals(['empty', 'stale']), modelSelection: Model, generationIssue }),
    Schema.Struct({ state: Schema.Literal('ready'), summary: Published, generationIssue }),
  ]),
  error: Schema.Never,
});

export const hostedSummarySourceDefinition = defineFeatureOperation({
  localId: 'thread-summary-source', version: '1', scope: 'thread', access: 'read',
  input: Schema.Struct({ revision: Digest, key: Digest }),
  output: Schema.Union([
    Schema.Struct({ state: Schema.Literals(['unavailable', 'stale']) }),
    Schema.Struct({ state: Schema.Literal('ready'), text: Schema.String.check(Schema.isMaxLength(maxSourceExcerpt)) }),
  ]),
  error: Schema.Never,
});

export const hostedSummaryHistoryDefinition = defineFeatureOperation({
  localId: 'thread-summary-history', version: '1', scope: 'thread', access: 'read',
  input: Schema.Union([
    Schema.Struct({
      query: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(256)),
      limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxHistoryMatches }))),
      runId: Schema.optionalKey(Schema.Never), revision: Schema.optionalKey(Schema.Never), maxChars: Schema.optionalKey(Schema.Never),
    }),
    Schema.Struct({
      runId: RunId.check(sourceIdLength), revision: Schema.optionalKey(Digest),
      maxChars: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxHistoryExcerpt }))),
      query: Schema.optionalKey(Schema.Never), limit: Schema.optionalKey(Schema.Never),
    }),
  ]),
  output: Schema.Union([
    Schema.Struct({ state: Schema.Literals(['disabled', 'stale', 'unavailable']) }),
    Schema.Struct({
      state: Schema.Literal('matches'), partial: Schema.Boolean,
      summaries: Schema.Array(Schema.Struct({ ...Publication.fields, ...SummaryOutput.fields }))
        .check(Schema.isMaxLength(maxHistoryMatches)),
    }),
    Schema.Struct({
      state: Schema.Literal('ready'), summary: Published, truncated: Schema.Boolean,
      excerpts: Schema.Array(Schema.Struct({
        key: Digest, text: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(maxSourceExcerpt)),
      })).check(Schema.isMaxLength(maxSummarySources)),
    }),
  ]),
  error: Schema.Never,
});

export const hostedSummaryHistoryTool = {
  localId: hostedSummaryHistoryDefinition.localId, access: 'read', operationId: hostedSummaryHistoryDefinition.localId,
  title: 'Search or expand thread summaries',
  description: 'Find saved summaries from this thread’s current opt-in with {query, limit?}. Search covers recent publications. A partial result can also indicate unverified history. Use {runId, revision?, maxChars?} to expand a saved summary’s current cited excerpts in conversation order. This read never starts generation.',
} as const satisfies FeatureToolDeclaration;
