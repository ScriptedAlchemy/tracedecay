import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { FeatureInvocation, implementFeatureOperation } from '@t3tools/plugin-api/feature-server';
import { featureHostCompatibility } from '@t3tools/plugin-api/feature-sharing';
import * as Context from 'effect/Context';
import * as DateTime from 'effect/DateTime';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import * as Ref from 'effect/Ref';
import * as Scope from 'effect/Scope';
import { HttpBody, HttpClient, HttpRouter } from 'effect/http';
import { identity } from '../src/schema.ts';
import { comparePeerActivity, comparePeerActivityTool, peerActivity, readActivity, threadActivity,
  threadActivityTool } from '../src/peerActivity.ts';
import { serverImports } from './fixtureHost.mjs';

// The two halves of a paired read, linked by T3's real pairing. Each half has
// its own database, event log and environment identity. The destination serves
// MCP on a real socket behind T3's client authenticator. The origin reaches it
// through T3's forwarding and peer client. peerActivityPaired.test.ts runs both
// in one process. twoMachines/ runs each on its own machine.
const projectId = 'project:paired-activity';
const originThreadId = 'thread:origin';
const runId = 'run:live';
const privateText = 'synthetic private text that stays on its own environment';
const now = DateTime.makeUnsafe('2026-12-01T00:00:00Z');
const at = DateTime.formatIso(now);

const here = 'environment:here';
const target = { environmentId: 'environment:there', threadId: 'thread:destination' };

const fixture = async () => {
  const { load, testkit, require } = serverImports();
  const NodeHttpServer = await import(pathToFileURL(require.resolve('@effect/platform-node/NodeHttpServer')).href);
  const [Environment, Projection, Sink, Threads, Evidence, Events, Runtime, State, Previews, Commits, Mcp, Registry,
    Forwarding, Links, CheckoutIdentity, Repositories, NativeInput] = await Promise.all([
    'environment/ServerEnvironment', 'orchestration-v2/ProjectionStore', 'orchestration-v2/EventSink',
    'orchestration-v2/ThreadManagementService', 'plugins/FeatureEvidenceHost', 'persistence/OrchestrationEventStore',
    'plugins/FeatureRuntime', 'plugins/FeatureStateStore', 'plugins/FeaturePreviews', 'plugins/DomainCommit',
    'mcp/McpHttpServer', 'mcp/McpSessionRegistry', 'peer/PeerForwarding', 'peer/PeerLinks',
    'plugins/FeatureCheckoutIdentity', 'plugins/FeatureProjectRepositories', 'plugins/NativeInputAccess',
  ].map(load));
  const server = join(process.env.T3_ROOT, 'apps/server/src');
  const { descriptorOf, layerLinkingEnvironment, servePeer } = await import(
    pathToFileURL(join(server, 'peer/PeerLinks.testkit.ts')).href);
  const { layerCommits } = await import(pathToFileURL(join(server, 'mcp/toolkits/features/host.testkit.ts')).href);
  const { makeThread, makeRun, makeMessage, threadCreatedEvent, runEvent, messageUpdatedEvent } =
    await testkit('PersistenceFixtures');
  const { makeMcpTestBaseLayer } = await testkit('McpToolkitSupport');

  const release = {
    format: 29, ...identity, ...featureHostCompatibility, evidence: { version: '3' },
    operations: [readActivity, comparePeerActivity].map(({ localId, version, scope, access }) =>
      ({ localId, version, scope, access })),
    tools: [threadActivityTool, comparePeerActivityTool], contributions: [],
    artifacts: { node: { entry: 'https://example.invalid/mf-manifest.json', expose: './feature' } },
  };

  // One environment with its own stores and event log. Its rows go through
  // T3's event sink, so each revision comes from that environment's own log.
  const environment = Effect.fn('test.pairedEnvironment')(function* (descriptor, threadId, messages, read = threadActivity) {
    const stores = yield* Layer.build(layerCommits(descriptor).pipe(
      Layer.provideMerge(makeMcpTestBaseLayer({ name: 'paired-' + descriptor.label, environmentDescriptor: descriptor })),
      Layer.fresh,
    ));
    const sink = Context.get(stores, Sink.EventSinkV2);
    yield* sink.commitProjectCommand({
      commandId: 'create:project', projectId, commandType: 'project.create', acceptedAt: now,
      event: {
        eventId: 'created:project', aggregateKind: 'project', aggregateId: projectId, commandId: 'create:project',
        causationEventId: null, correlationId: null, metadata: {}, occurredAt: at, type: 'project.created',
        payload: { projectId, title: descriptor.label, workspaceRoot: '/paired', defaultModelSelection: null,
          scripts: [], createdAt: at, updatedAt: at },
      },
    });
    // The calling thread owns a running run, which admits its outgoing linked reads.
    yield* sink.write({ events: [
      threadCreatedEvent('created:thread', makeThread(threadId, now, { projectId })),
      runEvent('created:run', 'run.created', makeRun(threadId, runId, now, { status: 'running' })),
      ...Array.from({ length: messages }, (_, index) => messageUpdatedEvent('message:' + index,
        makeMessage(threadId, 'message:' + index, now, { role: 'user', text: privateText }))),
    ] });
    const evidence = Evidence.layer.pipe(Layer.provideMerge(Layer.mergeAll(
      Events.layer,
      Layer.succeed(CheckoutIdentity.FeatureCheckoutIdentity, {
        capture: path => Effect.succeed({ path, root: path, key: path }),
        verify: () => Effect.void,
      }),
      Layer.succeed(Repositories.FeatureProjectRepositories, {
        projectInventory: () => Effect.succeed({ repositories: [], checkouts: () => Effect.succeed(new Map()) }),
        projectRepositories: () => Effect.succeed([]),
        threadRepositories: () => Effect.succeed([]),
      }),
    )));
    const activation = yield* Layer.build(Runtime.layerFromSelection(
      { format: 1, plugins: [{ enabled: true, release }] },
      () => Promise.resolve({ featurePlugin: { ...release, target: 'node', activate: Effect.succeed([read, peerActivity]) } }),
    ).pipe(
      Layer.provide(State.layer),
      Layer.provideMerge(Previews.layer),
      Layer.provide(NativeInput.layerTest(undefined)),
      Layer.provideMerge(evidence),
      Layer.provide(Layer.succeed(Environment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(descriptor.environmentId),
      })),
      Layer.provide(Layer.succeedContext(stores)),
    ));
    const runtime = Context.get(activation, Runtime.FeatureRuntime);
    assert.equal(runtime.catalog[0]?.available, true, 'TraceDecay did not activate on ' + descriptor.label);
    const source = Context.get(activation, Evidence.FeatureEvidenceHost).bind({
      scope: { environmentId: descriptor.environmentId, projectId, threadId },
      version: release.evidence.version, isCurrent: Effect.succeed(true),
    });
    const { revision } = yield* source.readWorkspace;
    return {
      runtime, revision,
      previews: Context.get(activation, Previews.FeaturePreviews),
      commits: Context.get(stores, Commits.DomainCommit),
      threads: Context.get(stores, Threads.ThreadManagementService),
    };
  });
  const registrations = activated => Mcp.layerInstalledFeatures.pipe(
    Layer.provide(Layer.succeed(Previews.FeaturePreviews, activated.previews)),
    Layer.provide(Layer.succeed(Commits.DomainCommit, activated.commits)),
    Layer.provide(Layer.succeed(Runtime.FeatureRuntime, activated.runtime)),
    Layer.provide(Layer.succeed(Threads.ThreadManagementService, activated.threads)),
  );
  return { NodeHttpServer, Forwarding, Links, Mcp, Registry, Threads, descriptorOf, environment, layerLinkingEnvironment,
    registrations, servePeer };
};

/**
 * Serves the destination and returns the controls the origin needs. Every
 * control takes and returns JSON, so it can also travel between two machines.
 * `listen` binds a fixed port instead of a free one.
 */
export const pairedDestination = Effect.fn('test.pairedDestination')(function* (listen) {
  const { NodeHttpServer, descriptorOf, environment, registrations, servePeer } = yield* Effect.promise(fixture);
  const there = descriptorOf(target.environmentId, 'There');
  const admitted = [];
  let gate;
  // TraceDecay's own activity read runs behind a gate, so the origin can
  // revoke or cancel a read that is in flight.
  const gated = implementFeatureOperation(readActivity, input => Effect.gen(function* () {
    const invocation = yield* FeatureInvocation;
    admitted.push({
      scope: { ...invocation.scope }, sessionId: invocation.principal.sessionId,
      onward: ['listPeers', 'readPeer', 'queryProjectWorker', 'readDescendantTool'].filter(name => invocation[name] !== undefined),
    });
    if (gate) {
      const { started, resume, interrupted } = gate;
      yield* Deferred.succeed(started, undefined);
      yield* Deferred.await(resume).pipe(Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)));
    }
    return yield* threadActivity.handle(input);
  }));
  // It holds one more message than a page admits, so its count is a lower bound.
  const destination = yield* environment(there, target.threadId, 101, gated);
  const scope = yield* Scope.fork(yield* Effect.scope);
  const http = listen ? NodeHttpServer.layer(createServer, listen) : NodeHttpServer.layerTest;
  const peer = yield* Layer.build(Layer.fresh(http)).pipe(
    Effect.flatMap(built => servePeer(there, registrations(destination)).pipe(Effect.provideContext(built))),
    Scope.provide(scope),
  );
  const sessions = peer.linkedSessions.pipe(Effect.map(rows => rows.map(row => row.sessionId)));
  return {
    revision: Effect.succeed(destination.revision),
    pair: peer.auth.issuePairingCredential().pipe(
      Effect.map(({ credential }) => ({ url: peer.url, pairingCode: credential }))),
    sessions,
    revoke: sessionId => peer.auth.revokeSession(sessionId),
    bearers: Ref.get(peer.bearers).pipe(Effect.map(seen => seen.length)),
    admitted: Effect.sync(() => admitted),
    hold: Effect.gen(function* () {
      gate = { started: yield* Deferred.make(), resume: yield* Deferred.make(), interrupted: yield* Deferred.make() };
    }),
    held: Effect.suspend(() => Deferred.await(gate.started)),
    interrupted: Effect.suspend(() => Deferred.await(gate.interrupted)).pipe(
      Effect.tap(() => Effect.sync(() => { gate = undefined; }))),
    release: Effect.suspend(() => Deferred.succeed(gate.resume, undefined)).pipe(
      Effect.tap(() => Effect.sync(() => { gate = undefined; }))),
    close: Scope.close(scope, Exit.void),
  };
});

/**
 * Runs every case from the origin. `ask(name, argument)` runs one destination
 * control. `done(name)` hears each case that passed.
 */
export const pairedOrigin = Effect.fn('test.pairedOrigin')(function* (ask, done = () => {}) {
  const { NodeHttpServer, Forwarding, Links, Mcp, Registry, Threads, descriptorOf, environment, layerLinkingEnvironment,
    registrations } = yield* Effect.promise(fixture);
  yield* Effect.gen(function* () {
    const revision = yield* ask('revision');
    const origin = yield* environment(descriptorOf(here, 'Here'), originThreadId, 3);
    const services = yield* Layer.build(
      Layer.merge(Forwarding.layer, Layer.effect(Registry.McpSessionRegistry, Registry.__testing.make())).pipe(
        Layer.provide(Layer.succeed(Threads.ThreadManagementService, origin.threads)),
        Layer.provideMerge(layerLinkingEnvironment(descriptorOf(here, 'Here'))),
      ),
    );
    const links = Context.get(services, Links.PeerLinks);
    const registry = Context.get(services, Registry.McpSessionRegistry);
    const link = Effect.gen(function* () {
      const { url, pairingCode } = yield* ask('pair');
      yield* links.link({ url, pairingCode, access: 'read-only' });
      const [session] = yield* ask('sessions');
      return session;
    });
    const session = yield* link;
    assert.ok(session, 'pairing created no session on the destination');
    yield* HttpRouter.serve(Mcp.layerMcpTransport(registrations(origin)), { disableListenLog: true, disableLogger: true })
      .pipe(Layer.provide(Layer.succeedContext(services)), Layer.build);

    const http = yield* HttpClient.HttpClient;
    const { config } = yield* registry.issue({ threadId: originThreadId, providerInstanceId: 'codex' });
    const toolName = localId => origin.runtime.tools.find(binding => binding.declaration.localId === localId).name;
    const compareTool = toolName(comparePeerActivityTool.localId);
    const activityTool = toolName(threadActivityTool.localId);
    let id = 0;
    const call = (name, args) => http.post('/mcp', {
      headers: {
        authorization: config.authorizationHeader,
        accept: 'application/json, text/event-stream',
        'mcp-method': 'tools/call', 'mcp-name': name, 'mcp-protocol-version': '2026-07-28',
      },
      body: HttpBody.text(JSON.stringify({
        jsonrpc: '2.0', id: ++id, method: 'tools/call',
        params: { name, arguments: args, _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': { name: 'paired-activity', version: '1' },
        } },
      }), 'application/json'),
    }).pipe(Effect.flatMap(response => response.json));
    const compare = (input = target) => call(compareTool, { input });
    const readThere = () => call(activityTool, { ...target, projectId, input: {} });
    const valueOf = response => {
      assert.notEqual(response.result?.isError, true, JSON.stringify(response));
      return response.result.structuredContent.value;
    };
    // A refusal carries no counts, so the origin did not answer with its own activity.
    const refused = response => {
      assert.equal(response.result?.isError, true, JSON.stringify(response));
      assert.doesNotMatch(JSON.stringify(response), /"counts"|"coverage"/);
    };
    const bearers = ask('bearers');
    const admitted = ask('admitted');
    const count = admitted.pipe(Effect.map(rows => rows.length));
    const passed = name => Effect.sync(() => done(name));

    // Each side reports its own revision and coverage. The destination's 101
    // messages stop at 100 and are marked as a lower bound.
    const local = valueOf(yield* call(activityTool, { input: {} }));
    assert.equal(local.revision, origin.revision);
    assert.deepEqual(local.counts, { messages: 3, runs: 1 });
    assert.equal(local.coverage, 'complete');
    const compared = yield* compare();
    assert.doesNotMatch(JSON.stringify(compared), /synthetic private text/);
    const value = valueOf(compared);
    assert.deepEqual(value.local, local);
    assert.equal(value.peer.revision, revision);
    assert.deepEqual(value.peer.counts, { messages: 100, runs: 1 });
    assert.equal(value.peer.coverage, 'partial');
    assert.notEqual(value.peer.revision, value.local.revision);
    assert.deepEqual(valueOf(yield* readThere()), value.peer);

    // The destination admitted the linked session for exactly the named thread,
    // and its handler cannot reach a further environment.
    const incoming = yield* admitted;
    assert.equal(incoming.length, 2);
    for (const invocation of incoming) {
      assert.deepEqual(invocation.scope, { ...target, projectId });
      assert.equal(invocation.sessionId, session);
      assert.deepEqual(invocation.onward, []);
    }
    yield* passed('named destination');
    yield* passed('no second hop');

    // An unlinked destination and the caller's own environment are refused
    // before any request leaves.
    const sent = yield* bearers;
    refused(yield* compare({ ...target, environmentId: 'environment:unlinked' }));
    refused(yield* compare({ ...target, environmentId: here }));
    assert.equal(yield* bearers, sent);
    assert.equal(yield* count, 2);

    refused(yield* compare({ ...target, threadId: originThreadId }));
    assert.ok((yield* bearers) > sent);
    assert.equal(yield* count, 2);
    yield* passed('deny');

    // Cancelling the caller's request interrupts the destination's read.
    yield* ask('hold');
    const cancelled = yield* Effect.forkChild(compare());
    yield* ask('held');
    yield* Fiber.interrupt(cancelled);
    yield* ask('interrupted');
    yield* passed('cancel');

    // Revoking the destination session withholds the reply already in flight
    // and denies the next request.
    yield* ask('hold');
    const reading = yield* Effect.forkChild(compare());
    yield* ask('held');
    assert.equal(yield* ask('revoke', session), true);
    yield* ask('release');
    refused(yield* Fiber.join(reading));
    refused(yield* compare());
    refused(yield* readThere());
    assert.equal(yield* count, 4);
    yield* passed('revoke');

    // Pairing again restores the read under a new destination session.
    const replacement = yield* link;
    assert.notEqual(replacement, session);
    assert.deepEqual(valueOf(yield* compare()), value);
    assert.equal((yield* admitted).at(-1).sessionId, replacement);
    yield* passed('pair again');

    // With the destination gone, the read is refused rather than answered locally.
    yield* ask('close');
    refused(yield* compare());
    refused(yield* readThere());
    yield* passed('disconnect');
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest));
});
