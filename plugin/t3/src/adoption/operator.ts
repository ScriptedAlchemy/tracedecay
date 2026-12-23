import { randomUUID } from 'node:crypto';
import { CommandId, PluginOperationScope } from '@t3tools/contracts';
import { defineFeatureOperation } from '@t3tools/plugin-api/feature';
import {
  FeatureTaskContext, defineFeatureDomainCommand, defineFeatureTask,
  type FeatureDomainImplementation,
} from '@t3tools/plugin-api/feature-domain';
import type { FeaturePluginRelease } from '@t3tools/plugin-api/feature-release';
import {
  FeatureDomainReadError, FeatureInvocation, implementFeatureOperation, type ServerFeaturePlugin,
} from '@t3tools/plugin-api/feature-server';
import { featureHostCompatibility } from '@t3tools/plugin-api/feature-sharing';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { verifyAdoptionLineage } from './lineage.ts';
import { AdoptionError, sameProject } from './schema.ts';
import { adoptionCollection, applyAdoption, applyAdoptionHandoff, readAdoption } from './store.ts';

export const adoptionMaintenanceIdentity = {
  pluginId: 'tracedecay/workspace', releaseId: 'tracedecay-adoption-maintenance-v2',
  hostApiVersion: featureHostCompatibility.hostApiVersion,
} as const;
const domainId = 'adoption-maintenance';
const command = { localId: 'run', version: '1' } as const;
const status = { localId: 'adoption-status', version: '1', scope: 'thread', access: 'read' } as const;
const task = {
  localId: 'adopt', version: 1, lane: 'maintenance', recovery: 'process-bound',
  maxAttempts: 1, timeoutMs: 30_000, retryDelayMs: 0,
} as const;
const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const Action = Schema.Literals(['apply', 'handoff', 'inspect', 'verify-lineage']);
const StoredMetadata = Schema.Struct({
  type: Schema.Literals(['snapshot', 'retraction']),
  revision: Schema.Int,
  digest: Digest,
  collectionRevision: Schema.Int,
  handoffDigest: Schema.optionalKey(Digest),
});
const Outcome = Schema.Union([
  Schema.Struct({ status: Schema.Literal('applied'), collectionRevision: Schema.Int, replayed: Schema.Boolean }),
  Schema.Struct({ status: Schema.Literal('handed-off'), collectionRevision: Schema.Int, replayed: Schema.Boolean }),
  Schema.Struct({ status: Schema.Literal('inspected'), stored: Schema.NullOr(StoredMetadata) }),
  Schema.Struct({ status: Schema.Literal('verified'), digest: Digest, revision: Schema.Int, sources: Schema.Int }),
  Schema.Struct({ status: Schema.Literal('refused'), reason: Schema.Union([
    AdoptionError.fields.reason, Schema.Literals(['evidence-unavailable', 'storage-unavailable']),
  ]) }),
]);
const RunId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/));
const State = Schema.NullOr(Schema.Struct({
  runId: RunId, commandId: CommandId, action: Action, outcome: Outcome,
}));
const Queued = Schema.Struct({ queued: Schema.Literal(true) });
const readStatus = defineFeatureOperation({
  ...status, input: Schema.Struct({ runId: RunId, commandId: CommandId }), output: State, error: Schema.Never,
});
const decodeState = Schema.decodeUnknownEffect(State, { onExcessProperty: 'error' });
const CommandError = Schema.Struct({ reason: Schema.Literal('scope-mismatch') });
const decodeScope = Schema.decodeUnknownSync(PluginOperationScope);
const isDigest = Schema.is(Digest);
const decodeRunId = Schema.decodeUnknownSync(RunId);
const declaration = { localId: domainId, stateVersion: 1, commands: [command], events: [], tasks: [task] } as const;
const commandIdFor = (runId: string, generation: string) => CommandId.make(runId + '.' + generation);

export const adoptionMaintenanceProtocol = {
  domainId, stateVersion: declaration.stateVersion, command, status, commandIdFor, decodeRunId, decodeState, isQueued: Schema.is(Queued),
} as const;

export function adoptionMaintenanceRelease(nodeEntry: string): FeaturePluginRelease {
  return {
    ...adoptionMaintenanceIdentity, ...featureHostCompatibility, format: 29,
    operations: [status], contributions: [], evidence: { version: '3' },
    artifacts: { node: { entry: nodeEntry, expose: './feature' } },
    domains: [declaration], projectStorage: [adoptionCollection.declaration],
  };
}

export type AdoptionMaintenanceRequest =
  | { readonly action: 'apply' | 'handoff'; readonly json: string; readonly approvalDigest: string }
  | { readonly action: 'inspect' }
  | { readonly action: 'verify-lineage'; readonly summaryId: string };

export function createAdoptionMaintenance(
  targetThread: PluginOperationScope,
  request: AdoptionMaintenanceRequest,
  invocationId: string = randomUUID(),
) {
  const target = Object.freeze(decodeScope(targetThread));
  const input = Object.freeze({ ...request });
  const runId = decodeRunId(invocationId);
  const operation = Schema.declare((value): value is { readonly runId: string } =>
    typeof value === 'object' && value !== null && 'runId' in value && value.runId === runId &&
    Object.keys(value).length === 1,
  );
  const expectedScope = (scope: PluginOperationScope) => sameProject(scope, target) && scope.threadId === target.threadId;
  const perform = Effect.gen(function* () {
    switch (input.action) {
      case 'apply': {
        if (!isDigest(input.approvalDigest)) return yield* new AdoptionError({ reason: 'review-changed' });
        const applied = yield* applyAdoption(input.json, input.approvalDigest);
        return { status: 'applied', ...applied } as const;
      }
      case 'handoff': {
        if (!isDigest(input.approvalDigest)) return yield* new AdoptionError({ reason: 'review-changed' });
        const handedOff = yield* applyAdoptionHandoff(input.json, input.approvalDigest);
        return { status: 'handed-off', ...handedOff } as const;
      }
      case 'inspect': {
        const current = yield* readAdoption(target);
        return { status: 'inspected', stored: current && {
          collectionRevision: current.collectionRevision,
          digest: current.record.digest,
          revision: current.record.export.revision,
          type: current.record.export.payload.type,
          ...(current.record.handoff && { handoffDigest: current.record.handoff.digest }),
        } } as const;
      }
      case 'verify-lineage': {
        const verified = yield* verifyAdoptionLineage(target, input.summaryId);
        return { status: 'verified', digest: verified.adoptionDigest, revision: verified.revision, sources: verified.sources.length } as const;
      }
    }
  }).pipe(Effect.catch(error => Effect.succeed({ status: 'refused', reason:
    error._tag === 'AdoptionError' ? error.reason :
      error._tag === 'FeatureEvidenceError' ? 'evidence-unavailable' : 'storage-unavailable',
  } as const)));
  const domain = {
    declaration,
    state: State,
    initialState: null,
    commands: [defineFeatureDomainCommand({
      ...command, input: operation, output: Queued, error: CommandError,
      decide: ({ snapshot, allocatedIds }) => expectedScope(snapshot.scope)
        ? Result.succeed({ state: null, result: { queued: true }, events: [], intents: [], jobs: [{
          localId: task.localId, version: task.version, key: allocatedIds[0]!, serializationKey: domainId, payload: { runId },
        }] })
        : Result.fail({ reason: 'scope-mismatch' as const }),
    })],
    events: [],
    tasks: [defineFeatureTask({
      ...task, payload: operation, error: AdoptionError,
      run: Effect.fn('TraceDecay.runAdoptionMaintenance')(function* () {
        const { claim } = yield* FeatureTaskContext;
        if (!expectedScope(claim.scope)) return yield* new AdoptionError({ reason: 'scope-mismatch' });
        const commandId = commandIdFor(runId, claim.generation);
        if (claim.commandId !== commandId) return yield* new AdoptionError({ reason: 'unauthorized' });
        const outcome = yield* perform;
        return { state: { runId, commandId, action: input.action, outcome },
          events: [], intents: [], jobs: [], result: null };
      }),
    })],
  } satisfies FeatureDomainImplementation;
  const read = implementFeatureOperation(readStatus, Effect.fn('TraceDecay.readAdoptionStatus')(function* (query) {
    const invocation = yield* FeatureInvocation;
    const unavailable = () => new FeatureDomainReadError({ reason: 'unavailable' });
    if (!expectedScope(invocation.scope) || query.runId !== runId) return yield* unavailable();
    const snapshot = yield* invocation.readDomainSnapshot(domainId);
    if (!expectedScope(snapshot.scope) || snapshot.pluginId !== adoptionMaintenanceIdentity.pluginId ||
      snapshot.domainId !== domainId || snapshot.stateVersion !== declaration.stateVersion) return yield* unavailable();
    const state = yield* decodeState(snapshot.state).pipe(Effect.mapError(unavailable));
    // The durable domain can still hold a different invocation's last result.
    if (state && (state.runId !== runId || state.commandId !== query.commandId || state.action !== input.action))
      return yield* unavailable();
    return state;
  }));
  const featurePlugin = {
    ...adoptionMaintenanceIdentity, target: 'node', activate: Effect.succeed([read]),
    domains: [domain], projectStorage: [adoptionCollection],
  } satisfies ServerFeaturePlugin;
  return { featurePlugin, domainId, command, runId };
}
