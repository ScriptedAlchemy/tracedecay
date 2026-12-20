import { createHash } from 'node:crypto';
import { OrchestrationV2ConversationMessageJson, OrchestrationV2RunJson, OrchestrationV2TurnItemJson } from '@t3tools/contracts';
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

export const maxAdoptionEdges = 128;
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
      if (++edges > maxAdoptionEdges || (source.kind === 'summary') !== (summary.sources[0].kind === 'summary')) return false;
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
      item.toolNonExecutionKind !== undefined || item.deferredWork !== undefined ||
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

// A single evidence revision and per-read caches serve both summary lineage
// and explicit adopted fact recall. Neither reader trusts an imported digest alone.
export const openAdoptionEvidence = Effect.gen(function* () {
  const { scope } = yield* FeatureServiceInvocation;
  if (scope.type !== 'thread') return yield* new FeatureEvidenceError({ reason: 'invalid-scope' });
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
  const runs = new Map<string, Pick<typeof OrchestrationV2RunJson.Type, 'status' | 'startedAt'>>();
  const readRun = Effect.fn('TraceDecay.adoptionEvidenceRun')(function* (runId: string) {
    const cached = runs.get(runId);
    if (cached) return cached;
    const run = yield* decodeRun(yield* readJson('run', runId, evidenceRevision)).pipe(Effect.mapError(incomplete));
    if (run.id !== runId || run.threadId !== scope.threadId || run.status === 'rolled_back') return yield* stale();
    const visibility = { status: run.status, startedAt: run.startedAt };
    runs.set(runId, visibility);
    return visibility;
  });
  const verify = Effect.fn('TraceDecay.verifyAdoptionSource')(function* (source: Source) {
    if (source.threadId !== scope.threadId || source.projectId !== scope.projectId) return yield* stale();
    let text: string;
    let digest: string;
    if (source.kind === 'turn_item') {
      let verified = items.get(source.itemId);
      if (!verified) {
        const item = yield* decodeItem(yield* readJson('turn-item', source.itemId, evidenceRevision))
          .pipe(Effect.mapError(incomplete));
        if (item.id !== source.itemId || item.threadId !== scope.threadId) return yield* stale();
        if (item.runId !== null) yield* readRun(item.runId);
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
            message.streaming || message.workflowScript || message.idleCompaction !== undefined ||
            message.context?.guest !== undefined ||
            (message.role !== 'user' && message.role !== 'assistant')) return yield* stale();
        if (message.runId !== null) {
          const { status, startedAt } = yield* readRun(message.runId);
          // T3 keeps undelivered input in the projection. Cancellation after
          // a run started does not hide its already delivered input.
          if (message.role === 'user' && (status === 'queued' || (status === 'cancelled' && startedAt === null)))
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
  });
  const check = Effect.gen(function* () {
    if ((yield* readWorkspace).revision !== evidenceRevision) return yield* stale();
  });
  return { verify, check, evidenceRevision, threadId: scope.threadId };
});

type StoredAdoption = Effect.Success<ReturnType<typeof readAdoption>>;

// The maintenance task reads its authorized target. The ordinary release reads
// only a handed-off record. Both read it before and after the evidence pass.
const verifyLineage = <E, R>(summaryId: string, read: Effect.Effect<StoredAdoption, E, R>) => Effect.gen(function* () {
  const before = yield* read;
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

  const { verify, check, evidenceRevision } = yield* openAdoptionEvidence;
  for (const source of sources) yield* verify(source);

  const after = yield* read;
  if (after?.record.export.payload.type === 'retraction') return yield* new AdoptionError({ reason: 'retracted' });
  if (after?.collectionRevision !== before.collectionRevision || after.record.digest !== before.record.digest)
    return yield* stale();
  yield* check;
  return {
    summaryId, revision, adoptionDigest: before.record.digest, evidenceRevision,
    sources: sources.map(source => ({
      ...(source.kind === 'message' ? { messageId: source.messageId } : { itemId: source.itemId }),
      digest: source.digest, ...(source.range && { range: source.range }),
    })),
  };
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
  if (!before?.record.handoff || before.record.export.payload.type !== 'snapshot') return yield* missing();
  const { payload, source } = before.record.export;
  const fact = payload.facts.find(row => row.id === factId);
  const lineage = payload.fork?.facts.find(row => row.factId === factId);
  if (fact?.status !== 'saved' || lineage?.supersededBy != null || !fact.content.trim() ||
      !fact.sources.length || fact.sources.length > maxAdoptionEdges) return yield* missing();
  const evidence = yield* openAdoptionEvidence;
  for (const citation of fact.sources) yield* evidence.verify({ ...citation, kind: 'message' });
  const after = yield* read;
  if (after?.collectionRevision !== before.collectionRevision || after.record.digest !== before.record.digest ||
    after.record.handoff?.digest !== before.record.handoff.digest) return yield* stale();
  yield* evidence.check;
  return { fact, evidenceRevision: evidence.evidenceRevision, adoption: {
    digest: before.record.digest, handoffDigest: before.record.handoff.digest,
    collectionRevision: before.collectionRevision, source,
  }, supersedes: lineage?.supersedes ?? null, verdict: lineage?.verdict ?? null };
});
