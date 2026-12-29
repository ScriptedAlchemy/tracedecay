import { FeatureEvidence } from '@t3tools/plugin-api/feature-evidence';
import { FeatureInvocation, implementFeatureOperation } from '@t3tools/plugin-api/feature-server';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import { decodeFileItem, fileObservations } from './fileEvidence.ts';
import { readWhole, workspaceFor } from './lcm/turnEvidence.ts';
import { recordReader } from './recordReader.ts';
import { linkedWorkEvidence } from './linkedWorkDefinition.ts';

/** T3 already resolved the link. A thread observation never asserts membership in the PR diff. */
export const linkedWork = implementFeatureOperation(linkedWorkEvidence, ({ target, reviewPaths }) => Effect.gen(function* () {
  const { scope } = yield* FeatureInvocation;
  const evidence = yield* FeatureEvidence;
  const workspace = yield* workspaceFor(scope);
  const { revision } = workspace;
  const page = yield* evidence.query({ kind: 'turn-item', turnItemFilter: 'file-changes', revision, limit: 12 });
  if (page.revision !== revision) return { recordedChanges: [] };
  const reader = recordReader(evidence, 'turn-item', revision);
  const rows = page.items.filter(row => row.characters <= 32_768);
  reader.want(rows.map(row => row.id));
  const changes = [];
  for (const row of rows) {
    const decoded = decodeFileItem(yield* readWhole(reader, row.id));
    if (!Result.isSuccess(decoded)) continue;
    const item = decoded.success;
    if (item.type !== 'file_change' || item.id !== row.id || item.threadId !== scope.threadId ||
        item.status !== 'completed' || item.toolNonExecutionKind || !item.completedAt) continue;
    for (const file of fileObservations(item, workspace, null, new Set())) {
      if (file.path.length <= 512)
        changes.push({ path: file.path, itemId: item.id, runId: item.runId, at: file.at });
    }
  }
  if ((yield* workspaceFor(scope)).revision !== revision) return { recordedChanges: [] };
  const review = new Set(target.kind === 'pull-request' ? reviewPaths : []);
  changes.sort((a, b) => Number(review.has(b.path)) - Number(review.has(a.path)) || b.at.localeCompare(a.at));
  const seen = new Set<string>();
  const recordedChanges = [];
  for (const { itemId, runId, path } of changes) {
    if (seen.has(path)) continue;
    seen.add(path);
    recordedChanges.push({ itemId, runId, path });
    if (recordedChanges.length === 5) break;
  }
  return { recordedChanges };
}).pipe(Effect.orElseSucceed(() => ({ recordedChanges: [] }))));
