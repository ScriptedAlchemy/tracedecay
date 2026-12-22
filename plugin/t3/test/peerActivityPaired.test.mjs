import assert from 'node:assert/strict';
import { test } from 'node:test';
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

// Two TraceDecay runtimes, each with its own database, event log and
// environment identity, linked by T3's real pairing. The destination serves
// MCP on a real socket behind T3's client authenticator, and the origin reaches
// it through T3's forwarding and peer client. Both count rows through T3's
// evidence service. Both endpoints run in this process on loopback, so this
// proves the transport and authorization, not a second machine.
const projectId = 'project:paired-activity';
const originThreadId = 'thread:origin';
const runId = 'run:live';
const privateText = 'synthetic private text that stays on its own environment';
const now = DateTime.makeUnsafe('2026-12-01T00:00:00Z');
const at = DateTime.formatIso(now);

test('compares thread activity with a linked environment over T3 pairing and transport', {
  skip: !process.env.T3_ROOT && 'Set T3_ROOT to run the paired transport fixture.',
  timeout: 120_000,
}, async () => {
  const { load, testkit, require } = serverImports();
  const { layerTest: layerHttpTest } = await import(pathToFileURL(require.resolve('@effect/platform-node/NodeHttpServer')));
  const [Environment, Projection, Sink, Threads, Evidence, Events, Runtime, State, Previews, Commits, Mcp, Registry,
    Forwarding, Links, CheckoutIdentity, Repositories, Peekaboo] = await Promise.all([
    'environment/ServerEnvironment', 'orchestration-v2/ProjectionStore', 'orchestration-v2/EventSink',
    'orchestration-v2/ThreadManagementService', 'plugins/FeatureEvidenceHost', 'persistence/OrchestrationEventStore',
    'plugins/FeatureRuntime', 'plugins/FeatureStateStore', 'plugins/FeaturePreviews', 'plugins/DomainCommit',
    'mcp/McpHttpServer', 'mcp/McpSessionRegistry', 'peer/PeerForwarding', 'peer/PeerLinks',
    'plugins/FeatureCheckoutIdentity', 'plugins/FeatureProjectRepositories', 'plugins/PeekabooAccess',
  ].map(load));
  const server = join(process.env.T3_ROOT, 'apps/server/src');
  const { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } = await import(
    pathToFileURL(join(server, 'peer/PeerLinks.testkit.ts')).href);
  const { layerCommits } = await import(pathToFileURL(join(server, 'mcp/toolkits/features/host.testkit.ts')).href);
  const { makeThread, makeRun, makeMessage, threadCreatedEvent, runEvent, messageUpdatedEvent } =
    await testkit('PersistenceFixtures');
  const { makeMcpTestBaseLayer } = await testkit('McpToolkitSupport');
  const here = descriptorOf('environment:here', 'Here');
  const there = descriptorOf('environment:there', 'There');
  const target = { environmentId: there.environmentId, threadId: 'thread:destination' };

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
      Layer.provide(Peekaboo.layerTest(undefined)),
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

  await Effect.runPromise(Effect.gen(function* () {
    // The destination runs TraceDecay's own activity read behind a gate, so a
    // read can be held in flight while the test revokes or cancels it.
    const incoming = [];
    let during = Effect.void;
    const gated = implementFeatureOperation(readActivity, input => Effect.gen(function* () {
      incoming.push(yield* FeatureInvocation);
      yield* Effect.suspend(() => during);
      return yield* threadActivity.handle(input);
    }));
    // The destination holds one more message than a page admits, so its count is a lower bound.
    const destination = yield* environment(there, target.threadId, 101, gated);
    const peerScope = yield* Scope.fork(yield* Effect.scope);
    const peer = yield* Layer.build(Layer.fresh(layerHttpTest)).pipe(
      Effect.flatMap(http => servePeer(there, registrations(destination)).pipe(Effect.provideContext(http))),
      Scope.provide(peerScope),
    );
    const origin = yield* environment(here, originThreadId, 3);
    const services = yield* Layer.build(
      Layer.merge(Forwarding.layer, Layer.effect(Registry.McpSessionRegistry, Registry.__testing.make())).pipe(
        Layer.provide(Layer.succeed(Threads.ThreadManagementService, origin.threads)),
        Layer.provideMerge(layerLinkingEnvironment(here)),
      ),
    );
    const links = Context.get(services, Links.PeerLinks);
    const registry = Context.get(services, Registry.McpSessionRegistry);
    yield* linkTo(links, peer, 'read-only');
    const [session] = yield* peer.linkedSessions;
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
    const bearers = Ref.get(peer.bearers).pipe(Effect.map(seen => seen.length));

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
    assert.equal(value.peer.revision, destination.revision);
    assert.deepEqual(value.peer.counts, { messages: 100, runs: 1 });
    assert.equal(value.peer.coverage, 'partial');
    assert.notEqual(value.peer.revision, value.local.revision);
    assert.deepEqual(valueOf(yield* readThere()), value.peer);

    // The destination admitted the linked session for exactly the named thread,
    // and its handler cannot reach a further environment.
    assert.equal(incoming.length, 2);
    for (const invocation of incoming) {
      assert.deepEqual({ ...invocation.scope }, { ...target, projectId });
      assert.equal(invocation.principal.sessionId, session.sessionId);
      for (const method of ['listPeers', 'readPeer', 'queryProjectWorker', 'readDescendantTool'])
        assert.equal(invocation[method], undefined, method);
    }

    // An unlinked destination and the caller's own environment are refused
    // before any request leaves.
    const sent = yield* bearers;
    refused(yield* compare({ ...target, environmentId: 'environment:unlinked' }));
    refused(yield* compare({ ...target, environmentId: here.environmentId }));
    assert.equal(yield* bearers, sent);
    assert.equal(incoming.length, 2);

    refused(yield* compare({ ...target, threadId: originThreadId }));
    assert.ok((yield* bearers) > sent);
    assert.equal(incoming.length, 2);

    // Cancelling the caller's request interrupts the destination's read.
    const waiting = yield* Deferred.make();
    const interrupted = yield* Deferred.make();
    during = Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never),
      Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)));
    const cancelled = yield* Effect.forkChild(compare());
    yield* Deferred.await(waiting);
    yield* Fiber.interrupt(cancelled);
    yield* Deferred.await(interrupted);

    // Revoking the destination session withholds the reply already in flight
    // and denies the next request.
    const started = yield* Deferred.make();
    const resume = yield* Deferred.make();
    during = Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(resume)));
    const reading = yield* Effect.forkChild(compare());
    yield* Deferred.await(started);
    assert.equal(yield* peer.auth.revokeSession(session.sessionId), true);
    yield* Deferred.succeed(resume, undefined);
    refused(yield* Fiber.join(reading));
    during = Effect.void;
    refused(yield* compare());
    refused(yield* readThere());
    assert.equal(incoming.length, 4);

    // Pairing again restores the read under a new destination session.
    yield* linkTo(links, peer, 'read-only');
    const [replacement] = yield* peer.linkedSessions;
    assert.notEqual(replacement.sessionId, session.sessionId);
    assert.deepEqual(valueOf(yield* compare()), value);
    assert.equal(incoming.at(-1).principal.sessionId, replacement.sessionId);

    // With the destination gone, the read is refused rather than answered locally.
    yield* Scope.close(peerScope, Exit.void);
    refused(yield* compare());
    refused(yield* readThere());
    assert.equal(incoming.length, 5);
  }).pipe(Effect.scoped, Effect.provide(layerHttpTest)));
});
