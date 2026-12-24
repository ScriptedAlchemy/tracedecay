import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ServerFeaturePlugin, WS_METHODS, WsRpcGroup } from '@t3tools/contracts';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Schema from 'effect/Schema';
import * as RpcTest from 'effect/rpc/RpcTest';
import {
  adoptionMaintenanceProtocol, createAdoptionMaintenance,
} from '../src/adoption/operator.ts';
import { maxAdoptionBytes } from '../src/adoption/limits.ts';
import { runAdoptionCommand } from '../src/adoption/operatorCommand.ts';
import { readAdoptionArtifact } from '../src/adoption/operatorInput.ts';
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

test('file intake reads one complete regular UTF-8 artifact up to the adoption byte limit', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'adoption-input-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'export.json');
  const json = JSON.stringify(fixture).padEnd(maxAdoptionBytes);
  await writeFile(file, json);
  const read = readAdoptionArtifact(file);
  assert.equal(read, json);
  assert.deepEqual(await Effect.runPromise(reviewAdoption(read)), await Effect.runPromise(reviewAdoption(JSON.stringify(fixture))));
  await appendFile(file, ' ');
  assert.throws(() => readAdoptionArtifact(file), /byte limit/);
  await writeFile(file, Buffer.from([0x7b, 0xff, 0x7d]));
  assert.throws(() => readAdoptionArtifact(file), TypeError);
  assert.throws(() => readAdoptionArtifact(dir), /regular file/);
});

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

test('maintenance status uses the admitted scope, run, command and generation', options, async t => {
  const db = await host(t);
  const operation = prepare(await approve());
  const { status, commandIdFor } = adoptionMaintenanceProtocol;
  const { pluginsInvoke, pluginsCommand, serverGetConfig } = WS_METHODS;
  const group = WsRpcGroup.omit(...[...WsRpcGroup.requests.keys()].filter(key => ![pluginsInvoke, pluginsCommand].includes(key)));
  const authorization = await import(process.env.T3_ROOT + '/apps/server/src/auth/RpcAuthorization.ts');
  const checkStatus = ({ runtime, principal, statusRead, drain, domain }) => Effect.gen(function* () {
    const { input } = statusRead;
    const catalog = Schema.decodeUnknownSync(ServerFeaturePlugin)(runtime.catalog[0]);
    assert.deepEqual(catalog.operations, [status]);
    const commandIds = [];
    const reads = [];
    const handlers = group.toLayer({
      [pluginsCommand]: request => domain.execute(request, principal).pipe(Effect.tap(receipt => Effect.sync(() => {
        commandIds.push(receipt.commandId);
        assert.equal(receipt.replayed, true);
      }))),
      [pluginsInvoke]: request => runtime.invoke(request, principal).pipe(Effect.tap(reply => Effect.gen(function* () {
        reads.push(reply.requestId);
        // Settle the actual queued command between the client's status reads.
        if (reads.length === 1) {
          assert.equal(reply.value, null);
          yield* drain;
        }
      }))),
    });
    const client = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, authorization.layer(principal.scopes))));
    const run = (release, extra = {}) => runAdoptionCommand({
      [serverGetConfig]: () => Effect.succeed({ featurePlugins: [release] }),
      [pluginsCommand]: client[pluginsCommand], [pluginsInvoke]: client[pluginsInvoke], ...extra,
    }, scope, operation.runId);

    for (const change of [{ available: false }, { releaseId: 'wrong' }, { operations: [] }, { domains: [] },
      { operations: [{ ...status, scope: 'project' }] },
      { domains: [{ ...catalog.domains[0], stateVersion: 2 }] }]) {
      const denied = yield* Effect.flip(run({ ...catalog, ...change }));
      assert.match(denied.message, /unavailable/);
    }
    assert.deepEqual(commandIds, []);
    const state = yield* run(catalog);
    assert.equal(reads.length, 2);
    assert.notEqual(reads[0], reads[1]);
    assert.deepEqual(commandIds, [input.commandId]);
    const previous = commandIdFor(operation.runId, randomUUID());
    for (const [patch, expected] of [
      [{ scope: sibling }, 'unavailable'], [{ scope: other }, 'unavailable'],
      [{ input: { ...input, runId: randomUUID() } }, 'unavailable'],
      [{ input: { ...input, commandId: previous } }, 'unavailable'],
      [{ generation: randomUUID() }, 'incompatible'],
      [{ scope: { ...target, type: 'project' } }, 'invalid-scope'],
    ]) {
      const error = yield* Effect.flip(client[pluginsInvoke]({ ...statusRead, ...patch }));
      assert.equal(error.code, expected);
    }
    assert.equal((yield* Effect.flip(runtime.invoke(statusRead, { ...principal, scopes: [] }))).code, 'forbidden');
    // The client must also reject a delayed reply on the correct RPC method.
    for (const patch of [{ runId: randomUUID() }, { commandId: previous }]) {
      const error = yield* Effect.flip(run(catalog, {
        [pluginsInvoke]: request => client[pluginsInvoke](request).pipe(
          Effect.map(reply => ({ ...reply, value: { ...reply.value, ...patch } }))),
      }));
      assert.match(error.message, /Stale maintenance result/);
    }
    const commandsBeforeFailure = commandIds.length;
    const interrupted = yield* Effect.flip(run(catalog, {
      [pluginsInvoke]: () => Effect.fail(new Error('Disconnected after admission.')),
    }));
    assert.match(interrupted.message, /Disconnected/);
    assert.equal(commandIds.length, commandsBeforeFailure + 1);
    return state;
  });
  assert.deepEqual(await db.invoke(operation, scope, { checkStatus }),
    { status: 'applied', collectionRevision: 1, replayed: false });
  assert.equal(db.commits(), 1);
});
