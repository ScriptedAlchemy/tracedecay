import { createHash } from 'node:crypto';
import { OrchestrationV2ConversationMessageJson, OrchestrationV2RunJson } from '@t3tools/contracts';
import { FeatureEvidence, FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { AdoptionError, sameProject, type AdoptionExport, type AdoptionProject } from './schema.ts';
import { readAdoption } from './store.ts';

type Snapshot = Extract<AdoptionExport['payload'], { type: 'snapshot' }>;
type Summary = Snapshot['summaries'][number];
type Source = Extract<Summary['sources'][number], { kind: 'message' }>;
type Message = typeof OrchestrationV2ConversationMessageJson.Type;

const maxEdges = 128;
const maxFanIn = 24;
const maxRecordCharacters = 32_768;
const pageSize = 8_192;
const stale = () => new FeatureEvidenceError({ reason: 'stale' });
const incomplete = () => new FeatureEvidenceError({ reason: 'invalid-input' });
const missing = () => new FeatureEvidenceError({ reason: 'not-found' });
const decodeMessage = Schema.decodeUnknownEffect(Schema.fromJsonString(OrchestrationV2ConversationMessageJson));
const decodeRun = Schema.decodeUnknownEffect(Schema.fromJsonString(OrchestrationV2RunJson));

function orderedSources(summaries: Snapshot['summaries'], root: Summary) {
  const byId = new Map(summaries.map(summary => [summary.id, summary]));
  const sources: Source[] = [];
  let edges = 0;
  function visit(summary: Summary, ancestors: Set<string>): boolean {
    if (summary.scrubbed || summary.threadId !== root.threadId || ancestors.has(summary.id) ||
        summary.sources.length > maxFanIn) return false;
    ancestors.add(summary.id);
    for (const source of summary.sources) {
      if (++edges > maxEdges || source.kind !== summary.sources[0].kind) return false;
      if (source.kind === 'message') sources.push(source);
      else {
        const child = byId.get(source.summaryId);
        if (child === undefined || !visit(child, ancestors)) return false;
      }
    }
    ancestors.delete(summary.id);
    return true;
  }
  return visit(root, new Set()) ? sources : null;
}

const readJson = Effect.fn('TraceDecay.adoptionEvidenceRecord')(function* (
  kind: 'message' | 'run', id: string, revision: string,
) {
  const evidence = yield* FeatureEvidence;
  const chunks: string[] = [];
  let offset = 0;
  let total: number | undefined;
  for (let page = 0; page < maxRecordCharacters / pageSize; page++) {
    const part = yield* evidence.readRecord({ kind, id, revision, offset, limit: pageSize });
    if (part.revision !== revision) return yield* stale();
    total ??= part.characters;
    let count = 0;
    for (const _ of part.json) count++;
    const end = offset + count;
    if (part.characters !== total || total > maxRecordCharacters || count === 0 || count > pageSize || end > total)
      return yield* incomplete();
    chunks.push(part.json);
    if (part.completeness === 'complete' && part.nextOffset === null && end === total) return chunks.join('');
    if (part.completeness !== 'more' || part.nextOffset !== end || end >= total) return yield* incomplete();
    offset = end;
  }
  return yield* incomplete();
});

// The fork sanitizes binary payloads before hashing. Refuse bodies that might
// require that transformation until the host exposes the same sanitizer.
function forkTextDigest(message: Message): string | null {
  const { text, role, senderThreadId, linkedSender, creationSource } = message;
  const trimmed = text.trim();
  if (!trimmed || /^[{\[]/.test(trimmed) ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800-\udfff\ufffd]|\bdata:|\[(?:(?:binary )?payload omitted|redacted|omitted|source unavailable)/iu.test(text) ||
      /[A-Za-z0-9+/_=-]{4096}|^[A-Za-z0-9+/_=-]{64,}\r?$/m.test(text)) return null;

  // Historical assistant sources and ordinary user input hash the body directly.
  // User-role agent or automation messages bind the fork's provenance tuple.
  const automated = message.notification !== undefined || message.delegatedCompletion !== undefined ||
    message.scheduledTaskId !== undefined;
  const hasSender = senderThreadId !== undefined || linkedSender !== undefined;
  const createdBy = hasSender ? 'agent' : automated && message.createdBy === 'user' ? 'system' : message.createdBy;
  const input = role === 'assistant' || (createdBy === 'user' && !automated) ? text : JSON.stringify([
    'message-provenance-v1', createdBy, creationSource, senderThreadId ?? null,
    linkedSender === undefined ? null : [linkedSender.environmentId, linkedSender.threadId, linkedSender.title],
    text,
  ]);
  return createHash('sha256').update(input).digest('hex');
}

function isTextBoundary(text: string, offset: number) {
  const previous = text.charCodeAt(offset - 1);
  const next = text.charCodeAt(offset);
  return !(previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff);
}

export const verifyAdoptionLineage = Effect.fn('TraceDecay.verifyAdoptionLineage')(function* (
  target: AdoptionProject, summaryId: string,
) {
  const before = yield* readAdoption(target);
  if (!before) return yield* missing();
  const { payload, revision } = before.record.export;
  if (payload.type === 'retraction') return yield* new AdoptionError({ reason: 'retracted' });

  const { scope } = yield* FeatureServiceInvocation;
  const root = payload.summaries.find(summary => summary.id === summaryId);
  if (scope.type !== 'thread') return yield* new AdoptionError({ reason: 'unauthorized' });
  if (!root) return yield* missing();
  if (scope.threadId !== root.threadId) return yield* new AdoptionError({ reason: 'scope-mismatch' });
  const sources = orderedSources(payload.summaries, root);
  if (sources === null) return yield* incomplete();

  const evidence = yield* FeatureEvidence;
  const readWorkspace = evidence.readWorkspace.pipe(Effect.flatMap(workspace =>
    sameProject(workspace.scope, scope) && workspace.scope.threadId === scope.threadId &&
    !workspace.projectDeleted && !workspace.threadDeleted && !workspace.projectArchived && !workspace.threadArchived
      ? Effect.succeed(workspace)
      : Effect.fail(new FeatureEvidenceError({ reason: 'invalid-scope' })),
  ));
  const workspace = yield* readWorkspace;
  const evidenceRevision = workspace.revision;
  const messages = new Map<string, { digest: string; message: Message }>();
  const runs = new Map<string, typeof OrchestrationV2RunJson.Type.status>();
  for (const source of sources) {
    let verified = messages.get(source.messageId);
    if (!verified) {
      const message = yield* decodeMessage(yield* readJson('message', source.messageId, evidenceRevision))
        .pipe(Effect.mapError(incomplete));
      if (message.id !== source.messageId || message.threadId !== scope.threadId ||
          message.streaming || (message.role !== 'user' && message.role !== 'assistant')) return yield* stale();
      if (message.runId !== null) {
        let status = runs.get(message.runId);
        if (status === undefined) {
          const run = yield* decodeRun(yield* readJson('run', message.runId, evidenceRevision))
            .pipe(Effect.mapError(incomplete));
          if (run.id !== message.runId || run.threadId !== scope.threadId) return yield* stale();
          status = run.status;
          runs.set(run.id, status);
        }
        // Scoped evidence has no sent/held filter for a user message. A held
        // run can still contain unsent queued input in its canonical records.
        if (status === 'rolled_back' || (message.role === 'user' && (status === 'queued' || status === 'cancelled')))
          return yield* stale();
      }
      const digest = forkTextDigest(message);
      if (digest === null) return yield* incomplete();
      verified = { digest, message };
      messages.set(source.messageId, verified);
    }
    const { message, digest } = verified;
    const { range } = source;
    if (source.digest !== digest || (source.runId !== undefined && source.runId !== message.runId)) return yield* stale();
    if (range === undefined ? message.text.length > 6_000 :
        range.total !== message.text.length || !isTextBoundary(message.text, range.start) ||
        !isTextBoundary(message.text, range.end)) return yield* incomplete();
  }

  const after = yield* readAdoption(target);
  if (after?.record.export.payload.type === 'retraction') return yield* new AdoptionError({ reason: 'retracted' });
  if (after?.collectionRevision !== before.collectionRevision || after.record.digest !== before.record.digest ||
      (yield* readWorkspace).revision !== evidenceRevision) return yield* stale();
  return {
    summaryId, revision, adoptionDigest: before.record.digest, evidenceRevision,
    sources: sources.map(({ messageId, digest, range }) => ({ messageId, digest, ...(range && { range }) })),
  };
});
