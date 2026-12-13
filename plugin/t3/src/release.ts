import { memoryPlanToken, summaryPlanToken, summaryReadToken } from '@t3tools/plugin-api/feature-services';
import type { FeatureProjectWorkerResource } from '@t3tools/plugin-api/feature-project-workers';
import type { FeaturePluginRelease } from '@t3tools/plugin-api/feature-release';
import { featureHostCompatibility } from '@t3tools/plugin-api/feature-sharing';
import { boatChecks, decisionDomain, decisions, readImpact } from './impact.ts';
import { identity, openIssues, readSquad, projectSurvey, threadSurvey } from './schema.ts';

export const recall = {
  localId: 'recall', version: 1, order: 30, policy: 'optional', maxTokens: 1024,
  phases: ['start', 'steer'],
} as const;

export const collection = {
  localId: 'execution', schemaVersion: 1, minimumReaderVersion: 1, migrations: [],
} as const;
declare const __TRACEDECAY_RESOURCES__: readonly FeatureProjectWorkerResource[];
function projectWorker(resources: readonly FeatureProjectWorkerResource[]) {
  return {
    ...(resources[0] && { resources: [resources[0], ...resources.slice(1)] as const }),
    localId: 'project', version: 8, evidence: { version: '2' },
    restart: { attempts: 3, delayMs: 500 },
  } as const;
}
export const worker = projectWorker(typeof __TRACEDECAY_RESOURCES__ === 'undefined' ? [] : __TRACEDECAY_RESOURCES__);

export function traceDecayRelease(nodeEntry: string, webEntry: string, resources: readonly FeatureProjectWorkerResource[] = []): FeaturePluginRelease {
  return {
    ...identity, ...featureHostCompatibility, format: 29,
    evidence: { version: '3', openIssues: true },
    projectWorkers: [projectWorker(resources)], projectStorage: [collection, decisions],
    domains: [decisionDomain], contexts: [recall],
    providedServices: [
      { localId: 'summary-plan', token: summaryPlanToken },
      { localId: 'summary-read', token: summaryReadToken },
      { localId: 'memory-plan', token: memoryPlanToken },
    ],
    tools: [{
      localId: 'impact', access: 'read', operationId: readImpact.localId,
      title: 'Inspect code impact',
      description: 'Read a repository-relative path and optional symbol. Returns static caller and test candidates for a partial worktree snapshot, plus recent cited decisions. Optionally include linkedPullRequest {host, repository, number} for host check counts. Check coverage and citation freshness. Checks do not cover local edits.',
    }],
    operations: [
      { localId: projectSurvey.localId, version: projectSurvey.version, scope: 'project', access: 'read' },
      { localId: threadSurvey.localId, version: threadSurvey.version, scope: 'thread', access: 'read' },
      { localId: openIssues.localId, version: openIssues.version, scope: 'project', access: 'read' },
      { localId: boatChecks.localId, version: boatChecks.version, scope: 'thread', access: 'read' },
      { localId: readSquad.localId, version: readSquad.version, scope: 'project', access: 'read' },
      { localId: readImpact.localId, version: readImpact.version, scope: 'thread', access: 'read' },
    ],
    contributions: [
      { kind: 'workspace.panel', localId: 'agents', title: 'TraceDecay Agents', order: 30 },
      { kind: 'navigation.page', localId: 'squad', title: 'TraceDecay Squad', order: 30 },
    ],
    artifacts: {
      node: { entry: nodeEntry, expose: './feature' },
      web: { entry: webEntry, expose: './ui' },
    },
  };
}
