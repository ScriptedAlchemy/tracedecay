import { defineFeatureSkillPack } from '@t3tools/plugin-api/feature-skill-pack';
import type { FeatureProjectWorkerResource } from '@t3tools/plugin-api/feature-project-workers';
import type { FeaturePluginRelease } from '@t3tools/plugin-api/feature-release';
import { featureHostCompatibility } from '@t3tools/plugin-api/feature-sharing';
import { agentReads } from './agentReads.ts';
import { decisionReviewDomain, decisionReviewReceiptCollection, readModelReview } from './curation/assistDefinition.ts';
import { decisionCurationDomain, decisionFeedbackCollection, readDecisionCuration } from './curation/definition.ts';
import { factsCollection, factsDomain, factTools, searchMemory } from './facts/definition.ts';
import {
  conversationSummariesScreen, projectSummaryCollection, projectSummaryDomain, projectSummaryFinalization, projectSummaryTools, readEarlierTurns, readProjectSummary,
  readConversationSummariesScreen, readProjectSummarySettings, searchProjectSummaries, threadReadEvidence, threadSearchEvidence,
} from './lcm/projectDefinition.ts';
import { linkedWorkEvidence } from './linkedWorkDefinition.ts';
import { landCollection } from './land.ts';
import { mapCollection } from './savedMaps.ts';
import { comparePeerActivity, comparePeerActivityTool, readActivity, threadActivityTool } from './peerActivity.ts';
import { readCodeSource } from './codeSourceDefinition.ts';
import { readCode, readRepositories } from './codeQueryDefinition.ts';
import { readCodeLineage } from './lineage/definition.ts';
import { discoverDelegationTool, readDelegationDiscovery } from './delegation/discover.ts';
import { readDelegation } from './delegation/expand.ts';
import { readDecisions } from './decisionSearchDefinition.ts';
import { boatChecks, decisionDomain, decisions, readImpact } from './impact.ts';
import { readSquadScreen, squadScreen } from './squadScreen.ts';
import { readSymbolSearchScreen, symbolSearchScreen } from './symbolSearchDefinition.ts';
import { generationModels, identity, openIssues, openPullRequests, readSquad, projectRepositories, projectWorktrees, projectMembers, projectSurvey, projectLand, threadSurvey, projectGraph, threadGraph, projectPlaces, threadPlaces } from './schema.ts';

export const skills = defineFeatureSkillPack({ prefix: 'tracedecay' });

export const recall = {
  localId: 'recall', version: 4, order: 30, policy: 'optional', maxTokens: 1024,
  phases: ['start', 'steer'], handoffSummary: '1',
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
    ...identity, ...featureHostCompatibility, format: 29, projectStorageWatch: '1',
    evidence: { version: '3', messageTurnItems: true, openIssues: true, projectThreads: true, openPullRequests: true, projectWorktrees: true, projectFolder: true, latestCompaction: true, checkoutExclusions: true, checkpointFileVersions: true },
    projectWorkers: [projectWorker(resources), landWorker],
    projectStorage: [collection, decisions, decisionFeedbackCollection,
      decisionReviewReceiptCollection, landCollection, mapCollection, factsCollection, projectSummaryCollection],
    domains: [decisionDomain, decisionCurationDomain, decisionReviewDomain, factsDomain, projectSummaryDomain], contexts: [recall],
    finalizations: [projectSummaryFinalization],
    tools: [{
      localId: 'impact', access: 'read', operationId: readImpact.localId,
      title: 'Inspect code impact',
      description: 'Read a repository-relative path and optional symbol. Returns static caller and test candidates for a partial worktree snapshot, plus recent cited decisions. When analysis is repository-required, pass repository from code-repositories. Optionally include linkedPullRequest {host, repository, number} for host check counts. Check coverage and citation freshness. Checks do not cover local edits.',
    }, {
      localId: readCode.localId, access: 'read', operationId: readCode.localId,
      title: 'Query project code',
      description: 'Search symbols, references, callers, dependencies and tests in this thread’s checkout. For private functions and exports that nothing uses, use operation dead-code, with filePath for one file or without it for the whole checkout. Dynamic entrypoints can still be live, and an answer without users does not show that a symbol is unused. Use repository-relative paths. Pass repository or worktreeId from code-repositories. A thread branch alone does not select a checkout. Compare checkoutPath, index.headCommit and index.indexedCommit. Check coverage and freshness before relying on static candidates. Requires filesystem read access.',
    }, {
      localId: readCodeSource.localId, access: 'read', operationId: readCodeSource.localId,
      title: 'Read project source',
      description: 'Read saved source in this thread’s checkout with {symbol: {name, filePath?, line?}} or {path, startLine, endLine} (inclusive, up to 2000 lines). Use repository-relative paths. Optional repository from code-repositories and maxBytes up to 65536. Check digest and truncation. Reduce maxBytes if the JSON reply exceeds the frame limit. Requires filesystem read access.',
    }, {
      localId: readRepositories.localId, access: 'read', operationId: readRepositories.localId, descendantRead: true,
      title: 'List code repositories',
      description: 'Use {} for registered folders. Pass the id as repository to code-query, code-source, code-lineage or impact. For linked checkouts use {worktrees:true}, follow nextOffset with offset, and pass the id as worktreeId to code-query. IDs are scoped to this thread and checkout. List again if unavailable.',
    }, {
      localId: readCodeLineage.localId, access: 'read', operationId: readCodeLineage.localId, descendantRead: true,
      title: 'Trace recorded edits to current symbols',
      description: 'Inspect this thread’s recorded edits with {filePath, symbol?, repository?}. Use repository-relative paths. Only matched, unambiguous saved changes can link to current declarations. Inspect gaps, run status and coverage. A recorded edit does not establish authorship.',
    }, {
      localId: readDelegation.localId, access: 'read', operationId: readDelegation.localId,
      title: 'Expand delegated work',
      description: 'Read one local descendant with {threadId, read, input}. Use repositories with empty input. Use lineage with {filePath, symbol?, repository?} for edit evidence. Use only IDs from that child’s repositories read. List again if a selection becomes unavailable. This read never starts generation.',
    }, {
      localId: readDecisions.localId, access: 'read', operationId: readDecisions.localId,
      title: 'Search project decisions',
      description: 'List saved decisions for this project, optionally filtered by repository-relative path. Supply a query for ranked matches with score and decay. Ranking requires filesystem read access. Use code impact to verify citations.',
    }, discoverDelegationTool, threadActivityTool, comparePeerActivityTool, ...factTools, ...projectSummaryTools, ...agentReads],
    skillPack: skills.skillPack,
    operations: [
      skills.operation,
      projectRepositories, projectWorktrees, projectMembers, projectSurvey, projectLand, threadSurvey, projectGraph, threadGraph, projectPlaces, threadPlaces, openIssues, openPullRequests, boatChecks, readSquad, readImpact, readCode, readCodeSource, readRepositories, readCodeLineage, readDelegationDiscovery, readDelegation, readDecisions,
      readActivity, comparePeerActivity, readDecisionCuration, readModelReview, generationModels,
      searchMemory, threadSearchEvidence, threadReadEvidence, linkedWorkEvidence,
      readSquadScreen, readSymbolSearchScreen, readConversationSummariesScreen, readProjectSummarySettings, searchProjectSummaries, readProjectSummary, readEarlierTurns,
    ].map(({ localId, version, scope, access }) => ({ localId, version, scope, access })),
    screens: [conversationSummariesScreen, squadScreen, symbolSearchScreen],
    contributions: [
      { kind: 'workspace.panel', localId: 'agents', title: 'TraceDecay Agents', order: 30 },
      { kind: 'view.contribution', surface: 'file.preview.actions', localId: 'file-relationships', order: 30 },
      { kind: 'navigation.page', localId: 'squad', title: 'TraceDecay Squad', order: 30 },
      { kind: 'search.source', localId: 'decision-search', order: 40 },
    ],
    artifacts: {
      node: { entry: nodeEntry, expose: './feature' },
      web: { entry: webEntry, expose: './ui' },
    },
  };
}
