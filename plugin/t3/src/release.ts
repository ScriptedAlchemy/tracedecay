import type { FeatureProjectWorkerResource } from '@t3tools/plugin-api/feature-project-workers';
import type { FeaturePluginRelease } from '@t3tools/plugin-api/feature-release';
import { featureHostCompatibility } from '@t3tools/plugin-api/feature-sharing';
import { readAdoptedDecisions, readAdoptedSummaries } from './adoption/readDefinition.ts';
import { adoptionCollection } from './adoption/store.ts';
import { decisionReviewDomain, decisionReviewReceiptCollection, readModelReview } from './curation/assistDefinition.ts';
import { decisionCurationDomain, decisionFeedbackCollection, readDecisionCuration } from './curation/definition.ts';
import {
  hostedSummaryCollection, hostedSummaryDomain, hostedSummaryFinalization, hostedSummaryHistoryDefinition,
  hostedSummaryHistoryTool, hostedSummarySourceDefinition, readHostedSummary,
} from './lcm/hostedDefinition.ts';
import { factsCollection, factsDomain, factTools, searchMemory } from './facts/definition.ts';
import { landCollection } from './land.ts';
import { mapCollection } from './savedMaps.ts';
import { comparePeerActivity, comparePeerActivityTool, readActivity, threadActivityTool } from './peerActivity.ts';
import { readCode, readRepositories } from './codeQueryDefinition.ts';
import { readCodeLineage } from './lineage/definition.ts';
import { discoverDelegationTool, readDelegationDiscovery } from './delegation/discover.ts';
import { readDelegation } from './delegation/expand.ts';
import { readDecisions } from './decisionSearchDefinition.ts';
import { boatChecks, decisionDomain, decisions, readImpact } from './impact.ts';
import { generationModels, identity, openIssues, readSquad, projectRepositories, projectMembers, projectSurvey, projectLand, threadSurvey, projectGraph, threadGraph, projectPlaces, threadPlaces } from './schema.ts';
import { memoryPlanToken, memorySearchToken, summaryPlanToken, summaryReadToken } from './services.ts';
import { backgroundConsumerInventoryToken, backgroundConsumerPlanToken } from './backgroundConsumer.ts';

export const recall = {
  localId: 'recall', version: 4, order: 30, policy: 'optional', maxTokens: 1024,
  phases: ['start', 'steer'], sessionTransition: '1',
} as const;

export const collection = {
  localId: 'execution', schemaVersion: 1, minimumReaderVersion: 1, migrations: [],
} as const;

declare const __TRACEDECAY_RESOURCES__: readonly FeatureProjectWorkerResource[];
function projectWorker(resources: readonly FeatureProjectWorkerResource[]) {
  return {
    ...(resources[0] && { resources: [resources[0], ...resources.slice(1)] as const }),
    // Raising this deletes the worker's cache, where development builds kept their lots.
    localId: 'project', version: 18, evidence: { version: '2' },
    restart: { attempts: 3, delayMs: 500 },
  } as const;
}
/** Also runs for an archived project, whose land nobody else would know. */
export const landWorker = { localId: 'land', version: 1, includeArchived: true, restart: { attempts: 3, delayMs: 500 } } as const;
export const worker = projectWorker(typeof __TRACEDECAY_RESOURCES__ === 'undefined' ? [] : __TRACEDECAY_RESOURCES__);

export function traceDecayRelease(nodeEntry: string, webEntry: string, resources: readonly FeatureProjectWorkerResource[] = []): FeaturePluginRelease {
  return {
    ...identity, ...featureHostCompatibility, format: 29,
    evidence: { version: '3', openIssues: true },
    projectWorkers: [projectWorker(resources), landWorker],
    projectStorage: [collection, decisions, hostedSummaryCollection, adoptionCollection.declaration, decisionFeedbackCollection,
      decisionReviewReceiptCollection, landCollection, mapCollection, factsCollection],
    domains: [decisionDomain, hostedSummaryDomain, decisionCurationDomain, decisionReviewDomain, factsDomain], contexts: [recall],
    finalizations: [hostedSummaryFinalization],
    providedServices: [
      { localId: 'summary-plan', token: summaryPlanToken },
      { localId: 'summary-read', token: summaryReadToken },
      { localId: 'memory-plan', token: memoryPlanToken },
      { localId: 'memory-search', token: memorySearchToken },
      { localId: 'background-consumer-inventory', token: backgroundConsumerInventoryToken },
      { localId: 'background-consumer-plan', token: backgroundConsumerPlanToken },
    ],
    tools: [{
      localId: 'impact', access: 'read', operationId: readImpact.localId,
      title: 'Inspect code impact',
      description: 'Read a repository-relative path and optional symbol. Returns static caller and test candidates for a partial worktree snapshot, plus recent cited decisions. Optionally include linkedPullRequest {host, repository, number} for host check counts. Check coverage and citation freshness. Checks do not cover local edits.',
    }, {
      localId: readCode.localId, access: 'read', operationId: readCode.localId,
      title: 'Query project code',
      description: 'Search symbols, references, callers, dependencies and tests in this thread’s checkout. For unused private functions and private Java methods use operation dead-code and filePath. Dynamic entrypoints can still be live, and an answer without users does not show that a symbol is unused. Use repository-relative paths. For a registered folder, pass repository from code-repositories. Check coverage and freshness before relying on static candidates. Requires filesystem read access.',
    }, {
      localId: readRepositories.localId, access: 'read', operationId: readRepositories.localId, descendantRead: true,
      title: 'List code repositories',
      description: 'List the available Git folders for this thread with empty input. Use the returned id as repository in code-query or code-lineage. IDs are specific to a thread and checkout.',
    }, {
      localId: readCodeLineage.localId, access: 'read', operationId: readCodeLineage.localId, descendantRead: true,
      title: 'Trace recorded edits to current symbols',
      description: 'Inspect this thread’s recorded edits with {filePath, symbol?, repository?}. Use repository-relative paths. Only matched, unambiguous saved changes can link to current declarations. Inspect gaps, run status and coverage. A recorded edit does not establish authorship.',
    }, {
      localId: readDelegation.localId, access: 'read', operationId: readDelegation.localId,
      title: 'Expand delegated work',
      description: 'Read one local descendant with {threadId, read, input}. Use summary or repositories with empty input. Use history with {query, limit?} or {runId, revision?, maxChars?} for opted-in summaries and cited excerpts. Use lineage with {filePath, symbol?, repository?} for edit evidence. Use the child’s repository IDs. This read never starts generation.',
    }, {
      localId: readDecisions.localId, access: 'read', operationId: readDecisions.localId,
      title: 'Search project decisions',
      description: 'List saved decisions for this project, optionally filtered by repository-relative path. Supply a query for ranked matches with score and decay. Ranking requires filesystem read access. Use code impact to verify citations.',
    }, {
      localId: readHostedSummary.localId, descendantRead: true, access: 'read', operationId: readHostedSummary.localId,
      title: 'Read thread summary',
      description: 'Read the latest cited summary of this thread with empty input. Summaries require explicit opt-in. Check the state before using the result. This read never starts generation.',
    }, discoverDelegationTool, { ...hostedSummaryHistoryTool, descendantRead: true }, threadActivityTool, comparePeerActivityTool, ...factTools],
    operations: [
      projectRepositories, projectMembers, projectSurvey, projectLand, threadSurvey, projectGraph, threadGraph, projectPlaces, threadPlaces, openIssues, boatChecks, readSquad, readImpact, readCode, readRepositories, readCodeLineage, readDelegationDiscovery, readDelegation, readDecisions,
      readActivity, comparePeerActivity, readHostedSummary, hostedSummarySourceDefinition,
      hostedSummaryHistoryDefinition, readDecisionCuration, readModelReview, generationModels,
      readAdoptedDecisions, readAdoptedSummaries, searchMemory,
    ].map(({ localId, version, scope, access }) => ({ localId, version, scope, access })),
    contributions: [
      { kind: 'workspace.panel', localId: 'agents', title: 'TraceDecay Agents', order: 30 },
      { kind: 'view.contribution', surface: 'file.preview.actions', localId: 'file-relationships', order: 30 },
      { kind: 'navigation.page', localId: 'squad', title: 'TraceDecay Squad', order: 30 },
      { kind: 'search.source', localId: 'background-consumers', order: 40 },
      { kind: 'composer.context.codec', localId: 'background-context', order: 40, schemaVersion: 1 },
    ],
    artifacts: {
      node: { entry: nodeEntry, expose: './feature' },
      web: { entry: webEntry, expose: './ui' },
    },
  };
}
