import { PluginOperationScope } from '@t3tools/contracts';
import { implementValidatedFeatureDomainCommand, type FeatureDomainImplementation } from '@t3tools/plugin-api/feature-domain';
import { FeatureEvidence, FeatureEvidenceError, type FeatureEvidenceWorkspace } from '@t3tools/plugin-api/feature-evidence';
import { FeatureProjectStorage, FeatureProjectStorageError } from '@t3tools/plugin-api/feature-project-storage';
import { FeatureInvocation, implementFeatureOperation } from '@t3tools/plugin-api/feature-server';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { codeAnalysis, validateCitation } from '../citation.ts';
import { Decision, decisions, CodeAnalysis, DecisionHistory, inspect } from '../impact.ts';
import { decisionKey, prefix, projectDecisionHistory } from '../impactHost.ts';
import { planMemory } from '../recall/memory.ts';
import {
  DecisionFeedback, decisionCurationDomain, decisionFeedbackCollection, maxFeedbackRows,
  readDecisionCuration, recordDecisionFeedback,
} from './definition.ts';

const decodeDecision = Schema.decodeUnknownEffect(Decision, { onExcessProperty: 'error' });
const decodeFeedback = Schema.decodeUnknownEffect(DecisionFeedback, { onExcessProperty: 'error' });
const validRevision = Schema.is(Decision.fields.revision);
const invalid = () => new FeatureProjectStorageError({ reason: 'invalid-record' });
const sameScope = Schema.toEquivalence(PluginOperationScope);
const emptyState = Schema.Struct({});

function sameCitation(left: typeof readDecisionCuration.input.Type, right: Pick<Decision, 'path' | 'worktree' | 'digest'>) {
  return left.path === right.path && left.worktree === right.worktree && left.digest === right.digest;
}

function active(workspace: FeatureEvidenceWorkspace, scope: PluginOperationScope) {
  return sameScope(workspace.scope, scope) && workspace.cwd === (workspace.worktreePath ?? workspace.workspaceRoot) &&
    !workspace.projectArchived && !workspace.threadArchived && !workspace.projectDeleted && !workspace.threadDeleted;
}

export const decisionFeedbackStorage = {
  declaration: decisionFeedbackCollection, schema: DecisionFeedback, migrations: [],
};

export const decisionCuration: FeatureDomainImplementation = {
  declaration: decisionCurationDomain, state: emptyState, initialState: {}, tasks: [], events: [],
  commands: [implementValidatedFeatureDomainCommand(recordDecisionFeedback, Effect.fn('TraceDecay.validateFeedback')(
    function* ({ command, queryProjectWorker, readProjectRecord }) {
      if (!readProjectRecord) return yield* Effect.fail('unavailable' as const);
      const key = decisionKey(command.path, command.decisionRevision);
      const { record, revision } = yield* readProjectRecord(decisions.localId, key);
      if (!record) return yield* Effect.fail('conflict' as const);
      if (!validRevision(revision) || record.key !== key || record.schemaVersion !== decisions.schemaVersion)
        return yield* Effect.fail('unavailable' as const);
      const saved = yield* decodeDecision(record.value).pipe(Effect.mapError(() => 'unavailable' as const));
      if (saved.revision !== command.decisionRevision || saved.revision > revision || !sameCitation(command, saved))
        return yield* Effect.fail('conflict' as const);
      yield* validateCitation({ command: { ...saved, projectRevision: revision }, queryProjectWorker });
    },
  ), ({ command }) => {
    const { feedbackRevision, decisionRevision, verdict, path, worktree, digest } = command;
    const result = { decisionRevision, verdict, feedbackRevision: feedbackRevision + 1 };
    return Result.succeed({
      state: {}, events: [], intents: [], jobs: [], result,
      projectWrites: [{
        collectionId: decisionFeedbackCollection.localId, mutationId: recordDecisionFeedback.localId,
        expectedRevision: feedbackRevision,
        changes: [{ type: 'put', key: decisionKey(path, decisionRevision), value: { path, worktree, digest, ...result } }],
      }],
    });
  })],
};

export const decisionCurationReader = implementFeatureOperation(readDecisionCuration,
  Effect.fn('TraceDecay.decisionCurationReader')(function* (input) {
    const { scope, queryProjectWorker } = yield* FeatureInvocation;
    const service = yield* FeatureServiceInvocation;
    const evidence = yield* FeatureEvidence;
    const before = yield* evidence.readWorkspace;
    if (service.scope.type !== 'thread' || !sameScope(scope, service.scope) || !active(before, scope))
      return yield* new FeatureEvidenceError({ reason: 'invalid-scope' });

    const storage = yield* FeatureProjectStorage;
    const history = yield* projectDecisionHistory(input.worktree);
    const decided = yield* history.read(input.path);
    if (input.projectRevision !== undefined && input.projectRevision !== decided.revision)
      return { state: 'stale' } as const;
    if (decided.items.length > maxFeedbackRows) return yield* invalid();
    const collectionId = decisionFeedbackCollection.localId;
    let feedbackRevision: number | undefined;
    const verdicts = new Map<number, typeof DecisionFeedback.Type.verdict>();
    for (const item of decided.items) {
      if (!sameCitation(input, item)) continue;
      const key = decisionKey(item.path, item.revision);
      const { revision, record } = yield* storage.read(collectionId, key);
      if (!validRevision(revision)) return yield* invalid();
      if (feedbackRevision !== undefined && feedbackRevision !== revision) return { state: 'stale' } as const;
      feedbackRevision = revision;
      if (!record) continue;
      const saved = yield* decodeFeedback(record.value).pipe(Effect.mapError(invalid));
      if (record.key !== key || saved.decisionRevision !== item.revision || !sameCitation(saved, item) ||
        record.schemaVersion !== decisionFeedbackCollection.schemaVersion || saved.feedbackRevision > revision)
        return yield* invalid();
      verdicts.set(item.revision, saved.verdict);
    }
    const result = yield* inspect({ path: input.path }).pipe(
      Effect.provideService(CodeAnalysis, codeAnalysis(queryProjectWorker)),
      Effect.provideService(DecisionHistory, { read: () => Effect.succeed(decided) }),
    );
    const revisionQuery = { prefix: prefix(input.path), limit: 1 };
    const { revision: currentFeedbackRevision } = yield* storage.list(collectionId, revisionQuery);
    const { revision: currentDecisionRevision } = yield* storage.list(decisions.localId, revisionQuery);
    if (!validRevision(currentFeedbackRevision) || !validRevision(currentDecisionRevision)) return yield* invalid();
    const after = yield* evidence.readWorkspace;
    if (!active(after, scope) || before.workspaceRoot !== after.workspaceRoot || before.worktreePath !== after.worktreePath ||
      before.revision !== after.revision || currentDecisionRevision !== decided.revision ||
      (feedbackRevision !== undefined && feedbackRevision !== currentFeedbackRevision)) return { state: 'stale' } as const;
    const { analysis } = result;
    if (analysis.state === 'unavailable' || analysis.state === 'unindexed') return { state: 'unavailable' } as const;
    if (analysis.state !== 'ready' || !sameCitation(input, analysis)) return { state: 'stale' } as const;

    const matches = result.decisions.filter(item => item.source === 'matching');
    const feedback = matches.map(item => ({
      decisionRevision: item.revision, verdict: verdicts.get(item.revision) ?? null,
    }));
    const order = planMemory({ operation: 'curation', candidates: feedback.map(({ verdict }) => ({
      protected: false, verifiedSources: 1, citedSources: 1,
      helpful: Number(verdict === 'helpful'), unhelpful: Number(verdict === 'unhelpful'),
      irrelevant: Number(verdict === 'irrelevant'),
    })) });
    const review = order.flatMap(({ index, eligible }) => {
      const item = feedback[index];
      return eligible && item?.verdict === 'unhelpful'
        ? [{ decisionRevision: item.decisionRevision, verdict: item.verdict }]
        : [];
    });
    return { state: 'ready', feedbackRevision: currentFeedbackRevision, more: result.more, feedback, review,
      ...(input.projectRevision !== undefined && { matches }) } as const;
  }),
);
