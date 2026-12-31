import type { FeatureToolDeclaration } from '@t3tools/plugin-api/feature-release';
import { readModelReview } from './curation/assistDefinition.ts';
import { readDecisionCuration } from './curation/definition.ts';
import { threadGraph, threadSurvey } from './schema.ts';

export const agentReads = [{
  localId: threadSurvey.localId, access: 'read', operationId: threadSurvey.localId,
  title: 'Survey this checkout',
  description: 'Start with {directory: "", offset: 0, branches: false} for files, folders and change counts. Use a repository-relative directory, filesOnly for recursive files, search for checkout-wide path matches, or branches: true for branch tips. Advance offset by entries returned (tips for branches) until it reaches total. total counts the entries to page; count counts files beneath the directory, so it can exceed total. Check partial. For a registered folder pass repository from code-repositories. Keep that input ID for checkout-graph. Requires filesystem read access.',
}, {
  localId: threadGraph.localId, access: 'read', operationId: threadGraph.localId,
  title: 'Inspect static links across files',
  description: 'Pass checkoutId and head from checkout-map, the same optional repository input, and paths with 1 to 12 repository-relative files. Returns a partial graph with directed edges, resolution authority and unresolved counts. Check coverage and truncation before drawing conclusions. Edges do not prove execution. On stale, repeat the survey. Requires filesystem read access.',
}, {
  localId: readDecisionCuration.localId, access: 'read', operationId: readDecisionCuration.localId,
  title: 'Read feedback on cited decisions',
  description: 'Pass path, worktree and digest from a ready impact analysis. Include the top-level projectRevision from impact to get matching decisions alongside feedback and decisions flagged for review. On stale, refresh impact. This read records no feedback. Requires filesystem read access.',
}, {
  localId: readModelReview.localId, access: 'read', operationId: readModelReview.localId,
  title: 'Check a decision review',
  description: 'Read the status or saved recommendation for one flagged decision. Use the same path, worktree and digest as decision-curation, its feedbackRevision and a decisionRevision from its review list. An uncertain result means dispatch could not be confirmed. This read never starts a model. Requires filesystem read access.',
}] as const satisfies readonly FeatureToolDeclaration[];
