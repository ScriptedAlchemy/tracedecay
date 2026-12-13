import { MessageId, NodeId, PluginOperationScope, ProviderInstanceId, RunId, TurnItemId } from '@t3tools/contracts';
import { defineFeatureOperation } from '@t3tools/plugin-api/feature';
import { defineFeatureCommand, type FeatureDomainDeclaration, type FeatureTaskDeclaration } from '@t3tools/plugin-api/feature-domain';
import type { FeatureFinalizationDeclaration } from '@t3tools/plugin-api/feature-finalization';
import type { FeatureProjectCollectionDeclaration } from '@t3tools/plugin-api/feature-project-storage';
import * as Schema from 'effect/Schema';

export const summaryPolicyVersion = 1;
export const maxSummarySources = 12;
const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const sourceIdLength = Schema.isMaxLength(512);
const Position = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Model = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(256)),
});
const Config = Schema.Union([
  Schema.Struct({ enabled: Schema.Literal(false) }),
  Schema.Struct({ enabled: Schema.Literal(true), modelSelection: Model }),
]);
export const HostedSummaryState = Schema.Struct({
  configuration: Config,
  enabledSince: Schema.optionalKey(Schema.String),
  publication: Schema.optionalKey(Schema.Struct({ runId: RunId, ordinal: Position, revision: Digest })),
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
  statements: Schema.NonEmptyArray(Schema.Struct({
    text: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(600)),
    sourceKeys: Schema.NonEmptyArray(Digest).check(Schema.isMaxLength(maxSummarySources)),
  })).check(Schema.isMaxLength(8)),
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
  Schema.Struct({ ...lineage, status: Schema.Literal('reserved') }),
  Published,
]);

export const hostedSummaryCollection = {
  localId: 'summaries', schemaVersion: 1, minimumReaderVersion: 1, migrations: [],
} as const satisfies FeatureProjectCollectionDeclaration;
export const hostedSummaryTask = {
  localId: 'summarize-completed-run', version: 1, lane: 'maintenance', resourceClass: 'generation',
  cancellation: 'thread', recovery: 'process-bound', maxAttempts: 1, timeoutMs: 30_000, retryDelayMs: 0,
} as const satisfies FeatureTaskDeclaration;
export const configureHostedSummary = defineFeatureCommand({
  localId: 'configure', version: '1', input: Config, output: Config, error: Schema.Never,
});
export const hostedSummaryDomain = {
  localId: 'summary', stateVersion: 1, events: [], tasks: [hostedSummaryTask],
  commands: [{ localId: configureHostedSummary.localId, version: configureHostedSummary.version }],
} as const satisfies FeatureDomainDeclaration;
export const hostedSummaryFinalization = {
  localId: 'summarize-completed-run', version: 1, phase: 'terminal', statuses: ['completed'], includeResultText: false,
  domainId: hostedSummaryDomain.localId, taskId: hostedSummaryTask.localId, taskVersion: hostedSummaryTask.version,
} as const satisfies FeatureFinalizationDeclaration;

export const readHostedSummary = defineFeatureOperation({
  localId: 'thread-summary', version: '1', scope: 'thread', access: 'read',
  input: Schema.Record(Schema.String, Schema.Never),
  output: Schema.Union([
    Schema.Struct({ state: Schema.Literals(['disabled', 'unavailable']) }),
    Schema.Struct({ state: Schema.Literals(['empty', 'stale']), modelSelection: Model }),
    Schema.Struct({ state: Schema.Literal('ready'), summary: Published }),
  ]),
  error: Schema.Never,
});

export const hostedSummarySourceDefinition = defineFeatureOperation({
  localId: 'thread-summary-source', version: '1', scope: 'thread', access: 'read',
  input: Schema.Struct({ revision: Digest, key: Digest }),
  output: Schema.Union([
    Schema.Struct({ state: Schema.Literals(['unavailable', 'stale']) }),
    Schema.Struct({ state: Schema.Literal('ready'), text: Schema.String.check(Schema.isMaxLength(4_000)) }),
  ]),
  error: Schema.Never,
});
