import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import * as Effect from 'effect/Effect';
import { createAdoptionMaintenance } from '../src/adoption/operator.ts';
import { reviewAdoption } from '../src/adoption/store.ts';
import { adoptionHost, hostOptions as options, now, other, scope, sibling, source, target } from './adoptionHost.mjs';

const text = 'Canonical source text only.';
const content = 'Imported private decision only.';
const message = { id: 'canonical-message', threadId: scope.threadId, runId: null, nodeId: null,
  role: 'assistant', createdBy: 'agent', creationSource: 'provider', text, attachments: [], streaming: false,
  createdAt: now, updatedAt: now };
const fixture = { format: 'tracedecay-project-adoption-v1', source, target, revision: 10, payload: {
  type: 'snapshot', counts: { facts: 1, summaries: 1 },
  facts: [{ status: 'saved', id: 'decision', revision: 2, content, sources: [] }],
  summaries: [{ id: 'summary', threadId: scope.threadId, position: '1', scrubbed: false, sources: [{
    kind: 'message', projectId: target.projectId, threadId: scope.threadId, messageId: message.id,
    digest: createHash('sha256').update(text).digest('hex'),
  }] }],
} };
const approve = async (value = fixture) => {
  const json = JSON.stringify(value);
  return { action: 'apply', json, approvalDigest: (await Effect.runPromise(reviewAdoption(json))).digest };
};

const host = t => adoptionHost(t, [message]);
const prepare = (request, targetThread = scope) => createAdoptionMaintenance(targetThread, request);
const refused = reason => ({ status: 'refused', reason });

test('authorized maintenance tasks apply, replay, inspect, verify lineage, and retract through a reopened T3 store', options, async t => {
  const db = await host(t);
  const input = await approve();
  const operation = prepare(input);
  assert.deepEqual(await db.invoke(operation), { status: 'applied', collectionRevision: 1, replayed: false });
  assert.deepEqual(await db.invoke(operation), { status: 'applied', collectionRevision: 1, replayed: true });
  assert.deepEqual(await db.invoke(prepare(input)), { status: 'applied', collectionRevision: 1, replayed: true });
  assert.deepEqual(await db.invoke(prepare({ action: 'inspect' })), { status: 'inspected', stored: {
    type: 'snapshot', digest: input.approvalDigest, revision: 10, collectionRevision: 1,
  } });
  assert.deepEqual(await db.invoke(prepare({ action: 'verify-lineage', summaryId: 'summary' })), {
    status: 'verified', digest: input.approvalDigest, revision: 10, sources: 1,
  });
  await db.update({ ...message, text: 'Edited canonical source.' });
  assert.deepEqual(await db.invoke(prepare({ action: 'verify-lineage', summaryId: 'summary' })), refused('evidence-unavailable'));
  const wrongRevision = await approve({ ...fixture, revision: 11, payload: { type: 'retraction', previousRevision: 9 } });
  assert.deepEqual(await db.invoke(prepare(wrongRevision)), refused('stale-retraction'));
  const retraction = await approve({ ...fixture, revision: 11, payload: { type: 'retraction', previousRevision: 10 } });
  assert.deepEqual(await db.invoke(prepare(retraction)), { status: 'applied', collectionRevision: 2, replayed: false });
  assert.deepEqual(await db.invoke(prepare(retraction)), { status: 'applied', collectionRevision: 2, replayed: true });
  assert.deepEqual(await db.invoke(prepare({ action: 'inspect' })), { status: 'inspected', stored: {
    type: 'retraction', digest: retraction.approvalDigest, revision: 11, collectionRevision: 2,
  } });
  assert.deepEqual(await db.invoke(prepare(input)), refused('retracted'));
  assert.deepEqual(await db.invoke(prepare({ action: 'verify-lineage', summaryId: 'summary' })), refused('retracted'));
});

test('foreign scope, missing permission, changed bytes and wrong activation cannot import', options, async t => {
  const db = await host(t);
  const input = await approve();
  const operation = prepare(input);
  for (const scope of [sibling, other]) {
    await assert.rejects(db.invoke(operation, scope), { code: 'refused', pluginError: { reason: 'scope-mismatch' } });
  }
  await assert.rejects(db.invoke(operation, { ...scope, environmentId: 'foreign-host' }), { code: 'invalid-scope' });
  await assert.rejects(db.invoke(operation, scope, { readOnly: true }), { code: 'forbidden' });
  await assert.rejects(db.invoke(operation, scope, { input: { runId: randomUUID() } }), { code: 'invalid-input' });
  await assert.rejects(db.invoke(operation, scope, { input: { json: input.json } }), { code: 'invalid-input' });
  assert.deepEqual(await db.invoke(prepare(input, other), other), refused('scope-mismatch'));
  assert.deepEqual(await db.invoke(prepare({ ...input, json: input.json.replace(content, 'Different bytes') })), refused('review-changed'));
  const retraction = await approve({ ...fixture, revision: 11, payload: { type: 'retraction', previousRevision: 10 } });
  assert.deepEqual(await db.invoke(prepare(retraction)), refused('stale-retraction'));
  await db.invoke(operation, scope, { interrupt: true });
  assert.deepEqual(await db.invoke(prepare({ action: 'inspect' })), { status: 'inspected', stored: null });
  assert.deepEqual(await db.invoke(prepare({ action: 'inspect' }, other), other), { status: 'inspected', stored: null });
  assert.deepEqual(await db.invoke(prepare(input)), { status: 'applied', collectionRevision: 1, replayed: false });
});
