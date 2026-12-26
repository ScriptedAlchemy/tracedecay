import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import { ServerFeaturePlugin, WS_METHODS, WsRpcGroup, type ServerConfig } from '@t3tools/contracts';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Schema from 'effect/Schema';
import type * as Rpc from 'effect/rpc/Rpc';
import type { RpcClientError } from 'effect/rpc/RpcClientError';
import type * as RpcGroup from 'effect/rpc/RpcGroup';
import * as RpcTest from 'effect/rpc/RpcTest';
import {
  adoptionMaintenanceProtocol, createAdoptionMaintenance,
} from '../../src/adoption/operator.ts';
import { maxAdoptionBytes } from '../../src/adoption/limits.ts';
import { runAdoptionCommand } from '../../src/adoption/operatorCommand.ts';
import { readAdoptionArtifact } from '../../src/adoption/operatorInput.ts';
import { reviewAdoption } from '../../src/adoption/store.ts';
import { adoptionHost, hostOptions as options, now, other, scope, sibling, source, target } from '../adoptionHost.mjs';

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
const approve = async (value: object = fixture) => {
  const json = JSON.stringify(value);
  return { action: 'apply' as const, json, approvalDigest: (await Effect.runPromise(reviewAdoption(json))).digest };
};

test('file intake reads one complete regular UTF-8 artifact up to the adoption byte limit', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'adoption-input-'));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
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

type Request = Parameters<typeof createAdoptionMaintenance>[1];
type Scope = Parameters<typeof createAdoptionMaintenance>[0];

type Client = Parameters<typeof runAdoptionCommand>[0];
type Command = Client[typeof WS_METHODS.pluginsCommand];
type Invoke = Client[typeof WS_METHODS.pluginsInvoke];
type Principal = { sessionId: string; scopes: string[] };
// A server handler cannot raise the transport error that only the client sees.
type Served<Call extends Command | Invoke> = Effect.Effect<Effect.Success<ReturnType<Call>>,
  Exclude<Effect.Error<ReturnType<Call>>, RpcClientError>>;
// What the host fixture hands to `checkStatus`.
type StatusCheck = {
  runtime: { catalog: unknown[]; invoke: (request: Parameters<Invoke>[0], principal: Principal) => Served<Invoke> };
  principal: Principal;
  statusRead: Parameters<Invoke>[0] & { input: { runId: string; commandId: string } };
  drain: Effect.Effect<unknown>;
  domain: { execute: (request: Parameters<Command>[0], principal: Principal) => Served<Command> };
};

const host = (t: TestContext) => adoptionHost(t, [message]);
const prepare = (request: Request, targetThread: typeof scope = scope) =>
  createAdoptionMaintenance(targetThread as Scope, request);
const refused = (reason: string) => ({ status: 'refused', reason });

test.skipIf(!process.env.T3_ROOT)('authorized maintenance tasks apply, replay, inspect, verify lineage, and retract through a reopened T3 store', { timeout: options.timeout }, async t => {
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

test.skipIf(!process.env.T3_ROOT)('foreign scope, missing permission, changed bytes and wrong activation cannot import', { timeout: options.timeout }, async t => {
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

test.skipIf(!process.env.T3_ROOT)('maintenance status uses the admitted scope, run, command and generation', { timeout: options.timeout }, async t => {
  const db = await host(t);
  const operation = prepare(await approve());
  const { status, commandIdFor } = adoptionMaintenanceProtocol;
  const { pluginsInvoke, pluginsCommand, serverGetConfig } = WS_METHODS;
  type Unused = Exclude<Rpc.Tag<RpcGroup.Rpcs<typeof WsRpcGroup>>, typeof pluginsInvoke | typeof pluginsCommand>;
  const group = WsRpcGroup.omit(...[...WsRpcGroup.requests.keys()].filter(
    (key): key is Unused => key !== pluginsInvoke && key !== pluginsCommand));
  const authorization = await import(process.env.T3_ROOT + '/apps/server/src/auth/RpcAuthorization.ts');
  const checkStatus = ({ runtime, principal, statusRead, drain, domain }: StatusCheck) => Effect.gen(function* () {
    const { input } = statusRead;
    const catalog = Schema.decodeUnknownSync(ServerFeaturePlugin)(runtime.catalog[0]);
    assert.deepEqual(catalog.operations, [status]);
    const commandIds: string[] = [];
    const reads: string[] = [];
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
    const run = (release: typeof catalog, extra: object = {}) => runAdoptionCommand(({
      [serverGetConfig]: () => Effect.succeed({ featurePlugins: [release] } as Pick<ServerConfig, 'featurePlugins'> as ServerConfig),
      [pluginsCommand]: client[pluginsCommand], [pluginsInvoke]: client[pluginsInvoke], ...extra,
    } as Pick<Client, typeof serverGetConfig | typeof pluginsCommand | typeof pluginsInvoke>) as Client,
    scope as Scope, operation.runId);

    const [domainState] = catalog.domains ?? [];
    assert.ok(domainState);
    const changes: object[] = [{ available: false }, { releaseId: 'wrong' }, { operations: [] }, { domains: [] },
      { operations: [{ ...status, scope: 'project' }] },
      { domains: [{ ...domainState, stateVersion: 2 }] }];
    for (const change of changes) {
      const denied = yield* Effect.flip(run({ ...catalog, ...change }));
      assert.match(denied.message, /unavailable/);
    }
    assert.deepEqual(commandIds, []);
    const state = yield* run(catalog);
    assert.equal(reads.length, 2);
    assert.notEqual(reads[0], reads[1]);
    assert.deepEqual(commandIds, [input.commandId]);
    const previous = commandIdFor(operation.runId, randomUUID());
    const refusals: [patch: object, expected: string][] = [
      [{ scope: sibling }, 'unavailable'], [{ scope: other }, 'unavailable'],
      [{ input: { ...input, runId: randomUUID() } }, 'unavailable'],
      [{ input: { ...input, commandId: previous } }, 'unavailable'],
      [{ generation: randomUUID() }, 'incompatible'],
      [{ scope: { ...target, type: 'project' } }, 'invalid-scope'],
    ];
    for (const [patch, expected] of refusals) {
      const error = yield* Effect.flip(client[pluginsInvoke]({ ...statusRead, ...patch }));
      assert.ok('code' in error);
      assert.equal(error.code, expected);
    }
    const forbidden = yield* Effect.flip(runtime.invoke(statusRead, { ...principal, scopes: [] }));
    assert.ok('code' in forbidden);
    assert.equal(forbidden.code, 'forbidden');
    // The client must also reject a delayed reply on the correct RPC method.
    for (const patch of [{ runId: randomUUID() }, { commandId: previous }]) {
      const error = yield* Effect.flip(run(catalog, {
        [pluginsInvoke]: (request: Parameters<Invoke>[0]) => client[pluginsInvoke](request).pipe(
          Effect.map(reply => ({ ...reply, value: { ...(reply.value as object), ...patch } }))),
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
