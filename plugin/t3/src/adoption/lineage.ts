import { createHash } from 'node:crypto';
import { OrchestrationV2ConversationMessageJson, OrchestrationV2RunJson, OrchestrationV2TurnItemJson,
  type PluginOperationScope } from '@t3tools/contracts';
import type { FeatureContextRequest } from '@t3tools/plugin-api/feature-context';
import { FeatureEvidence, FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { AdoptionError, sameProject, type AdoptionExport, type AdoptionProject } from './schema.ts';
import { readAdoption, readContextAdoption, readHandedOffAdoption } from './store.ts';

type Snapshot = Extract<AdoptionExport['payload'], { type: 'snapshot' }>;
type Summary = Snapshot['summaries'][number];
type Source = Exclude<Summary['sources'][number], { kind: 'summary' }>;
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
const decodeItem = Schema.decodeUnknownEffect(Schema.fromJsonString(OrchestrationV2TurnItemJson));
const terminal = new Set(['completed', 'failed', 'cancelled', 'interrupted']);

function orderedSources(summaries: Snapshot['summaries'], root: Summary) {
  const byId = new Map(summaries.map(summary => [summary.id, summary]));
  const sources: Source[] = [];
  let edges = 0;
  function visit(summary: Summary, ancestors: Set<string>): boolean {
    if (summary.scrubbed || summary.threadId !== root.threadId || ancestors.has(summary.id) ||
        summary.sources.length > maxFanIn) return false;
    ancestors.add(summary.id);
    for (const source of summary.sources) {
      if (++edges > maxEdges || (source.kind === 'summary') !== (summary.sources[0].kind === 'summary')) return false;
      if (source.kind !== 'summary') sources.push(source);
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
  kind: 'message' | 'run' | 'turn-item', id: string, revision: string,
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
function isPlainEvidence(text: string) {
  return !/^[{\[]/.test(text.trimStart()) &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800-\udfff\ufffd]|\bdata:|\[(?:(?:binary )?payload omitted|redacted|omitted|source unavailable)/iu.test(text) &&
    !/[A-Za-z0-9+/_=-]{4096}|^[A-Za-z0-9+/_=-]{64,}\r?$/m.test(text);
}

function forkCommandText(item: typeof OrchestrationV2TurnItemJson.Type): string | null {
  if (item.type !== 'command_execution' || !terminal.has(item.status) || item.outputOmitted ||
      !isPlainEvidence(item.input) || (item.output !== undefined && !isPlainEvidence(item.output))) return null;
  return JSON.stringify({ type: item.type, status: item.status, input: item.input,
    output: item.output, exitCode: item.exitCode }, null, 2);
}

function forkTextDigest(message: Message): string | null {
  const { text, role, senderThreadId, linkedSender, creationSource } = message;
  if (!text.trim() || !isPlainEvidence(text)) return null;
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

type StoredAdoption = Effect.Success<ReturnType<typeof readAdoption>>;

// Summary expansion and explicit fact recall use the same canonical message,
// run, redaction and snapshot fences. Neither path fabricates source records.
const verifySources = <E, R>(before: NonNullable<StoredAdoption>, read: Effect.Effect<StoredAdoption, E, R>,
  sources: readonly Source[], scope: PluginOperationScope) => Effect.gen(function* () {
  if (sources.length === 0 || sources.length > maxEdges || sources.some(source =>
    source.projectId !== scope.projectId || source.threadId !== scope.threadId)) return yield* incomplete();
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
  const items = new Map<string, { digest: string; text: string }>();
  const runs = new Map<string, typeof OrchestrationV2RunJson.Type.status>();
  const runStatus = Effect.fn('TraceDecay.adoptionEvidenceRun')(function* (runId: string) {
    let status = runs.get(runId);
    if (status === undefined) {
      const run = yield* decodeRun(yield* readJson('run', runId, evidenceRevision)).pipe(Effect.mapError(incomplete));
      if (run.id !== runId || run.threadId !== scope.threadId) return yield* stale();
      status = run.status;
      runs.set(runId, status);
    }
    return status;
  });
  for (const source of sources) {
    let text: string;
    let digest: string;
    if (source.kind === 'turn_item') {
      let verified = items.get(source.itemId);
      if (!verified) {
        const item = yield* decodeItem(yield* readJson('turn-item', source.itemId, evidenceRevision))
          .pipe(Effect.mapError(incomplete));
        if (item.id !== source.itemId || item.threadId !== scope.threadId ||
            (item.runId !== null && (yield* runStatus(item.runId)) === 'rolled_back')) return yield* stale();
        const body = forkCommandText(item);
        if (body === null) return yield* incomplete();
        verified = { digest: createHash('sha256').update(body).digest('hex'), text: body };
        items.set(source.itemId, verified);
      }
      ({ text, digest } = verified);
    } else {
      let verified = messages.get(source.messageId);
      if (!verified) {
        const message = yield* decodeMessage(yield* readJson('message', source.messageId, evidenceRevision))
          .pipe(Effect.mapError(incomplete));
        if (message.id !== source.messageId || message.threadId !== scope.threadId ||
            message.streaming || (message.role !== 'user' && message.role !== 'assistant')) return yield* stale();
        if (message.runId !== null) {
          const status = yield* runStatus(message.runId);
          // Scoped records can contain input from a held run that was never sent.
          if (status === 'rolled_back' || (message.role === 'user' && (status === 'queued' || status === 'cancelled')))
            return yield* stale();
        }
        const hash = forkTextDigest(message);
        if (hash === null) return yield* incomplete();
        verified = { digest: hash, message };
        messages.set(source.messageId, verified);
      }
      if (source.runId !== undefined && source.runId !== verified.message.runId) return yield* stale();
      ({ digest } = verified);
      ({ text } = verified.message);
    }
    const { range } = source;
    if (source.digest !== digest) return yield* stale();
    if (range === undefined ? text.length > 6_000 :
        range.total !== text.length || !isTextBoundary(text, range.start) ||
        !isTextBoundary(text, range.end)) return yield* incomplete();
  }

  const after = yield* read;
  if (after?.record.export.payload.type === 'retraction') return yield* new AdoptionError({ reason: 'retracted' });
  if (after?.collectionRevision !== before.collectionRevision || after.record.digest !== before.record.digest ||
      (yield* readWorkspace).revision !== evidenceRevision) return yield* stale();
  return {
    revision: before.record.export.revision, adoptionDigest: before.record.digest, evidenceRevision,
    sources: sources.map(source => ({
      ...(source.kind === 'message' ? { messageId: source.messageId } : { itemId: source.itemId }),
      digest: source.digest, ...(source.range && { range: source.range }),
    })),
  };
});

// The maintenance task reads its authorized target. Ordinary readers require
// an explicit handoff; the source pass reopens that same read after validation.
const verifyLineage = <E, R>(summaryId: string, read: Effect.Effect<StoredAdoption, E, R>) => Effect.gen(function* () {
  const before = yield* read;
  if (!before) return yield* missing();
  const { payload } = before.record.export;
  if (payload.type === 'retraction') return yield* new AdoptionError({ reason: 'retracted' });
  const { scope } = yield* FeatureServiceInvocation;
  if (scope.type !== 'thread') return yield* new AdoptionError({ reason: 'unauthorized' });
  const root = payload.summaries.find(summary => summary.id === summaryId);
  if (!root) return yield* missing();
  if (scope.threadId !== root.threadId) return yield* new AdoptionError({ reason: 'scope-mismatch' });
  const sources = orderedSources(payload.summaries, root);
  if (sources === null) return yield* incomplete();
  return { summaryId, ...yield* verifySources(before, read, sources, scope) };
});

export const verifyAdoptionLineage = (target: AdoptionProject, summaryId: string) =>
  verifyLineage(summaryId, readAdoption(target)).pipe(Effect.withSpan('TraceDecay.verifyAdoptionLineage'));
export const verifyHandedOffLineage = (summaryId: string) =>
  verifyLineage(summaryId, readHandedOffAdoption()).pipe(Effect.withSpan('TraceDecay.verifyHandedOffLineage'));

export const verifyContextFact = Effect.fn('TraceDecay.verifyContextFact')(function* (
  request: FeatureContextRequest, factId: string,
) {
  const read = readContextAdoption(request);
  const before = yield* read;
  if (!before) return yield* missing();
  const { payload } = before.record.export;
  if (payload.type === 'retraction') return yield* new AdoptionError({ reason: 'retracted' });
  if (!before.record.handoff) return yield* missing();
  const fact = payload.facts.find(row => row.id === factId);
  const lineage = payload.fork?.facts.find(row => row.factId === factId);
  if (fact?.status !== 'saved' || lineage?.supersededBy != null) return yield* missing();
  // Message-only facts without canonical evidence stay in the inspection UI.
  // Retained user-source markers and categories are not invented citations.
  const sources = fact.sources.map(source => ({ ...source, kind: 'message' as const }));
  const verified = yield* verifySources(before, read, sources, request.scope);
  return { fact, ...verified, adoption: {
    digest: before.record.digest, handoffDigest: before.record.handoff.digest,
    collectionRevision: before.collectionRevision, source: before.record.export.source,
  }, supersedes: lineage?.supersedes ?? null, verdict: lineage?.verdict ?? null };
});
