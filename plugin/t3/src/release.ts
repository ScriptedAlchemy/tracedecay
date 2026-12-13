import { defineFeatureOperation } from '@t3tools/plugin-api/feature';
import { FeatureEvidencePage } from '@t3tools/plugin-api/feature-evidence';
import type { FeatureProjectWorkerResource } from '@t3tools/plugin-api/feature-project-workers';
import type { FeaturePluginRelease } from '@t3tools/plugin-api/feature-release';
import { featureHostCompatibility } from '@t3tools/plugin-api/feature-sharing';
import * as Schema from 'effect/Schema';
import { readCode } from './codeQuery.ts';
import { readDecisions } from './decisionSearch.ts';
import { boatChecks, decisionDomain, decisions, readImpact } from './impact.ts';
import { identity, openIssues, readSquad, projectSurvey, threadSurvey } from './schema.ts';
import { memoryPlanToken, summaryPlanToken, summaryReadToken } from './services.ts';

export const recall = {
  localId: 'recall', version: 1, order: 30, policy: 'optional', maxTokens: 1024,
  phases: ['start', 'steer'],
} as const;

export const collection = {
  localId: 'execution', schemaVersion: 1, minimumReaderVersion: 1, migrations: [],
} as const;

export const activityLimit = 100;
const count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: activityLimit }));
export const readActivity = defineFeatureOperation({
  localId: 'thread-activity', version: '1', scope: 'thread', access: 'read',
  input: Schema.Record(Schema.String, Schema.Never),
  output: Schema.Struct({
    revision: FeatureEvidencePage.fields.revision,
    counts: Schema.Struct({ messages: count, runs: count }),
    coverage: Schema.Literals(['complete', 'partial']),
  }),
  error: Schema.Never,
});

declare const __TRACEDECAY_RESOURCES__: readonly FeatureProjectWorkerResource[];
function projectWorker(resources: readonly FeatureProjectWorkerResource[]) {
  return {
    ...(resources[0] && { resources: [resources[0], ...resources.slice(1)] as const }),
    localId: 'project', version: 9, evidence: { version: '2' },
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
    }, {
      localId: readCode.localId, access: 'read', operationId: readCode.localId,
      title: 'Query project code',
      description: 'Search symbols, references, callers, dependencies and tests in this thread’s checkout. Use repository-relative paths. Check coverage and freshness before relying on static candidates. Requires filesystem read access.',
    }, {
      localId: readDecisions.localId, access: 'read', operationId: readDecisions.localId,
      title: 'Search project decisions',
      description: 'List saved decisions for this project, optionally filtered by repository-relative path. Supply a query for ranked matches with score and decay. Ranking requires filesystem read access. Use code impact to verify citations.',
    }, {
      localId: readActivity.localId, access: 'read', operationId: readActivity.localId, linkedEnvironments: true,
      title: 'Count thread activity',
      description: `Count messages and runs at one thread revision. Pass empty input. For a linked environment, specify its environmentId and threadId. Counts stop at ${activityLimit} each. Partial coverage means at least one count is a lower bound.`,
    }],
    operations: [
      projectSurvey, threadSurvey, openIssues, boatChecks, readSquad, readImpact, readCode, readDecisions, readActivity,
    ].map(({ localId, version, scope, access }) => ({ localId, version, scope, access })),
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
