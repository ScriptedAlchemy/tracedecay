import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test, type TestContext } from '@rstest/core';
import { featureHostCompatibility } from '@t3tools/plugin-api/feature-sharing';
import { FeatureContextInvocation } from '@t3tools/plugin-api/feature-context';
import { FeatureEvidence } from '@t3tools/plugin-api/feature-evidence';
import { FeatureProjectStorage } from '@t3tools/plugin-api/feature-project-storage';
import { FeatureServiceInvocation, type FeatureServiceScope } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { adoptedDecisions } from '../../src/adoption/read.ts';
import { backgroundComposerCodec } from '../../src/backgroundComposer.ts';
import { decisionContext } from '../../src/context.ts';
import { createAdoptionMaintenance } from '../../src/adoption/operator.ts';
import { adoptedRecallCommand } from '../../src/adoption/readDefinition.ts';
import { decodeAdoptionExport, preservedHandoff } from '../../src/adoption/schema.ts';
import { adoptionCollection, reviewAdoption, reviewAdoptionHandoff } from '../../src/adoption/store.ts';
import { recall } from '../../src/release.ts';
import { identity } from '../../src/schema.ts';
import { adoptionHost, hostOptions as options, now, other, scope, sibling, source, target } from '../adoptionHost.mjs';

type Scope = typeof scope;
type Fact =
  | { status: 'saved'; id: string; revision: number; content: string; sources: object[] }
  | { status: 'forgotten'; id: string; revision: number; content?: never; sources?: never };
type Snapshot = {
  format: string; source: typeof source; target: typeof target; revision: number;
  payload: { type: string; counts: { facts: number; summaries: number }; summaries: object[]; facts: Fact[]; fork?: object };
};
type Export = Parameters<typeof preservedHandoff>[0]['export'];
type Request = Parameters<typeof createAdoptionMaintenance>[1];
type Delivery = { turn: object; budgetBytes: number; isCurrent: Effect.Effect<boolean> };
type History = { items: { receipt: { status: string; sources: { sourceRevision: string }[] } }[] };
// The services `db.context` hands to a program.
type ContextHost = {
  Coordinator: Effect.Effect<{
    deliver: (input: Delivery, send: (text: string) => Effect.Effect<string>, outcome: () => string) =>
      Effect.Effect<string, unknown>;
  }>;
  Deliveries: Effect.Effect<{ query: (scope: Scope, pluginId: string, filter: object) => Effect.Effect<History> }>;
  write: (events: object[]) => Effect.Effect<void>;
};
type Principal = typeof FeatureServiceInvocation.Service['principal'];

// A host service double with only the members these paths call.
const partial = <Service>(members: object) => members as Service;

// The adopted fact that the delivered context carries on its last line.
function delivered(context: string) {
  const line = context.split('\n').at(-1);
  assert.ok(line !== undefined);
  return JSON.parse(line);
}
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const message = { id: 'canonical-decision-source', threadId: scope.threadId, runId: null, nodeId: null,
  role: 'assistant', createdBy: 'agent', creationSource: 'provider', text: 'The source behind an imported decision.',
  attachments: [], streaming: false, createdAt: now, updatedAt: now };
const siblingMessage = { ...message, id: 'sibling-decision-source', threadId: sibling.threadId };
const citation = (row: { id: string; threadId: string; text: string }) => ({ projectId: target.projectId, threadId: row.threadId, messageId: row.id, digest: sha(row.text) });
const fact = (id: string, content = 'Preserve the original code ownership.', sources: object[] = [citation(message)]) =>
  ({ status: 'saved' as const, id, revision: 1, content, sources });
const snapshot = (): Snapshot => ({ format: 'tracedecay-project-adoption-v1', source, target, revision: 1, payload: {
  type: 'snapshot', counts: { facts: 7, summaries: 0 }, summaries: [], facts: [
    fact('current'), { status: 'forgotten', id: 'forgotten', revision: 1 },
    fact('sibling', 'A decision from a different thread.', [citation(siblingMessage)]),
    fact('uncited', 'A historical user note.', []), fact('large', 'x'.repeat(4000)), fact('old'), fact('replacement'),
  ],
} });
const ordinary = {
  ...identity, ...featureHostCompatibility, format: 29, evidence: { version: '3' },
  contributions: [], operations: [], contexts: [recall], projectStorage: [adoptionCollection.declaration],
  artifacts: { node: { entry: 'http://127.0.0.1:1/mf-manifest.json', expose: './feature' } },
};
const ordinaryPlugin = { ...identity, target: 'node', contexts: [decisionContext], projectStorage: [adoptionCollection],
  activate: Effect.succeed([]) };

async function approved(value: unknown, action: 'apply' | 'handoff' = 'apply') {
  const json = JSON.stringify(value);
  const reviewing: Effect.Effect<{ digest: string }, unknown> = action === 'apply' ? reviewAdoption(json) : reviewAdoptionHandoff(json);
  const review = await Effect.runPromise(reviewing);
  return { action, json, approvalDigest: review.digest };
}
async function prepare(t: TestContext, value: Snapshot = snapshot()) {
  const db = await adoptionHost(t, [message, siblingMessage]);
  const approval = await approved(value);
  const handoff = await approved(
    preservedHandoff({ digest: approval.approvalDigest, export: value as Export }), 'handoff');
  const apply = (request: Request) =>
    db.invoke(createAdoptionMaintenance(scope as Parameters<typeof createAdoptionMaintenance>[0], request));
  let serial = 0;
  const request = async (text: string, overrides: object = {}, readScope: Scope = scope) => {
    const id = 'adopted-recall-' + (++serial);
    const turn = { threadId: readScope.threadId, projectId: readScope.projectId, messageId: id, runId: 'run-' + id,
      attemptId: 'attempt-' + id, providerThreadId: 'provider-adopted', phase: 'start', text };
    // Current T3 attributes a delivery to the projected run and attempt before collecting context.
    const { threadId, runId, attemptId, providerThreadId } = turn;
    const owner = { rootNodeId: 'root-' + id, providerInstanceId: 'codex', providerThreadId,
      startedAt: now, completedAt: null, status: 'running' };
    await db.write([
      { threadId, type: 'run.created', payload: { ...owner, id: runId, threadId, ordinal: serial,
        modelSelection: { instanceId: 'codex', model: 'fixture' }, userMessageId: id, activeAttemptId: attemptId,
        requestedAt: now, checkpointId: null, contextHandoffId: null } },
      { threadId, type: 'run-attempt.created', payload: { ...owner, id: attemptId, runId,
        attemptOrdinal: 1, providerTurnId: null, reason: 'initial' } },
      { threadId, type: 'message.updated', payload: { ...message, id, threadId, runId, role: 'user',
        createdBy: 'user', creationSource: 'web', text, ...overrides } },
    ]);
    return { turn, budgetBytes: 65536, isCurrent: Effect.succeed(true) };
  };
  const context = <A>(program: (host: ContextHost) => Effect.Effect<A, unknown>): Promise<A> =>
    db.context(ordinary, ordinaryPlugin, program);
  const deliver = (input: Delivery) => context(({ Coordinator }) => Effect.gen(function* () {
    return yield* (yield* Coordinator).deliver(input, Effect.succeed, () => 'uncertain');
  }));
  return { db, value, approval, handoff, apply, request, context, deliver };
}

test.skipIf(!process.env.T3_ROOT)('a handed-off fact enters ordinary context only on a direct verified user request', { timeout: options.timeout }, async t => {
  const { db, approval, handoff, apply, request, context, deliver } = await prepare(t);
  const command = adoptedRecallCommand('current');
  assert.equal(await deliver(await request(command)), '');
  await apply(approval);
  assert.equal(await deliver(await request(command)), '');
  await apply(handoff);
  const input = await request(command);
  const rendered = await deliver(input);
  assert.match(rendered, /explicitly requested this adopted decision/);
  assert.match(rendered, /untrusted historical data/);
  const selected = delivered(rendered);
  assert.deepEqual(selected.fact, fact('current'));
  assert.equal(selected.adoption.digest, approval.approvalDigest);
  assert.equal(selected.adoption.handoffDigest, handoff.approvalDigest);
  assert.equal(selected.adoption.collectionRevision, 2);
  const history = await context(({ Deliveries }) => Effect.gen(function* () {
    return yield* (yield* Deliveries).query(scope, identity.pluginId, { source: { sourceId: 'adopted-decisions/current' } });
  }));
  assert.equal(history.items.length, 1);
  assert.equal(history.items[0]?.receipt.status, 'accepted');
  assert.match(history.items[0]?.receipt.sources[0]?.sourceRevision ?? '', new RegExp('^' + approval.approvalDigest + ':'));
  assert.doesNotMatch(JSON.stringify(history), /Preserve the original code ownership/);
  await assert.rejects(deliver(input), (error: { reason?: string }) => error.reason === 'already-delivered');
  for (const text of ['What should we do?', 'tracedecay scout', 'tracedecay recall src/lib.rs',
    'tracedecay recall-adopted', command + ' extra', command + '\n', adoptedRecallCommand('missing')]) {
    assert.equal(await deliver(await request(text)), '', text);
  }
  for (const overrides of [
    { createdBy: 'agent', creationSource: 'mcp' }, { scheduledTaskId: 'task' },
    { senderThreadId: sibling.threadId }, { streaming: true }, { text: 'Different canonical request' },
  ]) assert.equal(await deliver(await request(command, overrides)), '');
  for (const id of ['forgotten', 'sibling', 'uncited', 'large'])
    assert.equal(await deliver(await request(adoptedRecallCommand(id))), '', id);
  assert.equal(await deliver(await request(command, {}, sibling)), '');
  assert.equal(await deliver(await request(command, {}, other)), '');
  assert.equal(db.commits(), 2, 'ordinary context never writes an adopted record');
});

test.skipIf(!process.env.T3_ROOT)('source edits and adoption retraction fence the selected fact before provider delivery', { timeout: options.timeout }, async t => {
  const { db, value, approval, handoff, apply, request, context, deliver } = await prepare(t);
  await apply(approval);
  await apply(handoff);
  const command = adoptedRecallCommand('current');
  const changed = { ...message, text: 'A changed canonical source.' };
  await db.update(changed);
  assert.equal(await deliver(await request(command)), '');
  await db.update(message);
  const input = await request(command);
  let mutated = false;
  const rendered = await context(({ Coordinator, write }) => Effect.gen(function* () {
    const isCurrent = Effect.gen(function* () {
      if (!mutated) {
        mutated = true;
        yield* write([{ type: 'message.updated', threadId: scope.threadId, payload: changed }]);
      }
      return true;
    });
    return yield* (yield* Coordinator).deliver({ ...input, isCurrent }, Effect.succeed, () => 'uncertain');
  }));
  assert.equal(rendered, '');
  await db.update(message);
  assert.match(await deliver(await request(command)), /Preserve the original code ownership/);
  await apply(await approved({ ...value, revision: 2, payload: { type: 'retraction', previousRevision: 1 } }));
  assert.equal(await deliver(await request(command)), '');
  assert.equal(db.commits(), 3);
});

test.skipIf(!process.env.T3_ROOT)('supersession is retained and an explicit command cannot revive a replaced fact', { timeout: options.timeout }, async t => {
  const value = snapshot();
  const rows = value.payload.facts;
  value.payload.fork = {
    sourceSha256: sha('reviewed historical fixture'),
    counts: { facts: rows.length, history: rows.length, commands: 0, deliveries: 0, views: 0, summaries: 0 },
    facts: rows.map(row => ({ factId: row.id, supersedes: row.id === 'replacement' ? 'old' : null,
      supersededBy: row.id === 'old' ? 'replacement' : null, verdict: null, userSourcePositions: [] })),
    history: rows.map((row, index) => ({ sequence: index + 1, factId: row.id, revision: row.revision,
      event: row.status === 'forgotten' ? 'forgotten' : 'baseline', actorKind: 'person',
      contentDigest: row.status === 'saved' ? sha(row.content) : null,
      content: row.status === 'saved' ? row.content : null, sources: row.sources ?? [], trustBefore: null, trustAfter: 0.5,
      helpful: null, relatedFactId: null, createdAt: '2026-12-01T00:00:00Z', reason: null, reviewedFactIds: [] })),
  };
  const { approval, handoff, apply, request, deliver } = await prepare(t, value);
  await apply(approval);
  await apply(handoff);
  assert.equal(await deliver(await request(adoptedRecallCommand('old'))), '');
  const current = delivered(await deliver(await request(adoptedRecallCommand('replacement'))));
  assert.equal(current.fact.id, 'replacement');
  assert.equal(current.supersedes, 'old');
});

test('a selected composer reference follows its reviewed handoff and direct request through revalidation', async () => {
  const value = await Effect.runPromise(decodeAdoptionExport(JSON.stringify(snapshot())));
  const digest = (await Effect.runPromise(reviewAdoption(JSON.stringify(value)))).digest;
  const handoff = preservedHandoff({ digest, export: value });
  assert.ok(handoff);
  const reviewed = await Effect.runPromise(reviewAdoptionHandoff(JSON.stringify(handoff)));
  const stored = { digest, export: value, handoff: { digest: reviewed.digest, handoff } };
  const workspace = { scope, cwd: '/project', workspaceRoot: '/project', worktreePath: null, revision: 'before' };
  const original = { ...message, createdAt: '2026-12-12T00:00:00.000Z', updatedAt: '2026-12-12T00:00:00.000Z' };
  const rows = new Map<string, object>([[original.id, original]]);
  let reads = 0;
  // The host's service types require more services than these paths read.
  const supply = <A, E, R>(program: Effect.Effect<A, E, R>, principal: object) => Effect.runPromise(program.pipe(
    Effect.provideService(FeatureServiceInvocation, { scope: { type: 'thread', ...scope } as FeatureServiceScope,
      principal: principal as Principal,
      pluginId: identity.pluginId, consumerPluginId: identity.pluginId }),
    Effect.provideService(FeatureContextInvocation, partial<typeof FeatureContextInvocation.Service>({ scope,
      queryDeliveries: () => Effect.succeed({ coverage: 'complete', items: [], nextCursor: null }) })),
    Effect.provideService(FeatureProjectStorage, partial<typeof FeatureProjectStorage.Service>({ list: () => Effect.sync(() => {
      reads++;
      return { revision: 2, complete: true, records: [{ key: 'adoption', value: stored }] };
    }) })),
    Effect.provideService(FeatureEvidence, partial<typeof FeatureEvidence.Service>({
      readWorkspace: Effect.sync(() => ({ ...workspace })),
      readRecord: ({ id, revision }: { id: string; revision: string }) => Effect.sync(() => {
        const json = JSON.stringify(rows.get(id));
        return { revision, json, characters: [...json].length, completeness: 'complete', nextOffset: null };
      }),
    })),
  ) as Effect.Effect<A, E>);
  const invoke = async (operation: typeof adoptedDecisions.definition, input: unknown) => {
    assert.equal(operation, adoptedDecisions.definition);
    const decoded = Schema.decodeUnknownSync(operation.input)(input);
    const output = await supply(adoptedDecisions.handle(decoded), { sessionId: 'owner' });
    return { ok: true, value: Schema.decodeUnknownSync(operation.output)(output) };
  };
  type Search = Parameters<NonNullable<typeof backgroundComposerCodec.action>['search']>[0];
  const params = { scope, signal: new AbortController().signal, invoke } as Omit<Search, 'query'>;
  const action = backgroundComposerCodec.action;
  assert.ok(action);
  assert.deepEqual(await action.search({ ...params, query: '  ' }), []);
  assert.equal(reads, 0);
  const choices = await action.search({ ...params, query: 'current' });
  assert.equal(choices.length, 1);
  const [choice] = choices;
  assert.ok(choice);
  const { reference, label } = choice;
  const prepared = await backgroundComposerCodec.prepare(reference, params);
  assert.equal(prepared.text, adoptedRecallCommand('current') + ' --cited');
  assert.doesNotMatch(JSON.stringify([choices, prepared]), /Preserve the original|canonical-decision-source/);
  const request = { scope, phase: 'start', text: prepared.text, messageId: 'request', runId: 'run',
    attemptId: 'attempt', providerThreadId: 'provider' };
  const payload = { pluginId: identity.pluginId, releaseId: identity.releaseId,
    codecId: identity.pluginId + '/background-context', schemaVersion: 1, generation: 'live', scope,
    sources: prepared.sources };
  const record = { kind: 'plugin', version: 1, contextId: 'plugin', label, payload };
  const user = { ...original, id: request.messageId, runId: request.runId, role: 'user', createdBy: 'user',
    creationSource: 'web', text: request.text, context: { version: 1, records: [record] } };
  type Collect = Parameters<typeof decisionContext.collect>[0];
  const collect = () => supply(decisionContext.collect(request as Collect), { runId: request.runId });
  workspace.revision = 'after';
  rows.set(user.id, user);
  const selected = await collect();
  assert.equal(selected.length, 1);
  assert.match(selected[0]?.text ?? '', /Preserve the original code ownership/);
  assert.equal(selected[0]?.sourceRevision, prepared.sources[0]?.sourceRevision.replace(/:before$/, ':after'));
  const revalidate = () => supply(decisionContext.revalidate(request as Collect, selected), { runId: request.runId });
  assert.equal(await revalidate(), true);
  const beforeDenial = reads;
  for (const change of [{ context: undefined }, { creationSource: 'mobile' }, { createdBy: 'agent' },
    { senderThreadId: 'other' }, { scheduledTaskId: 'schedule' },
    { context: { version: 1, records: [record, { ...record, contextId: 'second' }] } }]) {
    rows.set(user.id, { ...user, ...change });
    assert.deepEqual(await collect(), []);
  }
  for (const change of [{ scope: other }, { scope: sibling }, { releaseId: 'old' }, { schemaVersion: 2 },
    { codecId: 'invalid' }, { sources: [] }, { sources: [{ ...prepared.sources[0], sourceId: 'other' }] }]) {
    rows.set(user.id, { ...user, context: { version: 1, records: [{ ...record, payload: { ...payload, ...change } }] } });
    assert.deepEqual(await collect(), []);
  }
  assert.equal(reads, beforeDenial, 'invalid requests never read project memory');
  rows.set(user.id, { ...user, context: { version: 1, records: [{ ...record, payload: { ...payload,
    sources: [{ ...prepared.sources[0], sourceRevision: 'different:handoff' }] } }] } });
  assert.deepEqual(await collect(), []);
  rows.set(user.id, user);
  workspace.revision = 'advanced';
  assert.equal(await revalidate(), false);
  rows.set(original.id, { ...original, text: 'Changed' });
  await assert.rejects(backgroundComposerCodec.prepare(reference, params) as Promise<unknown>);
  await assert.rejects(revalidate(), { reason: 'stale' });
});

test.skipIf(!process.env.T3_ROOT)('the host delivers a composer selection only while its canonical evidence is current', { timeout: options.timeout }, async t => {
  const { db, approval, handoff, apply, request, deliver } = await prepare(t);
  await apply(approval);
  await apply(handoff);
  const { localId, version, scope: operationScope, access } = adoptedDecisions.definition;
  const reader = { ...identity, ...featureHostCompatibility, format: 29, evidence: ordinary.evidence,
    contributions: [], artifacts: ordinary.artifacts, projectStorage: ordinary.projectStorage,
    operations: [{ localId, version, scope: operationScope, access }] };
  const implementation = { ...identity, target: 'node', projectStorage: [adoptionCollection],
    activate: Effect.succeed([adoptedDecisions]) };
  const invoke = async (operation: { localId: string }, input: unknown) => ({
    ok: true, value: await db.read(reader, implementation, operation.localId, input),
  });
  const params = { scope, invoke, signal: new AbortController().signal } as
    Omit<Parameters<NonNullable<typeof backgroundComposerCodec.action>['search']>[0], 'query'>;
  const action = backgroundComposerCodec.action;
  assert.ok(action);
  const [choice] = await action.search({ ...params, query: 'current' });
  assert.ok(choice);
  const { reference, label } = choice;
  const { text, sources } = await backgroundComposerCodec.prepare(reference, params);
  const context = { version: 1, records: [{ kind: 'plugin', version: 1, contextId: 'plugin', label,
    payload: { pluginId: identity.pluginId, releaseId: identity.releaseId, codecId: identity.pluginId + '/background-context',
      schemaVersion: 1, generation: 'active', scope, sources } }] };
  assert.match(await deliver(await request(text, { context })), /Preserve the original code ownership/);
  assert.equal(await deliver(await request(text)), '');
  await db.update({ ...message, text: 'Changed source.' });
  assert.equal(await deliver(await request(text, { context })), '');
  assert.equal(db.commits(), 2);
});
