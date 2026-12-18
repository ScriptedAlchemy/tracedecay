import assert from 'node:assert/strict';
import { FeatureDomainPlan, FeatureTaskContext, validateFeatureDomainImplementation } from '@t3tools/plugin-api/feature-domain';
import { FeatureEvidence, FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import { FeatureGeneration } from '@t3tools/plugin-api/feature-generation';
import { FeatureProjectStorage, FeatureProjectStorageError, FeatureProjectStorageWriter } from '@t3tools/plugin-api/feature-project-storage';
import { FeatureInvocation } from '@t3tools/plugin-api/feature-server';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { hostedSummary, hostedSummaryReader } from '../src/lcm/hosted.ts';
import { hostedSummaryCollection, hostedSummaryDomain, hostedSummaryFinalization } from '../src/lcm/hostedDefinition.ts';

// One project collection shared by several threads. It follows the legacy T3 store: one revision
// for the whole project, a receipt per task and mutation that wins over the expected
// revision, a conflict that writes nothing, and a publish write that settles with the plan.
const pluginId = 'tracedecay';
const enabledAt = '2026-12-12T00:00:00.000Z';
const startedAt = '2026-12-12T00:01:00.000Z';
const completedAt = '2026-12-12T00:02:00.000Z';
export const modelSelection = { instanceId: 'fixture', model: 'simulated' };
const domain = validateFeatureDomainImplementation(hostedSummary, hostedSummaryDomain);
const task = domain.tasks[0];
const command = domain.commands[0];
const decodePlan = Schema.decodeUnknownSync(FeatureDomainPlan);
const available = {
  tools: ['none'], history: ['isolated'], workspace: ['none'], userInstructions: ['none'],
  maxPromptBytes: 65_536, maxOutputTokens: 4096, maxTimeoutMs: 30_000,
};
const storageError = reason => new FeatureProjectStorageError({ reason });

/** Every party waits here until the last one arrives. Later arrivals pass through. */
export function barrier(parties) {
  const open = Effect.runSync(Deferred.make());
  let arrived = 0;
  return Effect.suspend(() => ++arrived >= parties ? Deferred.succeed(open, undefined) : Deferred.await(open));
}

/** Let running fibers reach their next gate. */
export async function until(predicate) {
  for (let turn = 0; turn < 2_000 && !predicate(); turn++) await new Promise(resolve => setImmediate(resolve));
}

export const isRefusedReserve = event => event.op === 'replied' && event.result === 'conflict' &&
  event.mutationId.startsWith('reserve-');
export const isReserve = event => event.op === 'commit' && event.mutationId.startsWith('reserve-');
export const isMark = event => event.op === 'commit' && /^(completed|not-dispatched)-/u.test(event.mutationId);
export const isPublish = event => event.op === 'commit' && event.mutationId.startsWith('publish-');

export function hostedProject() {
  const records = new Map();
  const receipts = new Map();
  const commits = [];
  let revision = 0;
  let foreign = 0;
  let intercept = () => undefined;
  // A test can hold an operation or act just before it. Each operation is also a point
  // where another fiber can run, as it is against the real store.
  const pause = event => Effect.suspend(() => intercept(event) ?? Effect.void).pipe(
    Effect.tap(() => Effect.yieldNow));

  function apply(owner, { mutationId, expectedRevision, changes }) {
    const receiptKey = JSON.stringify([owner, mutationId]);
    const hash = JSON.stringify(changes);
    const receipt = receipts.get(receiptKey);
    if (receipt) return receipt.hash === hash ? { revision: receipt.revision, replayed: true } : 'replay-conflict';
    if (expectedRevision !== revision) return 'conflict';
    for (const change of changes) {
      assert.equal(change.type, 'put');
      records.set(change.key, structuredClone(change.value));
    }
    revision++;
    receipts.set(receiptKey, { hash, revision });
    return { revision, replayed: false };
  }
  function record(source, input, outcome) {
    commits.push({ ...source, mutationId: input.mutationId, expectedRevision: input.expectedRevision,
      result: typeof outcome === 'string' ? outcome : outcome.replayed ? 'replayed' : 'committed' });
    return outcome;
  }

  function thread(threadId, hooks = {}) {
    const scope = { environmentId: 'env', projectId: 'project', threadId };
    const run = {
      id: 'run-' + threadId, threadId, ordinal: 1, providerInstanceId: 'fixture', modelSelection,
      providerThreadId: 'provider-' + threadId, userMessageId: threadId + '-user', rootNodeId: 'root', activeAttemptId: null,
      status: 'completed', requestedAt: startedAt, startedAt, completedAt, checkpointId: null, contextHandoffId: null,
    };
    const messages = [
      { id: threadId + '-answer', role: 'assistant', createdBy: 'agent', creationSource: 'provider', text: 'Use a persistent store.' },
      { id: threadId + '-user', role: 'user', createdBy: 'user', creationSource: 'web', text: 'What was the decision?' },
    ].map(message => ({
      ...message, threadId, runId: run.id, nodeId: 'root', attachments: [], streaming: false,
      createdAt: startedAt, updatedAt: completedAt,
    }));
    const items = messages.map(({ id, role, text, createdBy, creationSource }, index) => ({
      id: id + '-item', threadId, runId: run.id, nodeId: 'root', providerThreadId: run.providerThreadId,
      providerTurnId: null, nativeItemRef: null, parentItemId: null, ordinal: 20 - index * 10, status: 'completed', title: null,
      startedAt, completedAt, updatedAt: completedAt, messageId: id, text,
      ...(role === 'user'
        ? { type: 'user_message', createdBy, creationSource, attachments: [], inputIntent: 'turn_start' }
        : { type: 'assistant_message', streaming: false, phase: 'final_answer' }),
    }));
    const payload = {
      phase: hostedSummaryFinalization.phase, status: 'completed', runId: run.id, completedAt,
      checkpointId: null, resultText: 'Do not use finalization text', resultTruncated: false,
    };
    const active = new Set();
    let state = domain.initialState;
    let domainRevision = 0;
    let evidenceRevision = 'snapshot-' + threadId;
    let archived = false;
    let calls = 0;
    let capabilityChecks = 0;
    const snapshot = () => ({
      pluginId, domainId: hostedSummaryDomain.localId, scope, stateVersion: hostedSummaryDomain.stateVersion,
      revision: domainRevision, state, relations: [],
    });
    const evidence = {
      readWorkspace: Effect.yieldNow.pipe(Effect.andThen(Effect.sync(() => ({
        scope, projectTitle: 'Project', threadTitle: threadId, revision: evidenceRevision, watermark: 1,
        workspaceRoot: '/fixture', cwd: '/fixture', worktreePath: null, branch: null,
        projectDeleted: false, threadDeleted: false, projectArchived: false, threadArchived: archived,
      })))),
      query: query => Effect.yieldNow.pipe(Effect.andThen(Effect.suspend(() => {
        if (query.revision !== evidenceRevision) return Effect.fail(new FeatureEvidenceError({ reason: 'stale' }));
        assert.equal(query.runId, run.id);
        return Effect.succeed({
          revision: evidenceRevision, watermark: 1, completeness: 'complete', nextCursor: null,
          items: (query.kind === 'message' ? messages : items).map(row => ({
            id: row.id, runId: row.runId, characters: [...JSON.stringify(row)].length,
            ...(query.kind === 'message' && { message: {
              threadId: row.threadId, createdAt: row.createdAt, role: row.role,
              createdBy: row.createdBy, creationSource: row.creationSource,
            } }),
          })),
        });
      }))),
      readRecord: ({ kind, id, offset, limit, revision: requested }) => Effect.yieldNow.pipe(Effect.andThen(Effect.suspend(() => {
        if (requested !== evidenceRevision) return Effect.fail(new FeatureEvidenceError({ reason: 'stale' }));
        const row = (kind === 'message' ? messages : kind === 'turn-item' ? items : [run]).find(row => row.id === id);
        if (!row) return Effect.fail(new FeatureEvidenceError({ reason: 'not-found' }));
        const points = [...JSON.stringify(row)];
        const end = Math.min(points.length, offset + limit);
        const nextOffset = end < points.length ? end : null;
        return Effect.succeed({
          revision: requested, encoding: 'orchestration-v2-json', json: points.slice(offset, end).join(''),
          characters: points.length, nextOffset, completeness: nextOffset === null ? 'complete' : 'more',
        });
      }))),
    };
    const generator = {
      capabilities: selection => Effect.suspend(() => {
        assert.deepEqual(selection, modelSelection);
        return (hooks.capabilities ?? (() => Effect.succeed(available)))(++capabilityChecks);
      }),
      generate: request => Effect.suspend(() => {
        calls++;
        const sources = JSON.parse(request.prompt.slice(request.prompt.indexOf('[')));
        const output = { statements: [{ text: 'Summary of ' + threadId, sourceKeys: [sources[0].key] }] };
        return hooks.generate ? hooks.generate(output) : Effect.succeed(output);
      }),
    };
    const storage = {
      read: (collectionId, key) => pause({ op: 'read', thread: threadId, key }).pipe(Effect.andThen(Effect.sync(() => {
        assert.equal(collectionId, hostedSummaryCollection.localId);
        const value = records.get(key);
        return { revision, record: value === undefined ? null : { key, schemaVersion: hostedSummaryCollection.schemaVersion, value: structuredClone(value) } };
      }))),
      list: (collectionId, { prefix = '' }) => pause({ op: 'list', thread: threadId }).pipe(Effect.andThen(Effect.sync(() => {
        assert.equal(collectionId, hostedSummaryCollection.localId);
        return {
          revision, complete: true,
          records: [...records].filter(([key]) => key.startsWith(prefix))
            .map(([key, value]) => ({ key, schemaVersion: hostedSummaryCollection.schemaVersion, value: structuredClone(value) })),
        };
      }))),
    };
    const provide = effect => effect.pipe(
      Effect.provideService(FeatureEvidence, evidence),
      Effect.provideService(FeatureProjectStorage, storage),
    );
    const configure = enabled => {
      const input = enabled ? { enabled, modelSelection } : { enabled };
      const plan = Result.getOrThrow(command.decide({ command: input, snapshot: snapshot(), logicalTime: enabledAt, allocatedIds: [] }));
      state = decodePlan(plan).state;
      domainRevision++;
      // The command's work.cancel intent ends every claim that started under the old state.
      for (const claim of active) claim.current = false;
    };
    // Resolves to 'settled', to 'fenced' when the thread moved on, or to the storage reason
    // that refused the publish write. A failure of the task itself stays an Effect failure.
    const execute = (taskId = 'task-' + threadId) => Effect.suspend(() => {
      const original = snapshot();
      const originalEvidence = evidenceRevision;
      const source = { thread: threadId, taskId };
      const owner = [threadId, taskId];
      const live = { current: true };
      active.add(live);
      const claim = { taskId, attempt: 1, commandId: taskId, workerId: 'worker', pluginId,
        domainId: hostedSummaryDomain.localId, generation: 'activation', scope };
      const commit = (_collectionId, input) => pause({ op: 'commit', ...source, ...input }).pipe(
        Effect.flatMap(directive => Effect.suspend(() => {
          // T3 refuses a claim that was cancelled before it compares revisions.
          const outcome = record(source, input, live.current ? apply(owner, input) : 'stale');
          const reply = typeof outcome === 'string' ? Effect.fail(storageError(outcome)) :
            // The write landed and its reply was lost.
            directive?.loseReply ? Effect.fail(storageError('storage')) : Effect.succeed(outcome);
          return pause({ op: 'replied', ...source, mutationId: input.mutationId, result: commits.at(-1).result }).pipe(
            Effect.andThen(reply));
        })));
      return provide(task.run(payload)).pipe(
        Effect.provideService(FeatureTaskContext, { claim, snapshot: original, logicalTime: completedAt, allocatedIds: [] }),
        Effect.provideService(FeatureProjectStorageWriter, { commit }),
        Effect.provideService(FeatureGeneration, generator),
        Effect.flatMap(plan => pause({ op: 'settle', ...source }).pipe(Effect.andThen(Effect.sync(() => {
          const { projectWrites, state: next } = decodePlan(plan);
          if (!live.current || original.revision !== domainRevision || originalEvidence !== evidenceRevision) return 'fenced';
          for (const { collectionId: _collection, ...write } of projectWrites ?? []) {
            const outcome = record(source, write, apply(owner, write));
            if (typeof outcome === 'string') return outcome;
          }
          state = next;
          domainRevision++;
          return 'settled';
        })))),
        Effect.ensuring(Effect.sync(() => { active.delete(live); })),
      );
    });
    return {
      id: threadId, configure, execute,
      read: () => Effect.runPromise(provide(hostedSummaryReader.handle({})).pipe(
        Effect.provideService(FeatureInvocation, { scope, readDomainSnapshot: () => Effect.sync(snapshot) }),
      )).then(Schema.decodeUnknownSync(hostedSummaryReader.definition.output)),
      changeEvidence: () => { evidenceRevision += 'x'; },
      archive: () => { archived = true; },
      stored: () => [...records.values()].find(value => value.runId === run.id && value.scope?.threadId === threadId),
      requests: () => ({ calls, capabilityChecks }),
      failed: { ordinal: run.ordinal, runId: run.id, status: 'generation-failed' },
    };
  }

  return {
    thread,
    intercept: next => { intercept = next; },
    revision: () => revision,
    // A commit from another thread in the same project.
    foreignCommit: () => {
      const id = 'foreign-' + ++foreign;
      apply(['foreign', id], { mutationId: id, expectedRevision: revision,
        changes: [{ type: 'put', key: 'latest-attempt/' + id, value: { status: 'latest-attempt', runId: id, ordinal: 1 } }] });
    },
    commits: (match = () => true) => commits.filter(entry => match({ op: 'commit', ...entry })),
  };
}
