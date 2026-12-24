import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FeatureContextInvocation } from '@t3tools/plugin-api/feature-context';
import { FeatureDomainPlan, FeatureTaskContext } from '@t3tools/plugin-api/feature-domain';
import { FeatureEvidence, FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import { FeatureGeneration } from '@t3tools/plugin-api/feature-generation';
import { FeatureProjectStorage, FeatureProjectStorageError, FeatureProjectStorageWriter } from '@t3tools/plugin-api/feature-project-storage';
import { FeatureInvocation } from '@t3tools/plugin-api/feature-server';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { hostedSummary, hostedSummaryReader, hostedSummaryStorage } from '../src/lcm/hosted.ts';
import { hostedSummaryHistory } from '../src/lcm/history.ts';
import { hostedSummaryCollection, maxSummarySteps } from '../src/lcm/hostedDefinition.ts';
import { scopeKey } from '../src/lcm/hostedEvidence.ts';
import { summarySchemaBytes } from '../src/lcm/hostedWorkflow.ts';
import { summaryHandoff } from '../src/lcm/transition.ts';
import { refusal } from './generationFixture.mjs';

export const scope = { environmentId: 'env', projectId: 'project', threadId: 'thread' };
export const enabledAt = '2026-12-12T00:00:00.000Z';
const startedAt = '2026-12-12T00:01:00.000Z';
const completedAt = '2026-12-12T00:02:00.000Z';
export const modelSelection = { instanceId: 'fixture', model: 'simulated' };
export const task = hostedSummary.tasks[0];
const decodePlan = Schema.decodeUnknownSync(FeatureDomainPlan);
const decodePayload = Schema.decodeUnknownSync(task.payload);
const decodeStored = Schema.decodeUnknownSync(hostedSummaryStorage.schema);
export const first = { key: 'first-task', payload: {
  phase: 'terminal', status: 'completed', runId: 'run', checkpointId: null, completedAt,
  resultText: '', resultTruncated: false, resultOmitted: true,
} };

export const small = { tools: 0, repeats: 1 };
/** A thread whose user turned summaries on. */
export const enabledFixture = (t, options) => {
  const app = fixture(t, options);
  app.configure(true);
  return app;
};

export function fixture(t, { toolCount = 8, textRepeats = 500, texts, prepare, generate, onRead, onWrite, onStorageRead, implementation = hostedSummary, receipts } = {}) {
  // `receipts`: T3's FeatureProjectStorageStore keeps one receipt per (task, mutationId). A repeat with the
  // same changes is `replayed` without writing; different changes are a `replay-conflict`.
  const receiptLog = new Map();
  const [task] = implementation.tasks;
  const directory = mkdtempSync(join(tmpdir(), 'summary-workflow-'));
  const file = join(directory, 'project.sqlite');
  let db = new DatabaseSync(file);
  db.exec('CREATE TABLE records (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE metadata (revision INTEGER); INSERT INTO metadata VALUES (0)');
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  let state = implementation.initialState;
  let domainRevision = 0;
  let evidenceRevision = 'core-1';
  let revalidations = 0;
  let beforeSettlement = () => {};
  let acceptance = Effect.void;
  let generation = crypto.randomUUID();
  let readFailure;
  let capabilityFailure;
  let brokenRun;
  let readsFail = false;
  let readsHang = false;
  let working = [];
  // T3 refuses with `code` once `after` requests were sent, before the plugin's dispatch check.
  // `claimed` models the late switch-off that leaves T3's own ledger row for the task behind.
  const policy = { code: undefined, after: 0, claimed: false, retriesAfterRefusal: false, readsFailAfterRefusal: false };
  let refusedAttempt = false;
  const ledger = new Set();
  const attempts = [];
  // Tasks run just after their run completes. Reads and clicks happen later, at the real time.
  const now = Date.parse(completedAt) + 60_000;
  const requests = [];
  const writes = [];
  const snapshot = () => ({
    pluginId: 'tracedecay', domainId: 'summary', stateVersion: implementation.declaration.stateVersion,
    scope, revision: domainRevision, state, relations: [],
  });
  let checkout = {};
  const workspace = () => ({
    scope, revision: evidenceRevision, watermark: 1, workspaceRoot: '/fixture', cwd: '/fixture',
    worktreePath: null, branch: null, projectDeleted: false, projectArchived: false, threadDeleted: false, threadArchived: false, ...checkout,
  });
  const runs = [];
  const messages = [];
  const items = [];
  function addRun(ordinal = 1, { tools = toolCount, repeats = textRepeats, status = 'completed', texts, intent = 'turn_start' } = {}) {
    const suffix = ordinal === 1 ? '' : '-' + ordinal;
    const run = {
      id: 'run' + suffix, threadId: scope.threadId, ordinal, providerInstanceId: 'fixture', modelSelection,
      providerThreadId: 'provider', userMessageId: 'user' + suffix, rootNodeId: 'root', activeAttemptId: null,
      status, requestedAt: startedAt, startedAt, completedAt, checkpointId: null, contextHandoffId: null,
    };
    const own = [
      { id: 'user' + suffix, role: 'user', text: 'Please retain the evidence. '.repeat(repeats), createdBy: 'user', creationSource: 'web' },
      { id: 'answer' + suffix, role: 'assistant', text: 'The public tests passed. '.repeat(repeats), createdBy: 'agent', creationSource: 'provider' },
    ].map(message => ({ ...message, threadId: scope.threadId, runId: run.id, nodeId: 'root', attachments: [],
      streaming: false, createdAt: startedAt, updatedAt: completedAt }));
    const common = { threadId: scope.threadId, runId: run.id, nodeId: 'root', providerThreadId: 'provider', providerTurnId: null,
      nativeItemRef: null, parentItemId: null, status: 'completed', title: null, startedAt, completedAt, updatedAt: completedAt };
    if (texts) [own[0].text, own[1].text] = [texts.user, texts.answer];
    runs.push(run);
    messages.push(...own);
    items.push(
      { ...common, id: 'user-item' + suffix, messageId: own[0].id, ordinal: 0, type: 'user_message', text: own[0].text,
        createdBy: 'user', creationSource: 'web', attachments: [], inputIntent: intent },
      ...Array.from({ length: tools }, (_, index) => ({
        ...common, id: 'tool-' + index + suffix, ordinal: index + 1, type: 'command_execution', input: 'pnpm test',
        output: texts?.outputs[index] ?? `Public test ${index} passed. `.repeat(repeats), exitCode: 0,
      })),
      { ...common, id: 'answer-item' + suffix, messageId: own[1].id, ordinal: tools + 1, type: 'assistant_message',
        text: own[1].text, streaming: false, phase: 'final_answer' },
      { ...common, id: 'private-item' + suffix, ordinal: tools + 2, type: 'reasoning', text: 'PRIVATE_REASONS_NEVER_SENT', streaming: false },
    );
    return { key: 'finalize' + suffix, payload: { ...first.payload, runId: run.id, status } };
  }
  addRun(1, { texts });
  const revision = () => db.prepare('SELECT revision FROM metadata').get().revision;
  const storage = {
    list: (_collection, { prefix }) => Effect.sync(() => {
      onStorageRead?.('list', prefix);
      return { revision: revision(), complete: true, records: db.prepare('SELECT key, value FROM records WHERE key LIKE ?').all(prefix + '%')
        .map(({ key, value }) => ({ key, value: JSON.parse(value), schemaVersion: hostedSummaryCollection.schemaVersion })) };
    }),
    read: (_collection, key) => Effect.try({ catch: error => error, try: () => {
      onStorageRead?.('read', key);
      const row = db.prepare('SELECT value FROM records WHERE key = ?').get(key);
      if (row) {
        // T3 refuses a row that no longer decodes. It does not return its value.
        try { decodeStored(JSON.parse(row.value)); } catch { throw new FeatureProjectStorageError({ reason: 'invalid-record' }); }
      }
      return { revision: revision(), record: row ? { key, value: JSON.parse(row.value), schemaVersion: hostedSummaryCollection.schemaVersion } : null };
    } }),
  };
  const commit = (input, owner) => Effect.sync(() => {
    const receiptKey = receipts && owner !== undefined ? JSON.stringify([owner, input.mutationId]) : undefined;
    const receipt = receiptKey && receiptLog.get(receiptKey);
    if (receipt) {
      if (receipt.hash !== JSON.stringify(input.changes)) throw new FeatureProjectStorageError({ reason: 'replay-conflict' });
      return { revision: receipt.revision, replayed: true };
    }
    if (input.expectedRevision !== revision()) throw new FeatureProjectStorageError({ reason: 'conflict' });
    db.exec('BEGIN');
    try {
      for (const change of input.changes) {
        if (change.type === 'delete') {
          db.prepare('DELETE FROM records WHERE key = ?').run(change.key);
          continue;
        }
        assert.equal(change.type, 'put');
        decodeStored(change.value);
        const json = JSON.stringify(change.value);
        assert.ok(Buffer.byteLength(json) <= 65_536);
        db.prepare('INSERT OR REPLACE INTO records (key, value) VALUES (?, ?)').run(change.key, json);
      }
      db.exec('UPDATE metadata SET revision = revision + 1; COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    writes.push(input);
    if (receiptKey) receiptLog.set(receiptKey, { hash: JSON.stringify(input.changes), revision: revision() });
    onWrite?.(input);
    return { revision: revision(), replayed: false };
  });
  const evidence = {
    readWorkspace: Effect.suspend(() => readsHang ? Effect.never : readsFail || (refusedAttempt && policy.readsFailAfterRefusal)
      ? Effect.fail(new FeatureEvidenceError({ reason: 'unavailable' })) : Effect.sync(workspace)),
    query: ({ kind, runId, revision, activeOnly }) => activeOnly ? Effect.sync(() => ({
      revision, watermark: 1, nextCursor: null, completeness: 'complete',
      items: (kind === 'run' ? working : working.filter(run => run.asking)).map(({ id }) => ({ id, runId: id, characters: 2 })),
    })) : kind === 'run' ? Effect.succeed({ revision, watermark: 1, nextCursor: null, completeness: 'complete',
      items: runs.map(({ id }) => ({ id, runId: id, characters: 2 })) }) : readFailure ? Effect.suspend(() => {
      const error = readFailure;
      readFailure = undefined;
      return Effect.fail(error);
    }) : Effect.sync(() => ({
      revision, watermark: 1, nextCursor: null, completeness: 'complete',
      items: (kind === 'message' ? messages : items).filter(row => row.runId === runId).map(row => ({ id: row.id, runId,
        characters: [...JSON.stringify(row)].length,
        ...(kind === 'message' && { message: { threadId: row.threadId, createdAt: row.createdAt, role: row.role,
          createdBy: row.createdBy, creationSource: row.creationSource } }),
      })),
    })),
    readRecord: ({ kind, id, revision, offset, limit }) => Effect.try({ catch: error => error, try: () => {
      if (kind === 'run' && id === brokenRun) throw new FeatureEvidenceError({ reason: 'not-found' });
      onRead?.(kind);
      const row = (kind === 'run' ? [...runs, ...working.map(({ asking: _asking, ...run }) => ({ ...runs[0], ...run }))] : kind === 'message' ? messages : items).find(row => row.id === id);
      assert.ok(row);
      const chars = [...JSON.stringify(row)];
      const end = Math.min(chars.length, offset + limit);
      return { revision, encoding: 'orchestration-v2-json', characters: chars.length, json: chars.slice(offset, end).join(''),
        nextOffset: end === chars.length ? null : end, completeness: end === chars.length ? 'complete' : 'more' };
    } }),
  };
  const provide = effect => effect.pipe(
    Effect.provideService(FeatureEvidence, evidence), Effect.provideService(FeatureProjectStorage, storage),
  );
  function configure(enabled, multiStep = true, includeTools = true) {
    const plan = Result.getOrThrow(implementation.commands[0].decide({ snapshot: snapshot(), allocatedIds: [], logicalTime: enabledAt,
      command: enabled ? { enabled, modelSelection, ...(includeTools && { includeTools }), ...(multiStep && { multiStep }) } : { enabled },
    }));
    state = decodePlan(plan).state;
    domainRevision++;
  }
  function effect(job = first, attempt = 1) {
    const initial = snapshot();
    let pinned = evidenceRevision;
    let refreshed = false;
    const before = requests.length;
    refusedAttempt = false;
    attempts.push({ key: job.key, runId: job.payload.runId, step: job.payload.step ?? 0, attempt });
    const hostCheck = Effect.suspend(() => {
      const code = requests.length >= policy.after ? policy.code : undefined;
      if (code !== undefined) refusedAttempt = true;
      if (code !== undefined && !policy.claimed) return Effect.fail(refusal(code));
      if (ledger.has(job.key)) return Effect.fail(refusal('dispatch-already-claimed'));
      ledger.add(job.key);
      return code === undefined ? Effect.void : Effect.fail(refusal(code));
    });
    return provide(task.run(decodePayload(job.payload))).pipe(
      Effect.provideService(FeatureTaskContext, {
        claim: { taskId: job.key, commandId: job.key, attempt, workerId: 'worker', pluginId: 'tracedecay',
          domainId: 'summary', generation, scope }, snapshot: initial, logicalTime: new Date(now).toISOString(), allocatedIds: [],
        beginThreadRevalidation: Effect.sync(() => { revalidations++; refreshed = true; pinned = evidenceRevision; return true; }),
      }),
      Effect.provideService(FeatureProjectStorageWriter, { commit: (_collection, input) => commit(input, job.key) }),
      Effect.provideService(FeatureGeneration, {
        withDispatchAdmission: (check, work) => Effect.sync(() => prepare?.()).pipe(Effect.andThen(hostCheck), Effect.andThen(check), Effect.andThen(work)),
        capabilities: () => capabilityFailure ? Effect.fail(refusal(capabilityFailure)) : Effect.succeed({ tools: ['none'], history: ['isolated'], workspace: ['none'], userInstructions: ['none'],
          maxPromptBytes: 65_536, maxOutputTokens: 4096, maxTimeoutMs: 30_000 }),
        generate: request => Effect.suspend(() => {
          assert.ok(Buffer.byteLength(request.prompt) + summarySchemaBytes <= 24_000);
          assert.ok(request.timeoutMs <= 18_000 && request.timeoutMs < task.timeoutMs);
          assert.ok(!request.prompt.includes('PRIVATE_REASONS_NEVER_SENT'));
          assert.deepEqual(request.policy, { tools: 'none', history: 'isolated', workspace: 'none', userInstructions: 'none' });
          const rows = JSON.parse(request.prompt.slice(request.prompt.indexOf('[')));
          requests.push({ request, rows });
          const sourceKeys = [...new Set(rows.flatMap(row => row.key ?? row.statements.flatMap(statement => statement.sourceKeys)))];
          const output = { statements: [{ text: 'The public evidence supports the recorded decision.', sourceKeys }] };
          return generate ? generate(output, { rows, index: requests.length - 1 }) : Effect.succeed(output);
        }),
      }),
      Effect.flatMap(value => Effect.gen(function* () {
        yield* acceptance;
        const plan = decodePlan(value);
        assert.ok(plan.jobs.length <= 1);
        if (refreshed) assert.equal(plan.jobs.length, 0, 'late revalidation cannot enqueue work');
        if (initial.revision !== domainRevision || pinned !== evidenceRevision) throw new FeatureEvidenceError({ reason: 'stale' });
        beforeSettlement(plan);
        for (const write of plan.projectWrites ?? []) yield* commit(write, job.key);
        for (const job of plan.jobs) {
          assert.equal(job.localId, task.localId);
          assert.equal(job.version, task.version);
          decodePayload(job.payload);
          assert.equal(job.payload.resultText, '');
          assert.ok(!JSON.stringify(job.payload).includes('PRIVATE_REASONS_NEVER_SENT'));
        }
        state = plan.state;
        domainRevision++;
        assert.ok(requests.length - before <= 1, 'each T3 task sends at most one request');
        return plan;
      })),
    );
  }
  const execute = (job, attempt) => Effect.runPromise(effect(job, attempt));
  /** T3's queue: jobs in order, each task retried after a failure up to its declared maximum. */
  async function work(...jobs) {
    const queue = [...jobs];
    for (let count = 0; queue.length > 0; count++) {
      assert.ok(count < 64, 'the queue must drain');
      const job = queue.shift();
      for (let attempt = 1; attempt <= task.maxAttempts; attempt++) {
        try {
          queue.push(...(await execute(job, attempt)).jobs);
          break;
        } catch (error) {
          if (!(error instanceof FeatureEvidenceError || error instanceof FeatureProjectStorageError)) throw error;
          // T3 ends a task that fails after a refused request, whatever its error.
          if (refusedAttempt && !policy.retriesAfterRefusal) break;
        }
      }
    }
  }
  const readEffect = () => provide(hostedSummaryReader.handle({})).pipe(
    Effect.provideService(FeatureInvocation, { scope, readDomainSnapshot: () => Effect.sync(snapshot) }));
  function resume(at = Date.now(), input = {}) {
    const report = input.target && input.continuation ? {} : Effect.runSync(readEffect());
    const action = input.action ?? (input.restart ? 'restart' : input.resend ? 'resend' : 'continue');
    const target = input.target ?? (action === 'continue' ? report.next : action === 'stop' ? report.current
      : report.choices?.find(run => run.runId === (input.restart ?? input.resend)));
    const continuation = input.continuation ?? report.continuation;
    if (!target || !continuation) return report.paused?.resuming ? 'already-resuming' : 'nothing-paused';
    const handler = hostedSummary.commands.find(({ localId }) => localId === 'resume');
    const command = { continuation, target, action, ...(action === 'dismiss' && { confirmed: !!input.confirmed }) };
    const valid = Effect.runSync(Effect.result(handler.validate({ command, readProjectRecord: storage.read })));
    if (Result.isFailure(valid)) return valid.failure === 'conflict' ? 'stale-view' : valid.failure;
    const plan = handler.decideValidated({ snapshot: snapshot(), allocatedIds: [], logicalTime: new Date(at).toISOString(), command });
    assert.ok(plan, 'the domain has a resume command');
    if (Result.isFailure(plan)) return plan.failure;
    for (const write of plan.success.projectWrites ?? []) Effect.runSync(commit(write));
    state = decodePlan(plan.success).state;
    domainRevision++;
    return plan.success.jobs;
  }
  async function drain(job = first) {
    let count = 0;
    while (job) {
      assert.ok(++count <= maxSummarySteps);
      const plan = await execute(job);
      job = plan.jobs[0];
    }
    return count;
  }
  return {
    configure, effect, execute, drain, requests, writes, addRun, work, resume, policy, attempts,
    recorded: () => ledger.size,
    state: () => state,
    checkout: value => { checkout = value; evidenceRevision += 'x'; },
    setRunStatus: (id, status) => { runs.find(run => run.id === id).status = status; evidenceRevision += 'x'; },
    // Other runs of the thread, each with a status. `asking` waits for the user's approval. Every change moves the thread.
    occupy: (...others) => {
      working = others.filter(Boolean).map((run, index) => ({ id: 'other-' + index, status: 'running', ...(run === true ? {} : run) }));
      evidenceRevision += 'x';
    },
    breakRun: id => { brokenRun = id; },
    holdReads: value => { readsHang = value; },
    failReads: value => { readsFail = value; },
    failNextRead: error => { readFailure = error; },
    failCapabilities: code => { capabilityFailure = code; },
    history: input => Effect.runPromise(provide(hostedSummaryHistory.handle(input)).pipe(
      Effect.provideService(FeatureInvocation, { scope, readDomainSnapshot: () => Effect.sync(snapshot) }),
    )),
    read: () => Effect.runPromise(provide(hostedSummaryReader.handle({})).pipe(
      Effect.provideService(FeatureInvocation, { scope, readDomainSnapshot: () => Effect.sync(snapshot) }),
    )),
    handoff: () => Effect.runPromise(provide(summaryHandoff({
      coverage: { revision: evidenceRevision, fromRunOrdinal: 1, throughRunOrdinal: 1 }, maxSummaryBytes: 65_536,
    }, evidenceRevision)).pipe(Effect.provideService(FeatureContextInvocation, { scope, readDomainSnapshot: () => Effect.sync(snapshot) }))),
    // Keep the same workspace token to require an actual reread of later leaves.
    rewriteLastAnswer: (text = 'changed') => { messages[1].text = items.find(row => row.id === 'answer-item').text = text; },
    rewriteTexts: ({ user, answer }) => {
      messages[0].text = items.find(row => row.id === 'user-item').text = user;
      messages[1].text = items.find(row => row.id === 'answer-item').text = answer;
    },
    advanceCore: () => { evidenceRevision += 'x'; },
    redact: () => { items.find(row => row.type === 'command_execution').output = '[redacted]'; evidenceRevision += 'x'; },
    beforeAccept: effect => { acceptance = effect; },
    beforeSettlement: callback => { beforeSettlement = callback; },
    otherWrite: () => db.exec('UPDATE metadata SET revision = revision + 1'),
    restart: () => { generation = crypto.randomUUID(); db.close(); db = new DatabaseSync(file); },
    revalidations: () => revalidations,
    remove: key => {
      db.prepare('DELETE FROM records WHERE key = ?').run(key);
      db.exec('UPDATE metadata SET revision = revision + 1');
    },
    put: (key, value) => {
      db.prepare('INSERT OR REPLACE INTO records (key, value) VALUES (?, ?)').run(key, JSON.stringify(value));
      db.exec('UPDATE metadata SET revision = revision + 1');
    },
    rows: () => db.prepare('SELECT key, value FROM records ORDER BY key').all().map(row => [row.key, JSON.parse(row.value)]),
    setState: next => { state = next; domainRevision++; },
    records: () => db.prepare('SELECT value FROM records').all().map(row => JSON.parse(row.value)),
  };
}
