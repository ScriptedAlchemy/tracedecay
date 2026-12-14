import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { featureHostCompatibility } from '@t3tools/plugin-api/feature-sharing';
import * as Effect from 'effect/Effect';
import { decisionContext } from '../src/context.ts';
import { createAdoptionMaintenance } from '../src/adoption/operator.ts';
import { adoptedRecallCommand } from '../src/adoption/readDefinition.ts';
import { preservedHandoff } from '../src/adoption/schema.ts';
import { adoptionCollection, reviewAdoption, reviewAdoptionHandoff } from '../src/adoption/store.ts';
import { recall } from '../src/release.ts';
import { identity } from '../src/schema.ts';
import { adoptionHost, hostOptions as options, now, other, scope, sibling, source, target } from './adoptionHost.mjs';

const sha = text => createHash('sha256').update(text).digest('hex');
const message = { id: 'canonical-decision-source', threadId: scope.threadId, runId: null, nodeId: null,
  role: 'assistant', createdBy: 'agent', creationSource: 'provider', text: 'The source behind an imported decision.',
  attachments: [], streaming: false, createdAt: now, updatedAt: now };
const siblingMessage = { ...message, id: 'sibling-decision-source', threadId: sibling.threadId };
const citation = row => ({ projectId: target.projectId, threadId: row.threadId, messageId: row.id, digest: sha(row.text) });
const fact = (id, content = 'Preserve the original code ownership.', sources = [citation(message)]) =>
  ({ status: 'saved', id, revision: 1, content, sources });
const snapshot = () => ({ format: 'tracedecay-project-adoption-v1', source, target, revision: 1, payload: {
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

async function approved(value, action = 'apply') {
  const json = JSON.stringify(value);
  const review = await Effect.runPromise(action === 'apply' ? reviewAdoption(json) : reviewAdoptionHandoff(json));
  return { action, json, approvalDigest: review.digest };
}
async function prepare(t, value = snapshot()) {
  const db = await adoptionHost(t, [message, siblingMessage]);
  const approval = await approved(value);
  const handoff = await approved(preservedHandoff({ digest: approval.approvalDigest, export: value }), 'handoff');
  const apply = request => db.invoke(createAdoptionMaintenance(scope, request));
  let serial = 0;
  const request = async (text, overrides = {}, readScope = scope) => {
    const id = 'adopted-recall-' + (++serial);
    const turn = { threadId: readScope.threadId, projectId: readScope.projectId, messageId: id, runId: 'run-' + id,
      attemptId: 'attempt-' + id, providerThreadId: 'provider-adopted', phase: 'start', text };
    await db.update({ ...message, id, threadId: turn.threadId, runId: turn.runId, role: 'user', createdBy: 'user',
      creationSource: 'web', text, ...overrides });
    return { turn, budgetBytes: 65536, isCurrent: Effect.succeed(true) };
  };
  const context = program => db.context(ordinary, ordinaryPlugin, program);
  const deliver = input => context(({ Coordinator }) => Effect.gen(function* () {
    return yield* (yield* Coordinator).deliver(input, Effect.succeed, () => 'uncertain');
  }));
  return { db, value, approval, handoff, apply, request, context, deliver };
}

test('a handed-off fact enters ordinary context only on a direct verified user request', options, async t => {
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
  const selected = JSON.parse(rendered.split('\n').at(-1));
  assert.deepEqual(selected.fact, fact('current'));
  assert.equal(selected.adoption.digest, approval.approvalDigest);
  assert.equal(selected.adoption.handoffDigest, handoff.approvalDigest);
  assert.equal(selected.adoption.collectionRevision, 2);
  const history = await context(({ Deliveries }) => Effect.gen(function* () {
    return yield* (yield* Deliveries).query(scope, identity.pluginId, { source: { sourceId: 'adopted-decisions/current' } });
  }));
  assert.equal(history.items.length, 1);
  assert.equal(history.items[0].receipt.status, 'accepted');
  assert.match(history.items[0].receipt.sources[0].sourceRevision, new RegExp('^' + approval.approvalDigest + ':'));
  assert.doesNotMatch(JSON.stringify(history), /Preserve the original code ownership/);
  await assert.rejects(deliver(input), error => error.reason === 'already-delivered');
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

test('source edits and adoption retraction fence the selected fact before provider delivery', options, async t => {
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

test('supersession is retained and an explicit command cannot revive a replaced fact', options, async t => {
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
  const current = JSON.parse((await deliver(await request(adoptedRecallCommand('replacement')))).split('\n').at(-1));
  assert.equal(current.fact.id, 'replacement');
  assert.equal(current.supersedes, 'old');
});
