import type { FeatureClient } from '@t3tools/plugin-api/feature-client';
import type { RecordedEdits } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import { observationId, readResidentLineage, type ResidentScope } from './residentEvidence.ts';

/** Which of this thread's recorded edits still stand, line for line, in the file's current bytes. */
export async function readRecordedEdits(
  client: FeatureClient, scope: ResidentScope, path: string, signal: AbortSignal,
): Promise<RecordedEdits | null> {
  const read = await readResidentLineage(client, scope, { threadId: scope.threadId, via: 'thread' }, path, signal);
  if (!read.ok) return null;
  const { edits, sourceDigest, coverage } = read.result;
  const verified = coverage.checkout === 'verified';
  const rows = await Promise.all(edits.map(async edit => {
    const states = new Set(edit.hunks.map(hunk => hunk.state));
    const known = verified && edit.filePath === path && states.size > 0 &&
      [...states].every(state => state === 'matched' || state === 'historical');
    const standing = !known ? 'unknown' as const : states.size === 2 ? 'part' as const
      : states.has('matched') ? 'matched' as const : 'superseded' as const;
    return [await observationId(scope, scope.threadId, edit.itemId), standing] as const;
  }));
  return { digest: verified ? sourceDigest : null, edits: new Map(rows) };
}
