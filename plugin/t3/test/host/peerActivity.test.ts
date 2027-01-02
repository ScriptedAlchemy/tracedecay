import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { EnvironmentId, ProjectId, ThreadId, type PluginOperationJson } from '@t3tools/contracts';
import * as Context from 'effect/Context';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Schema from 'effect/Schema';
import * as Scope from 'effect/Scope';
import { McpSchema } from 'effect/ai';
import { FeatureDomainReadError, FeatureInvocation, type FeaturePeerFailure } from '@t3tools/plugin-api/feature-server';
import { FeatureEvidence, FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import { comparePeerActivity, peerActivity } from '../../src/peerActivity.ts';
import { currentFixtureHost } from '../fixtureHost.mjs';
import { decode, peerFixture, target } from '../peerActivityFixture.mjs';

type Result = {
  isError?: boolean; content: { type: string; text?: string }[]; structuredContent?: { value: unknown };
};
type Arguments = { peerOperation?: unknown; threadId?: string; environmentId?: string; [key: string]: unknown };
type Fixture = {
  run(input?: object, argumentsOverride?: object): Effect.Effect<Result, unknown>;
  receiveActivity(peerOperation: unknown): Effect.Effect<Result, unknown>;
  incoming(tool?: string, input?: object, overrides?: object): Effect.Effect<Result, unknown>;
  activity: string; here: string; shell: Record<string, unknown>; otherThread: { id: string };
  state: { caller: Record<string, unknown>; linked: boolean; expired: boolean; pairing: string; localSession: boolean; remoteSession: boolean };
  requests: { environmentId: string; tool: string; arguments: Arguments }[];
  remoteReads: string[];
  started: Deferred.Deferred<void>; resume: Deferred.Deferred<void>; interrupted: Deferred.Deferred<void>;
};
type Options = {
  disableOrigin?: boolean; denied?: boolean; offline?: boolean; malformed?: unknown; operationId?: string;
  version?: string; releaseId?: string; resolvedPairing?: string; pause?: boolean; staleEvidence?: boolean;
};
type Scenario = (fixture: Fixture) => Effect.Effect<void, unknown, Scope.Scope>;
// The JavaScript fixture's inferred type is looser than what it returns.
const openFixture = (options?: object) => peerFixture(options) as Effect.Effect<Fixture, unknown, Scope.Scope>;


const local = { revision: 'core:2:12', counts: { messages: 3, runs: 1 }, coverage: 'complete' };
const peer = { revision: 'core:2:51', counts: { messages: 100, runs: 2 }, coverage: 'partial' };
// Set T3_ROOT to run the T3 host fixture.
const hostOptions = { timeout: 10_000 };
// Two T3 runtimes in this process. The peer client between them is the fixture's, so nothing travels.
function betweenRuntimes(name: string, scenario: Scenario, options?: Options) {
  test.skipIf(!process.env.T3_ROOT)(name, hostOptions, async () => {
    await Effect.runPromise(Effect.flatMap(openFixture(options), scenario).pipe(Effect.scoped));
  });
}

const expectFailure = (result: Result, code: string) => {
  assert.equal(result.isError, true);
  const failure = decode(result);
  assert.equal(failure.code, code);
  assert.equal(Object.hasOwn(failure, 'value'), false);
  assert.doesNotMatch(JSON.stringify(result), /synthetic private text/);
};

/** The caller learns why the linked environment has no answer, where T3 knows. */
const expectPeerFailure = (result: Result, peerFailure: FeaturePeerFailure) => {
  expectFailure(result, 'plugin-error');
  const { pluginError } = decode(result);
  assert.equal(pluginError.peerFailure, peerFailure);
  assert.ok(pluginError.message);
};

betweenRuntimes('compares metadata for the requested peer despite matching project and thread IDs', fixture => Effect.gen(function* () {
  const result = yield* fixture.run();
  assert.deepEqual(decode(result).value, { local, peer });
  assert.equal(fixture.requests.length, 1);
  assert.deepEqual(fixture.remoteReads, [target.environmentId]);
  const [request] = fixture.requests;
  assert.ok(request);
  const { environmentId, tool, arguments: args } = request;
  assert.equal(environmentId, target.environmentId);
  assert.equal(tool, fixture.activity);
  assert.equal(typeof args.peerOperation, 'string');
  const { peerOperation, ...forwarded } = args;
  assert.deepEqual(forwarded, { ...target, input: {} });
  assert.doesNotMatch(JSON.stringify(result), /synthetic private text/);
}));

test.skipIf(!process.env.T3_ROOT || !process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE)('the installed plugin compares and serves bounded counts without exposing its thread history', {
  timeout: 60_000,
}, async t => {
  const projectId = 'peer-activity';
  const host = await currentFixtureHost(t, projectId);
  const { environmentId } = host;
  const { threadId } = target;
  const scope = { environmentId, projectId, threadId };
  const thread = host.threadCreated(scope);
  const at = thread.occurredAt;
  const messages = Array.from({ length: 101 }, (_, index) => ({
    id: 'event-' + index, threadId, type: 'message.updated', occurredAt: at,
    payload: { id: 'message-' + index, threadId, role: 'user', createdBy: 'user', creationSource: 'web',
      text: 'synthetic private text', attachments: [], runId: null, nodeId: null,
      streaming: false, createdAt: at, updatedAt: at },
  }));
  await host.run(Effect.gen(function* () {
    yield* host.createProject;
    yield* (yield* host.Sink.EventSinkV2).write({ events: [thread, ...messages] });
    const evidence = (yield* host.Evidence.FeatureEvidenceHost).bind({ version: '3', scope, isCurrent: Effect.succeed(true) });
    const { revision } = yield* evidence.readWorkspace;
    const summary = { revision, counts: { messages: 100, runs: 0 }, coverage: 'partial' };
    const runtime = yield* host.Runtime.FeatureRuntime;
    assert.deepEqual(runtime.tools.filter((binding: { declaration: { linkedEnvironments?: unknown } }) => binding.declaration.linkedEnvironments)
      .map((binding: { declaration: { localId: string } }) => binding.declaration.localId), ['thread-activity']);
    // The second endpoint must not inherit the installed host's stores or domain registry.
    const fixture = yield* openFixture({ origin: { runtime, environmentId, projectId } }).pipe(
      Effect.updateContext((context: Context.Context<Scope.Scope>) => Context.pick(Scope.Scope)(context)),
    );
    const comparison = yield* fixture.run();
    assert.deepEqual(decode(comparison).value, { local: summary, peer });
    assert.notEqual(revision, peer.revision);
    const peerOperation = fixture.requests[0]?.arguments.peerOperation;
    assert.ok(peerOperation !== undefined);
    const incoming = yield* fixture.receiveActivity(peerOperation);
    assert.deepEqual(decode(incoming).value, summary);
    assert.deepEqual(incoming.structuredContent?.value, summary);
    assert.doesNotMatch(JSON.stringify([comparison, incoming, fixture.requests]), /synthetic private text/);
    assert.equal(fixture.requests.length, 1);
  }));
});

betweenRuntimes('refuses a second hop even with the exact operation from an admitted comparison', fixture => Effect.gen(function* () {
  assert.deepEqual(decode(yield* fixture.run()).value, { local, peer });
  const peerOperation = fixture.requests[0]?.arguments.peerOperation;
    assert.ok(peerOperation !== undefined);
  const onward = yield* fixture.incoming(fixture.activity, {}, { environmentId: 'fixture-third', peerOperation });
  expectFailure(onward, 'capability_denied');
  const wrongProject = yield* fixture.incoming(fixture.activity, {}, { ...target, peerOperation, projectId: 'other' });
  expectFailure(wrongProject, 'invalid-scope');
  assert.deepEqual(fixture.remoteReads, [target.environmentId]);
  assert.equal(fixture.requests.length, 1);
}));

betweenRuntimes('refuses an unversioned linked read, an incoming comparison and a private forwarding selector', fixture => Effect.gen(function* () {
  const activity = yield* fixture.incoming(fixture.activity, {}, target);
  expectFailure(activity, 'capability_denied');
  assert.deepEqual(fixture.remoteReads, []);
  const comparison = yield* Effect.result(fixture.incoming());
  if (comparison._tag === 'Failure') assert.ok(comparison.failure instanceof McpSchema.InvalidParams);
  else expectFailure(comparison.success, 'capability_denied');

  for (const input of [
    {}, { environmentId: target.environmentId }, { ...target, environmentId: '' },
    { ...target, threadId: ' ' }, { ...target, threadId: 'x'.repeat(513) },
    { ...target, toolId: 'decision-search' }, { ...target, peerOperation: 'override' },
    { ...target, input: { query: 'secret' } },
  ]) {
    const outcome = yield* Effect.result(fixture.run(input));
    assert.ok(outcome._tag === 'Failure' && outcome.failure instanceof McpSchema.InvalidParams,
      'Expected invalid nested input to fail: ' + JSON.stringify(input));
  }
  const topLevel = yield* Effect.result(fixture.run(target, { environmentId: target.environmentId }));
  assert.ok(topLevel._tag === 'Failure' && topLevel.failure instanceof McpSchema.InvalidParams);
  assert.deepEqual(fixture.requests, []);
}));

betweenRuntimes('managed policy denies comparison before any peer request', fixture => Effect.gen(function* () {
  expectFailure(yield* fixture.run(), 'unavailable');
  assert.deepEqual(fixture.requests, []);
}), { disableOrigin: true });

betweenRuntimes('requires the caller thread and selected link without falling back to local activity', fixture => Effect.gen(function* () {
  expectFailure(yield* fixture.run({ ...target, environmentId: fixture.here }), 'unavailable');
  expectFailure(yield* fixture.run({ ...target, environmentId: 'unlinked' }), 'unavailable');
  expectFailure(yield* fixture.run(target, { threadId: fixture.otherThread.id }), 'unavailable');
  fixture.state.caller = { ...fixture.shell, activeRunId: null };
  expectFailure(yield* fixture.run(), 'unavailable');
  fixture.state.caller = { ...fixture.shell, linkOrigin: { sessionId: 'fixture:origin', label: 'Origin', access: 'full-access' } };
  expectFailure(yield* fixture.run(), 'unavailable');
  fixture.state.caller = fixture.shell;
  fixture.state.linked = false;
  expectFailure(yield* fixture.run(), 'unavailable');
  assert.deepEqual<Fixture['requests']>(fixture.requests, []);

  fixture.state.linked = true;
  fixture.state.expired = true;
  expectPeerFailure(yield* fixture.run(), 'expired');
  assert.deepEqual<Fixture['requests']>(fixture.requests, []);

  fixture.state.expired = false;
  expectPeerFailure(yield* fixture.run({ ...target, threadId: 'missing-thread' }), 'thread-not-found');
  assert.equal(fixture.requests[0]?.arguments.threadId, 'missing-thread');
  assert.deepEqual(decode(yield* fixture.run()).value, { local, peer });
}));

const refusals: [cause: string, options: Options, peerFailure: FeaturePeerFailure][] = [
  ['the peer denies the read', { denied: true }, 'refused'],
  ['the peer disconnects', { offline: true }, 'unreachable'],
  ['another activity operation has the same tool name', { operationId: 'different-activity' }, 'other-version'],
  ['the activity operation has another version', { version: '2' }, 'other-version'],
  ['the peer runs another plugin release', { releaseId: 'tracedecay-other' }, 'other-version'],
  ['the pairing changes after the handshake', { resolvedPairing: 'fixture:replacement' }, 'refused'],
];
for (const [cause, options, peerFailure] of refusals) betweenRuntimes('says why there is no answer and executes no read when ' + cause, fixture => Effect.gen(function* () {
  expectPeerFailure(yield* fixture.run(), peerFailure);
  assert.equal(fixture.requests.length, 1);
  assert.deepEqual(fixture.remoteReads, []);
}), options);

const malformedPeers: [name: string, options: Options][] = [
  ['extra fields in the peer activity object', { malformed: { ...peer, transcript: 'synthetic private text' } }],
  ['extra fields in the peer counts object', { malformed: { ...peer, counts: { ...peer.counts, secret: 'synthetic' } } }],
  ['a negative run count', { malformed: { ...peer, counts: { ...peer.counts, runs: -1 } } }],
  ['a fractional run count', { malformed: { ...peer, counts: { ...peer.counts, runs: 1.5 } } }],
  ['a missing coverage bound', { malformed: { revision: peer.revision, counts: peer.counts } }],
  ['an out-of-bounds peer count', { malformed: { ...peer, counts: { ...peer.counts, messages: 101 } } }],
];
for (const [name, options] of malformedPeers) betweenRuntimes(
  'returns unavailable for ' + name,
  fixture => Effect.gen(function* () {
    expectFailure(yield* fixture.run(), 'unavailable');
    assert.equal(fixture.requests.length, 1);
    assert.deepEqual(fixture.remoteReads, [target.environmentId]);
  }),
  options,
);

const revocations: [event: string, revoke: (fixture: Fixture) => void, peerFailure?: FeaturePeerFailure][] = [
  ['the caller run changes', fixture => { fixture.state.caller = { ...fixture.shell, activeRunId: 'fixture:replacement-run' }; }],
  ['the caller changes projects', fixture => { fixture.state.caller = { ...fixture.shell, projectId: 'other-project' }; }],
  ['the peer is paired again', fixture => { fixture.state.pairing = 'fixture:replacement'; }],
  ['the receiving session is revoked', fixture => { fixture.state.remoteSession = false; }, 'refused'],
  ['the peer is unlinked', fixture => { fixture.state.linked = false; }],
  ['the link expires', fixture => { fixture.state.expired = true; }, 'expired'],
];
for (const [event, revoke, peerFailure] of revocations) betweenRuntimes('discards a result when ' + event + ' during the peer read', fixture => Effect.gen(function* () {
  const pending = yield* Effect.forkChild(fixture.run());
  yield* Deferred.await(fixture.started);
  assert.deepEqual(fixture.remoteReads, [target.environmentId]);
  revoke(fixture);
  yield* Deferred.succeed(fixture.resume, undefined);
  const result = yield* Fiber.join(pending);
  if (peerFailure) expectPeerFailure(result, peerFailure);
  else expectFailure(result, 'unavailable');
}), { pause: true });

betweenRuntimes('revoking the caller session withholds both the late reply and later reads', fixture => Effect.gen(function* () {
  const pending = yield* Effect.forkChild(fixture.run());
  yield* Deferred.await(fixture.started);
  fixture.state.localSession = false;
  yield* Deferred.succeed(fixture.resume, undefined);
  expectFailure(yield* Fiber.join(pending), 'capability_denied');
  expectFailure(yield* fixture.run(), 'capability_denied');
  assert.equal(fixture.requests.length, 1);
}), { pause: true });

betweenRuntimes('cancels the pending peer read on interruption', fixture => Effect.gen(function* () {
  const pending = yield* Effect.forkChild(fixture.run());
  yield* Deferred.await(fixture.started);
  yield* Fiber.interrupt(pending);
  yield* Deferred.await(fixture.interrupted);
  assert.deepEqual(fixture.remoteReads, [target.environmentId]);
}), { pause: true });

betweenRuntimes('fails stale local evidence before querying the peer', fixture => Effect.gen(function* () {
  const result = yield* fixture.run();
  expectFailure(result, 'unavailable');
  assert.equal(decode(result).retryable, false);
  assert.deepEqual(fixture.requests, []);
}), { staleEvidence: true });

// A test double supplies only the members the operation under test reads.
const double = <Service>(members: Partial<Service>) => members as Service;
type Evidence = typeof FeatureEvidence.Service;
type Json = typeof PluginOperationJson.Type;
type Comparison = {
  workspace?: object; page?: (kind: 'message' | 'run') => object; reply?: () => unknown;
};
function compare({ workspace = {}, page = () => ({}), reply = () => peer }: Comparison = {}) {
  const scope = {
    environmentId: EnvironmentId.make('local'), projectId: ProjectId.make('project'), threadId: ThreadId.make(target.threadId),
  };
  const input = Schema.decodeUnknownSync(comparePeerActivity.input)(target);
  return Effect.runPromise(peerActivity.handle(input).pipe(
    Effect.provideService(FeatureInvocation, double<typeof FeatureInvocation.Service>({
      scope,
      readPeer: () => Effect.sync(() => reply() as Json),
    })),
    Effect.provideService(FeatureEvidence, double<Evidence>({
      readWorkspace: Effect.sync(() => double<Effect.Success<Evidence['readWorkspace']>>(
        { scope, revision: local.revision, ...workspace })),
      query: ({ kind, revision }) => {
        const read = kind as 'message' | 'run';
        return Effect.succeed(double<Effect.Success<ReturnType<Evidence['query']>>>({
          items: Array.from({ length: local.counts[`${read}s`] }, (_, n) => double<Effect.Success<ReturnType<Evidence['query']>>['items'][number]>({ id: String(n) })),
          revision: revision as string, completeness: 'complete', nextCursor: null, ...page(read),
        }));
      },
    })),
  // The handler's optional host services are not under test.
  ) as Effect.Effect<unknown, unknown>);
}

test('compares a specific thread without peer discovery', async () => {
  assert.deepEqual(await compare(), { local, peer });
});

test('refuses a malformed payload even when the invocation API supplies it directly', async () => {
  await assert.rejects(compare({ reply: () => ({ ...peer, revision: '' }) }),
    error => error instanceof FeatureDomainReadError && error.reason === 'incompatible');
});

test('rejects mixed local revisions and inconsistent counts before querying the peer', async () => {
  for (const kind of ['message', 'run']) {
    const changes: [change: object, reason: string][] = [
      [{ revision: 'other' }, 'stale'],
      [{ nextCursor: 'more' }, 'internal'],
      [{ items: [{ id: 'one' }, { id: 'one' }] }, 'internal'],
      [{ items: Array.from({ length: 101 }, (_, id) => ({ id: String(id) })) }, 'internal'],
    ];
    for (const [change, reason] of changes) {
      await assert.rejects(compare({
        page: current => {
          if (kind === 'message') assert.equal(current, 'message', 'Invalid message evidence must stop before querying runs');
          return current === kind ? change : {};
        },
        reply: () => assert.fail('Invalid local evidence must stop before forwarding'),
      }), error => error instanceof FeatureEvidenceError && error.reason === reason);
    }
  }
});

test('discards peer comparisons if the local scope or revision changes while waiting', async () => {
  const changes: [change: object, reason: string][] = [
    [{ revision: 'new' }, 'stale'],
    [{ scope: { environmentId: 'local', projectId: 'other', threadId: target.threadId } }, 'invalid-scope'],
    [{ projectArchived: true }, 'invalid-scope'],
  ];
  for (const [change, reason] of changes) {
    const workspace = {};
    await assert.rejects(compare({ workspace, reply: () => { Object.assign(workspace, change); return peer; } }),
      error => error instanceof FeatureEvidenceError && error.reason === reason);
  }
});
