import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import {
  FeatureDomainPlan, FeatureTaskContext, validateFeatureDomainImplementation,
} from '@t3tools/plugin-api/feature-domain';
import { FeatureEvidence } from '@t3tools/plugin-api/feature-evidence';
import { FeatureGeneration, FeatureGenerationError } from '@t3tools/plugin-api/feature-generation';
import { FeatureProjectStorage, FeatureProjectStorageError, FeatureProjectStorageWriter } from '@t3tools/plugin-api/feature-project-storage';
import { FeatureInvocation } from '@t3tools/plugin-api/feature-server';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { decisionReview, decisionReviewReceiptStorage, modelReviewReader } from '../../src/curation/assist.ts';
import {
  cancelReview, decisionReviewDomain, decisionReviewReceiptCollection, readModelReview, requestReview, ReviewReceipt,
} from '../../src/curation/assistDefinition.ts';
import { receiptKey, withoutAnswer } from '../../src/curation/reviewReceipt.ts';
import { setProjectSummaries } from '../../src/lcm/projectDefinition.ts';
import { decisionKey } from '../../src/impactHost.ts';
import { generationStorage, refusal } from '../generationFixture.mjs';

type Scope = typeof scope;
type Stored = { attempt: string; outcome: string; checkpoint?: unknown; cleared?: string };
type Job = { key: string; payload: { key: string; receipt?: string }; serializationKey?: string };
type Change = { type: string; key: string; value: Stored };
type Write = {
  collectionId: string; mutationId: string; expectedRevision: number; changes: Change[];
  expectedRecord?: { key: string; schemaVersion: number; value: Stored };
};
// A decoded domain plan, as far as these tests read it. They destructure only jobs they have just requested.
type Plan = {
  state: { state?: string; key: string; providerSelection?: object; binding: { decisionRevision: number } };
  result?: unknown; intents: unknown[]; jobs: [Job, Job, ...Job[]]; projectWrites?: Write[];
};
type Reply = { state: string; attempt?: string; explanation?: string };
type Generation = {
  modelSelection: unknown; policy: unknown; workspaceFiles?: unknown; maxOutputTokens: number; timeoutMs: number;
  prompt: string;
};
type Options = { command?: object; logicalTime?: string; otherDecision?: boolean };
type Live = {
  digest: string; worktree: string; feedbackRevision: number; verdict: string | number | null; exists: boolean;
  checkoutBinding: string; threadRevision: string; archived: boolean; onQuery: () => unknown;
  generate: (request?: Generation) => Effect.Effect<unknown, unknown>;
  onReceiptRead?: () => unknown; onReceiptCommit?: () => unknown; onFinalSnapshot?: () => unknown;
  prepare?: () => unknown; note?: string; conflict?: object; generation?: object;
  competingReceiptWrite?: ((outcome: string) => boolean) | undefined;
  loseReceiptReply?: ((receipt: Stored) => boolean) | undefined;
  interruptSettlement?: boolean; refuse?: boolean; unsupportedHost?: boolean;
};

function found<Value>(value: Value | undefined): Value {
  assert.ok(value !== undefined);
  return value;
}
// A host service double with only the members these paths call.
const partial = <Service>(members: object) => members as Service;

const scope = { environmentId: 'fixture', projectId: 'project', threadId: 'thread' };
const path = 'src/file.ts';
const worktree = 'a'.repeat(64);
const digest = 'b'.repeat(64);
const binding = { path, worktree, digest, decisionRevision: 4, feedbackRevision: 8 };
const modelSelection = { instanceId: 'fixture-model', model: 'simulated' };
const input = { ...binding, modelSelection };
const note = 'Keep the compatibility adapter until the client update ships.';
const recommendation = { recommendation: 'revise', explanation: 'Record the condition for removing the adapter.' };
const domain = validateFeatureDomainImplementation(decisionReview, decisionReviewDomain);
const requested = domain.commands.find(command => command.localId === requestReview.localId);
const cancelled = domain.commands.find(command => command.localId === cancelReview.localId);
assert.ok(requested && 'validate' in requested && 'decideValidated' in requested);
assert.ok(cancelled && 'decide' in cancelled);
// The fixture's functions keep these narrowed bindings.
const request = requested;
const cancel = cancelled;
const task = found(domain.tasks[0]);
const decodePlan = Schema.decodeUnknownSync(FeatureDomainPlan);
const decodeRequest = Schema.decodeUnknownSync(requestReview.input);
const decodeRead = Schema.decodeUnknownSync(readModelReview.input);
const decodeResponse = Schema.decodeUnknownSync(readModelReview.output);
const decodeReceipt = Schema.decodeUnknownSync(ReviewReceipt, { onExcessProperty: 'error' });
const decodePayload = Schema.decodeUnknownSync(task.payload);

function fixture() {
  let state: unknown = domain.initialState;
  let revision = 0;
  let receiptRevision = 0;
  const receipts = new Map<string, Stored>();
  // Removing an answer must keep the stored length. The tests compare receipts without that filler.
  const keep = (key: string, value: unknown) => {
    const saved = receipts.get(key);
    const length = (receipt: unknown) => Buffer.byteLength(JSON.stringify(receipt));
    if (saved?.checkpoint && !(value as Stored).checkpoint) assert.equal(length(value), length(saved));
    const { cleared = '', ...receipt }: Stored = decodeReceipt(value);
    assert.match(cleared, /^\.*$/);
    receipts.set(key, receipt);
  };
  const live: Live = {
    digest, worktree, feedbackRevision: 8, verdict: 'unhelpful', exists: true,
    checkoutBinding: 'c'.repeat(64),
    threadRevision: 'thread-revision', archived: false, onQuery: () => {},
    generate: () => Effect.succeed(recommendation),
  };
  const calls: Generation[] = [];
  const read = (collectionId: string, key: string) => Effect.sync(() => {
    if (collectionId === 'decision-review-receipts') {
      live.onReceiptRead?.();
      const value = receipts.get(key);
      return { revision: receiptRevision, record: value ? { key, schemaVersion: decisionReviewReceiptCollection.schemaVersion, value } : null };
    }
    assert.equal(key, decisionKey(path, binding.decisionRevision));
    if (collectionId === 'decisions') return {
      revision: live.exists ? 5 : 6, record: live.exists ? { key, schemaVersion: 1, value: {
        path, worktree, digest, revision: 4, note: live.note ?? note, authoredAt: '2026-12-01T12:00Z', threadId: 'author',
      } } : null,
    };
    assert.equal(collectionId, 'decision-feedback');
    return { revision: live.feedbackRevision, record: { key, schemaVersion: 1, value: {
      ...binding, feedbackRevision: live.feedbackRevision, verdict: live.verdict,
    } } };
  });
  const queryProjectWorker = (worker: string, resource: string, query: unknown) => Effect.sync(() => {
    assert.deepEqual([worker, resource, query], ['project', 'engine', { path }]);
    const result = {
      state: 'ready', path, worktree: live.worktree, digest: live.digest,
      sourceDigest: live.digest, generation: 'fixture', head: null, reused: false,
      selection: 'file', symbols: [], callers: [], tests: [], omitted: 0,
      coverage: {
        state: 'partial', scope: 'supplied_files', relationSemantics: 'static_candidates',
        filesListed: 1, filesIndexed: 1, filesPartial: 0, filesUnsupported: 0,
        edgeAbstentions: 0, testProviderState: 'none', testAttributionLimited: false, resultLimitReached: false,
      },
    };
    live.onQuery();
    return result;
  });
  const evidence = {
    readWorkspace: Effect.sync(() => ({
      scope, revision: live.threadRevision, cwd: '/fixture', workspaceRoot: '/fixture',
      worktreePath: null, threadArchived: live.archived,
    })),
    readCheckoutIdentity: (observed: string) => Effect.sync(() => {
      assert.equal(observed, live.threadRevision);
      return { digest: live.worktree, binding: live.checkoutBinding };
    }),
  };
  const snapshot = (ownedScope = scope) => ({
    pluginId: 'tracedecay/workspace', domainId: decisionReviewDomain.localId,
    scope: ownedScope, stateVersion: 1, revision, state, relations: [],
  });
  const commit = (plan: unknown): Plan => {
    state = decodePlan(plan).state;
    revision++;
    return plan as Plan;
  };
  const inputFor = (command: unknown, options?: object): object => ({
    command, snapshot: snapshot(), allocatedIds: ['job-' + (revision + 1), 'settle-' + (revision + 1)],
    logicalTime: new Date().toISOString(), ...options,
  });
  // The doubles satisfy what these paths require; the declared services name more.
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>, ownedScope: Scope = scope) => effect.pipe(
    Effect.provideService(FeatureServiceInvocation, partial<typeof FeatureServiceInvocation.Service>(
      { scope: { type: 'thread', ...ownedScope } })),
    Effect.provideService(FeatureEvidence, partial<typeof FeatureEvidence.Service>(evidence)),
    Effect.provideService(FeatureProjectStorage, partial<typeof FeatureProjectStorage.Service>({ read })),
  ) as Effect.Effect<A, E>;
  const validate = (command: object = input, options?: object) => {
    const validation: object = { command: decodeRequest(command), readProjectRecord: read, queryProjectWorker, ...options };
    return request.validate(validation as Parameters<typeof request.validate>[0]) as Effect.Effect<unknown, string>;
  };
  return {
    live, calls, validate, receipts,
    request: (options?: Options): Effect.Effect<Plan, string> => Effect.gen(function* () {
      // Validation reads only the fixture's decision. Another decision skips it.
      if (!options?.otherDecision) yield* validate(options?.command);
      const decision = inputFor(decodeRequest(options?.command ?? input), options);
      const plan = yield* Effect.fromResult(
        request.decideValidated(decision as Parameters<typeof request.decideValidated>[0])) as Effect.Effect<unknown, string>;
      return commit(plan);
    }),
    cancel: (target: object = binding) =>
      Result.map(cancel.decide(inputFor(target) as Parameters<typeof cancel.decide>[0]), commit),
    run: (job: Job, context?: object): Effect.Effect<Plan, { reason: string }> => Effect.gen(function* () {
      const original = snapshot();
      let admit: Effect.Effect<unknown, unknown> = Effect.die('A review requires an admission check');
      const task$ = provide(task.run(decodePayload(job.payload))).pipe(
        Effect.provideService(FeatureTaskContext, partial<typeof FeatureTaskContext.Service>({
          snapshot: original, queryProjectWorker, beginThreadRevalidation: Effect.succeed(true),
          claim: { scope, attempt: 1 }, ...context,
        })),
        Effect.provideService(FeatureProjectStorageWriter, partial<typeof FeatureProjectStorageWriter.Service>({
          commit: (collection: string, { expectedRevision, changes }: { expectedRevision: number; changes: Change[] }) => Effect.gen(function* () {
            assert.equal(collection, 'decision-review-receipts');
            receiptRevision += live.competingReceiptWrite?.(found(changes[0]).value.outcome) ? 1 : 0;
            if (original.revision !== revision || expectedRevision !== receiptRevision)
              return yield* Effect.fail(live.conflict ?? new FeatureProjectStorageError({ reason: 'conflict' }));
            for (const { key, value } of changes) keep(key, value);
            live.onReceiptCommit?.();
            receiptRevision++;
            if (live.loseReceiptReply?.(found(changes[0]).value))
              return yield* Effect.fail(new FeatureProjectStorageError({ reason: 'storage' }));
            return { revision: receiptRevision, replayed: false };
          }),
        })),
        Effect.provideService(FeatureGeneration, partial<typeof FeatureGeneration.Service>(live.generation ?? {
          ...(!live.unsupportedHost && { withDispatchAdmission: (check: Effect.Effect<unknown, unknown>,
            operation: Effect.Effect<unknown, unknown>) => Effect.suspend(() => {
            admit = check;
            return operation;
          }) }),
          generate: (request: Generation) => Effect.gen(function* () {
            yield* Effect.sync(() => live.prepare?.());
            if (!live.refuse) {
              if (original.revision !== revision) return yield* new FeatureGenerationError({ code: 'stale', retryable: false });
              yield* admit;
            }
            calls.push(request);
            return yield* live.generate(request);
          }),
        })),
      );
      const plan = (yield* task$ as Effect.Effect<unknown, { reason: string }>) as Plan;
      if (original.revision === revision && !live.interruptSettlement) {
        for (const write of decodePlan(plan).projectWrites ?? []) {
          assert.equal(write.collectionId, decisionReviewReceiptCollection.localId);
          assert.equal(write.expectedRevision, receiptRevision);
          const expected = found(write.expectedRecord);
          assert.equal(expected.schemaVersion, decisionReviewReceiptCollection.schemaVersion);
          assert.deepEqual(expected.value, receipts.get(expected.key));
          assert.deepEqual(write.changes, [{
            type: 'put', key: expected.key,
            value: withoutAnswer(expected.value as Parameters<typeof withoutAnswer>[0],
              { attempt: job.payload.key, outcome: 'completed' }),
          }]);
          keep(expected.key, (found(write.changes[0]) as Change).value);
          receiptRevision++;
        }
        commit(plan);
      }
      return plan;
    }),
    read: (target: object = binding, ownedScope: Scope = scope): Effect.Effect<Reply, unknown> => {
      let snapshots = 0;
      return provide(modelReviewReader.handle(decodeRead(target)).pipe(
        Effect.provideService(FeatureInvocation, partial<typeof FeatureInvocation.Service>({
          scope: ownedScope, readDomainSnapshot: () => Effect.sync(() => {
            if (++snapshots === 2) live.onFinalSnapshot?.();
            return snapshot(ownedScope);
          }), queryProjectWorker,
        })),
      ), ownedScope).pipe(Effect.map(reply => decodeResponse(reply) as Reply));
    },
  };
}

type Host = ReturnType<typeof fixture>;

test('only one exact selection enters the request, read or job', () => {
  assert.deepEqual(decodeRequest(input), input);
  for (const invalid of [
    { note: 'caller content' }, { threadId: 'other' }, { decisionRevision: 0 }, { feedbackRevision: 0 },
    { modelSelection: { ...modelSelection, options: {} } },
    { modelSelection: { ...modelSelection, model: 'x'.repeat(257) } },
    { path: '../outside.ts' }, { digest: 'forged' },
  ]) assert.throws(() => decodeRequest({ ...input, ...invalid }));
  assert.throws(() => decodeRead({ ...binding, projectId: 'other' }));
  assert.throws(() => decodePayload({ key: 'job-1', note: 'caller content' }));
});

test('both commands accept a 256-character provider model and reject a longer one', () => {
  const decodeSummary = Schema.decodeUnknownSync(setProjectSummaries.input);
  for (const length of [256, 257]) {
    const selected = { ...modelSelection, model: 'm'.repeat(length), source: 'provider' };
    const review = () => decodeRequest({ ...binding, modelSelection: selected });
    const { source: _source, ...choice } = { ...selected, revision: 'r1' };
    const summary = () => decodeSummary({ enabled: true, modelSelection: choice, hourlyLimit: 20 });
    if (length === 256) {
      assert.deepEqual(review().modelSelection, selected);
      const result = summary();
      assert.ok(result.enabled);
      assert.deepEqual(result.modelSelection, choice);
    } else {
      assert.throws(review);
      assert.throws(summary);
    }
  }
});

test('a queued provider review cannot become an HTTP request on downgrade', () =>
  Effect.runPromise(Effect.gen(function* () {
    const host = fixture();
    const providerSelection = { ...modelSelection, source: 'provider' };
    const command = { ...binding, modelSelection: providerSelection };
    const accepted = yield* host.request({ command });
    assert.deepEqual(accepted.state.providerSelection, providerSelection);
    assert.equal(Object.hasOwn(accepted.state, 'modelSelection'), false);
    assert.equal(yield* host.request({ command }).pipe(Effect.flip), 'pending');
    assert.equal((yield* host.run(accepted.jobs[0])).state.state, 'unavailable');
    assert.equal(host.calls.length, 0);
  })));

test('collection conflicts around review dispatch preserve the known outcome without resending', () =>
  Effect.runPromise(Effect.gen(function* () {
    const host = fixture();
    // The host and the extracted SDK load separate copies of the error class.
    host.live.conflict = { _tag: 'FeatureProjectStorageError', reason: 'conflict' };
    const contend = new Set(['dispatched', 'completed']);
    host.live.competingReceiptWrite = outcome => contend.delete(outcome);
    const { jobs: [job] } = yield* host.request();
    yield* host.run(job);
    assert.deepEqual([...contend], []);
    assert.equal(host.calls.length, 1);
    assert.deepEqual(yield* host.read(), { state: 'ready', ...recommendation });
    yield* host.run(job);
    assert.equal(host.calls.length, 1);
  })));

test('a review whose answer keeps losing the store revision stays uncertain and is not sent again', () =>
  Effect.runPromise(Effect.gen(function* () {
    const host = fixture();
    host.live.conflict = { _tag: 'FeatureProjectStorageError', reason: 'conflict' };
    host.live.competingReceiptWrite = outcome => outcome === 'completed';
    // The task ends before T3 accepts its result, so the same request is claimed again.
    host.live.interruptSettlement = true;
    const { jobs: [job] } = yield* host.request();
    yield* host.run(job);
    assert.equal(host.calls.length, 1);
    host.live.competingReceiptWrite = undefined;
    host.live.interruptSettlement = false;
    yield* host.run(job);
    assert.equal(host.calls.length, 1);
    assert.deepEqual(yield* host.read(), { state: 'uncertain', attempt: job.key });
    assert.equal(yield* host.request().pipe(Effect.flip), 'conflict');
  })));

test('an explicit request generates once in isolation and returns only a recommendation', () =>
  Effect.runPromise(Effect.gen(function* () {
    const host = fixture();
    assert.deepEqual(yield* host.read(), { state: 'empty' });
    const accepted = yield* host.request();
    assert.deepEqual(accepted.result, { state: 'pending' });
    assert.equal(accepted.jobs.length, 1);
    assert.deepEqual(accepted.jobs[0].payload, { key: accepted.state.key, receipt: receiptKey(binding) });
    assert.ok(!JSON.stringify(accepted).includes(note));
    assert.deepEqual(yield* host.read(), { state: 'pending' });
    assert.equal(yield* host.request().pipe(Effect.flip), 'pending');
    assert.equal(host.calls.length, 0);

    const { state, projectWrites, intents, jobs } = yield* host.run(accepted.jobs[0]);
    assert.equal(state.state, 'ready');
    assert.equal(projectWrites?.length, 1);
    assert.equal(projectWrites?.[0]?.mutationId, 'settle-review');
    assert.deepEqual([...host.receipts.values()], [{ attempt: accepted.jobs[0].key, outcome: 'completed' }]);
    assert.deepEqual(intents, []);
    assert.deepEqual(jobs, []);
    const generation = found(host.calls[0]);
    assert.deepEqual(generation.modelSelection, modelSelection);
    assert.deepEqual(generation.policy, { history: 'isolated', tools: 'none', workspace: 'none', userInstructions: 'none' });
    assert.equal(generation.workspaceFiles, undefined);
    assert.equal(generation.maxOutputTokens, 512);
    assert.ok(generation.timeoutMs <= 15_000);
    assert.deepEqual(JSON.parse(found(generation.prompt.split('\n').at(-1))), { decision: note });
    assert.ok(!generation.prompt.includes(path));
    assert.deepEqual(yield* host.read(), { state: 'ready', ...recommendation });

    yield* host.run(accepted.jobs[0]);
    assert.equal(host.calls.length, 1);
    assert.deepEqual(yield* host.read({ ...binding, decisionRevision: 5 }), { state: 'empty' });
    assert.deepEqual(yield* host.read(binding, { ...scope, threadId: 'foreign' }), { state: 'stale' });
  })));

test('request and dispatch require a current unhelpful decision and its admitted checkout', () =>
  Effect.runPromise(Effect.gen(function* () {
    for (const changes of [
      { verdict: 'helpful', feedbackRevision: 9 }, { digest: 'd'.repeat(64) },
      { worktree: 'e'.repeat(64) }, { exists: false },
    ]) {
      const host = fixture();
      const { jobs: [job] } = yield* host.request();
      Object.assign(host.live, changes);
      assert.equal(yield* host.validate().pipe(Effect.flip), 'conflict');
      yield* host.run(job);
      assert.deepEqual(yield* host.read(), { state: 'stale' });
      assert.deepEqual(host.calls, []);
    }
    const host = fixture();
    assert.equal(yield* host.validate(input, { readProjectRecord: undefined }).pipe(Effect.flip), 'unavailable');
    const { jobs: [job] } = yield* host.request();
    host.live.archived = true;
    yield* host.run(job);
    assert.deepEqual(yield* host.read(), { state: 'stale' });
    assert.deepEqual(host.calls, []);
  })));

test('stop hides pending work and changes during generation suppress publication', () =>
  Effect.runPromise(Effect.gen(function* () {
    const stopped = fixture();
    const { jobs: [job] } = yield* stopped.request();
    assert.deepEqual(Result.getOrThrow(stopped.cancel()).intents, [{ type: 'work.cancel', key: job.key }]);
    yield* stopped.run(job);
    assert.deepEqual(stopped.calls, []);
    assert.deepEqual(yield* stopped.read(), { state: 'cancelled', beforeDispatch: true });

    const mutations: [mutate: (host: Host) => unknown, expected: string][] = [
      [host => host.cancel(), 'uncertain'],
      [host => Object.assign(host.live, { verdict: 'helpful', feedbackRevision: 9 }), 'stale'],
      [host => { host.live.digest = 'd'.repeat(64); }, 'stale'],
    ];
    for (const [mutate, expected] of mutations) {
      const host = fixture();
      const { jobs: [next] } = yield* host.request();
      host.live.generate = () => Effect.sync(() => { mutate(host); return recommendation; });
      yield* host.run(next);
      assert.equal(host.calls.length, 1);
      assert.equal((yield* host.read()).state, expected);
    }
  })));

test('a lost generation response requires confirmation tied to that review attempt', () =>
  Effect.runPromise(Effect.gen(function* () {
    const host = fixture();
    const { jobs: [job] } = yield* host.request();
    host.live.generate = () => Effect.fail(new FeatureGenerationError({ code: 'provider', retryable: true }));
    yield* host.run(job);
    const uncertain = yield* host.read();
    assert.equal(uncertain.state, 'uncertain');
    assert.equal(typeof uncertain.attempt, 'string');
    assert.equal(yield* host.request().pipe(Effect.flip), 'conflict');
    assert.equal(yield* host.request({ command: { ...input, confirmUncertainAttempt: 'different-attempt' } })
      .pipe(Effect.flip), 'conflict');
    assert.equal(host.calls.length, 1);
    host.live.generate = () => Effect.succeed(recommendation);
    const { jobs: [again] } = yield* host.request({ command: { ...input, confirmUncertainAttempt: uncertain.attempt } });
    yield* host.run(again);
    assert.deepEqual(yield* host.read(), { state: 'ready', ...recommendation });
    yield* host.run(job);
    assert.equal(host.calls.length, 2);
  })));

test('a T3 refusal names its reason, holds no attempt and allows a new request', () =>
  Effect.runPromise(Effect.gen(function* () {
    for (const [code, reason] of [['background-off', 'background-off'], ['daily-limit', 'daily-limit'], ['a-future-code', 'not-started']]) {
      const host = fixture();
      const { jobs: [refused] } = yield* host.request();
      host.live.refuse = true;
      host.live.generate = () => Effect.fail(refusal(code));
      yield* host.run(refused);
      assert.deepEqual(yield* host.read(), { state: 'refused', reason });
      assert.equal(host.receipts.size, 0);
      host.live.refuse = false;
      host.live.generate = () => Effect.succeed(recommendation);
      const { jobs: [allowed] } = yield* host.request();
      yield* host.run(allowed);
      assert.deepEqual(yield* host.read(), { state: 'ready', ...recommendation });
    }
  })));

test('unsupported, malformed and abandoned generations settle without retries', () =>
  Effect.runPromise(Effect.gen(function* () {
    const failures: [generate: () => Effect.Effect<unknown, unknown>, expected: string][] = [
      [() => Effect.fail(new FeatureGenerationError({ code: 'unsupported', retryable: false })), 'unavailable'],
      [() => Effect.succeed({ ...recommendation, tool: 'perform-an-action' }), 'no-recommendation'],
      [() => Effect.succeed({ ...recommendation, explanation: 'a'.repeat(361) }), 'no-recommendation'],
    ];
    for (const [generate, expected] of failures) {
      const host = fixture();
      const { jobs: [job] } = yield* host.request();
      host.live.generate = generate;
      host.live.refuse = expected === 'unavailable';
      yield* host.run(job);
      assert.deepEqual(yield* host.read(), { state: expected });
      yield* host.run(job);
      assert.equal(host.calls.length, 1);
    }
    for (const context of [{ claim: { scope, attempt: 2 } }, { queryProjectWorker: undefined }]) {
      const host = fixture();
      const { jobs: [job] } = yield* host.request();
      yield* host.run(job, context);
      assert.deepEqual(yield* host.read(), { state: 'unavailable' });
      assert.deepEqual(host.calls, []);
    }
    const host = fixture();
    const { jobs: [expired] } = yield* host.request({ logicalTime: '2000-01-01T00:00:00Z' });
    assert.deepEqual(yield* host.read(), { state: 'unavailable' });
    yield* host.run(expired);
    assert.deepEqual(host.calls, []);
  })));

for (const boundary of ['onReceiptRead', 'onReceiptCommit', 'prepare'] as const) {
  test('a review expiring during ' + boundary + ' cannot dispatch or leave uncertainty', () =>
    Effect.runPromise(Effect.gen(function* () {
      const host = fixture();
      const { jobs: [job] } = yield* host.request();
      let offset = 0;
      const original = yield* Clock.Clock;
      const clock = Object.create(original, {
        currentTimeMillis: { value: Effect.map(original.currentTimeMillis, now => now + offset) },
        currentTimeMillisUnsafe: { value: () => original.currentTimeMillisUnsafe() + offset },
      });
      host.live[boundary] = () => { offset = 61_000; };
      yield* host.run(job).pipe(Effect.provideService(Clock.Clock, clock));
      assert.equal(offset, 61_000);
      assert.deepEqual(host.calls, []);
      assert.deepEqual(yield* host.read(), { state: 'unavailable' });
    })));
}

test('a result is withheld when a verdict changes during a subsequent read', () =>
  Effect.runPromise(Effect.gen(function* () {
    const host = fixture();
    const { jobs: [job] } = yield* host.request();
    assert.deepEqual(host.cancel({ ...binding, decisionRevision: 5 }), Result.fail('not-current'));
    host.live.generate = () => Effect.sync(() => {
      host.live.threadRevision = 'advanced-revision';
      return recommendation;
    });
    yield* host.run(job);
    assert.deepEqual(yield* host.read(), { state: 'ready', ...recommendation });
    host.live.checkoutBinding = 'd'.repeat(64);
    assert.deepEqual(yield* host.read(), { state: 'stale' });
    host.live.checkoutBinding = 'c'.repeat(64);
    host.live.onQuery = () => Object.assign(host.live, { verdict: null, feedbackRevision: 9 });
    assert.deepEqual(yield* host.read(), { state: 'stale' });
    assert.equal(host.calls.length, 1);
  })));

for (const boundary of ['onReceiptRead', 'onReceiptCommit', 'prepare'] as const) {
  test('withdrawal during ' + boundary + ' prevents sending the saved note', () =>
    Effect.runPromise(Effect.gen(function* () {
      for (const change of [{ exists: false }, { archived: true }, { verdict: null, feedbackRevision: 9 },
        { digest: 'f'.repeat(64) }]) {
        const host = fixture();
        const { jobs: [job] } = yield* host.request();
        host.live[boundary] = () => Object.assign(host.live, change);
        yield* host.run(job);
        assert.equal(host.calls.length, 0);
        assert.deepEqual(yield* host.read(), { state: 'stale' });
        yield* host.run(job);
        assert.equal(host.calls.length, 0);
      }
    })));
}

test('a retracted decision cannot return a saved recommendation during the final domain read', () =>
  Effect.runPromise(Effect.gen(function* () {
    const host = fixture();
    const { jobs: [job] } = yield* host.request();
    yield* host.run(job);
    assert.deepEqual(yield* host.read(), { state: 'ready', ...recommendation });
    host.live.onFinalSnapshot = () => { host.live.exists = false; };
    assert.deepEqual(yield* host.read(), { state: 'stale' });
    assert.deepEqual(yield* host.read(), { state: 'stale' });
    assert.equal(host.calls.length, 1);
  })));

test('a complete echo of the note cannot persist in generated advice', () =>
  Effect.runPromise(Effect.gen(function* () {
    const host = fixture();
    const { jobs: [job] } = yield* host.request();
    host.live.generate = () => Effect.succeed({ ...recommendation, explanation: 'Reason: ' + note });
    const plan = yield* host.run(job);
    assert.equal(JSON.stringify(plan).includes(note), false);
    assert.deepEqual(yield* host.read(), { state: 'no-recommendation' });
    yield* host.run(job);
    assert.equal(host.calls.length, 1);
  })));

test('a review sends the saved note and keeps the answer as written', () =>
  Effect.runPromise(Effect.gen(function* () {
    const app = fixture();
    app.live.note = 'Use password=482913 for the adapter.';
    app.live.generate = () => Effect.succeed({ ...recommendation, explanation: 'Remove password=482913 first.' });
    const plan = yield* app.request();
    yield* app.run(plan.jobs[0]);
    const answer = yield* app.read();
    assert.deepEqual([answer.state, answer.explanation], ['ready', 'Remove password=482913 first.']);
    assert.ok(found(app.calls[0]).prompt.includes(found(app.live.note)));
  })));

test('an expired request can be cleared before or after the queue drains without replay', () =>
  Effect.runPromise(Effect.gen(function* () {
    for (const drained of [false, true]) {
      const host = fixture();
      const { jobs: [expired] } = yield* host.request({ logicalTime: '2000-01-01T00:00:00Z' });
      if (drained) yield* host.run(expired);
      assert.deepEqual(yield* host.read(), { state: 'unavailable' });
      assert.deepEqual(Result.getOrThrow(host.cancel()).result, { state: 'cancelled' });
      assert.equal((yield* host.read()).state, 'cancelled');
      yield* host.run(expired);
      assert.equal(host.calls.length, 0);
      const { jobs: [fresh] } = yield* host.request();
      yield* host.run(fresh);
      assert.equal(host.calls.length, 1);
      assert.deepEqual(yield* host.read(), { state: 'ready', ...recommendation });
      assert.deepEqual(host.cancel(), Result.fail('not-current'));
    }
  })));

test('a reset review cannot invite another request against a retracted note', () =>
  Effect.runPromise(Effect.gen(function* () {
    const host = fixture();
    assert.deepEqual(yield* host.read(), { state: 'empty' });
    host.live.exists = false;
    assert.deepEqual(yield* host.read(), { state: 'stale' });
    assert.equal(yield* host.request().pipe(Effect.flip), 'conflict');
    assert.equal(host.calls.length, 0);
  })));

test('a review publication conflict reuses only the validated answer for the same pending request', () =>
  Effect.runPromise(Effect.gen(function* () {
    for (const change of ['none', 'retracted', 'replaced', 'expired']) {
      const host = fixture();
      const { jobs: [job] } = yield* host.request();
      host.live.interruptSettlement = true;
      yield* host.run(job);
      assert.deepEqual(yield* host.read(), { state: 'pending' });
      const [saved] = host.receipts.values();
      assert.deepEqual((found(saved).checkpoint as { output: unknown }).output, recommendation);
      assert.ok(!JSON.stringify(saved).includes(note));
      host.live.interruptSettlement = false;
      host.live.unsupportedHost = true;
      if (change === 'retracted') host.live.exists = false;
      if (change === 'replaced') host.live.checkoutBinding = 'e'.repeat(64);
      const original = yield* Clock.Clock;
      const clock = change !== 'expired' ? original : Object.create(original, {
        currentTimeMillis: { value: Effect.map(original.currentTimeMillis, now => now + 61_000) },
      });
      yield* host.run(job, { claim: { scope, attempt: 2 } }).pipe(Effect.provideService(Clock.Clock, clock));
      assert.deepEqual([...host.receipts.values()], [{ attempt: job.key, outcome: 'completed' }]);
      assert.equal(host.calls.length, 1);
      assert.deepEqual(yield* host.read(), change === 'none' ? { state: 'ready', ...recommendation }
        : { state: change === 'expired' ? 'no-recommendation' : 'stale' });
    }
  })));

test('a lost checkpoint reply lets T3 recover the saved review without sending again', () =>
  Effect.runPromise(Effect.gen(function* () {
    const host = fixture();
    host.live.loseReceiptReply = receipt => receipt.checkpoint !== undefined;
    const { jobs: [job] } = yield* host.request();
    const failure = yield* host.run(job).pipe(Effect.result);
    assert.ok(Result.isFailure(failure), 'leave the claim eligible to recover the checkpoint');
    assert.equal(failure.failure.reason, 'storage');
    assert.deepEqual(yield* host.read(), { state: 'pending' });
    assert.equal(host.calls.length, 1);

    yield* host.run(job, { claim: { scope, attempt: 2 } });
    assert.deepEqual(yield* host.read(), { state: 'ready', ...recommendation });
    assert.deepEqual([...host.receipts.values()], [{ attempt: job.key, outcome: 'completed' }]);
    assert.equal(host.calls.length, 1);
  })));

test('Stop after a lost checkpoint reply clears only that attempt\'s saved answer without sending', () =>
  Effect.runPromise(Effect.gen(function* () {
    const host = fixture();
    host.live.loseReceiptReply = receipt => receipt.checkpoint !== undefined;
    const { jobs: [job] } = yield* host.request();
    assert.ok(Result.isFailure(yield* host.run(job).pipe(Effect.result)));
    host.live.loseReceiptReply = undefined;
    const { intents, jobs: [settlement] } = Result.getOrThrow(host.cancel());
    assert.deepEqual(intents, [{ type: 'work.cancel', key: job.key }]);
    assert.notEqual(settlement.key, job.key, 'the cancelled task stays cancelled');
    const [stoppedRecord] = host.receipts.keys();
    assert.deepEqual(settlement.payload, { key: job.key, receipt: stoppedRecord });
    host.live.generate = () => Effect.die('Stop cannot send the note again');
    yield* host.run(settlement);
    assert.deepEqual([...host.receipts.values()], [{ attempt: job.key, outcome: 'completed' }]);
    assert.ok(!JSON.stringify([...host.receipts.values()]).includes(recommendation.explanation));
    assert.deepEqual(yield* host.read(), { state: 'no-recommendation' });
    assert.equal(host.calls.length, 1);

    // A request for another decision in the thread can replace the stopped state before settlement runs.
    const newer = fixture();
    newer.live.loseReceiptReply = receipt => receipt.checkpoint !== undefined;
    const { state: pendingStopped, jobs: [stopped] } = yield* newer.request();
    assert.ok(Result.isFailure(yield* newer.run(stopped).pipe(Effect.result)));
    newer.live.loseReceiptReply = undefined;
    const { jobs: [pendingCleanup] } = Result.getOrThrow(newer.cancel());
    const [stoppedKey] = newer.receipts.keys();
    const pendingOther = { ...pendingStopped, key: 'job-other',
      binding: { ...pendingStopped.binding, decisionRevision: pendingStopped.binding.decisionRevision + 1 } };
    newer.live.generate = () => Effect.die('Settlement cannot send either note');
    const settled = yield* newer.run(pendingCleanup, {
      snapshot: { pluginId: 'tracedecay/workspace', domainId: decisionReviewDomain.localId, scope,
        stateVersion: 1, revision: -1, state: pendingOther, relations: [] },
    });
    assert.deepEqual(settled.state, pendingOther, 'the newer request keeps its state');
    assert.deepEqual(settled.projectWrites?.map(({ expectedRecord, changes }) => [found(expectedRecord).key, found(changes[0]).value.attempt, found(changes[0]).value.checkpoint]),
      [[stoppedKey, stopped.key, undefined]]);
    assert.equal(newer.calls.length, 1);

    // The settlement job never replaces a receipt that now belongs to another attempt.
    const later = fixture();
    later.live.loseReceiptReply = receipt => receipt.checkpoint !== undefined;
    const { jobs: [first] } = yield* later.request();
    assert.ok(Result.isFailure(yield* later.run(first).pipe(Effect.result)));
    later.live.loseReceiptReply = undefined;
    const { jobs: [cleanup] } = Result.getOrThrow(later.cancel());
    const [entry] = later.receipts;
    const [recordKey, saved] = found(entry);
    const other = { ...saved, attempt: 'later-attempt' };
    later.receipts.set(recordKey, other);
    assert.equal((yield* later.run(cleanup)).projectWrites, undefined);
    assert.deepEqual([...later.receipts.values()], [other]);
    assert.equal(later.calls.length, 1);
  })));

test('a request that replaces a pending review clears only the replaced attempt\'s saved answer first', () =>
  Effect.runPromise(Effect.gen(function* () {
    // Another decision in the thread uses another receipt, so its job cannot settle this one.
    const other = fixture();
    other.live.loseReceiptReply = receipt => receipt.checkpoint !== undefined;
    const { jobs: [first] } = yield* other.request();
    assert.ok(Result.isFailure(yield* other.run(first).pipe(Effect.result)));
    other.live.loseReceiptReply = undefined;
    const [firstRecord] = other.receipts.keys();
    const command = { ...input, decisionRevision: binding.decisionRevision + 1 };
    const replaced = yield* other.request({ command, otherDecision: true });
    assert.deepEqual(replaced.intents, [{ type: 'work.cancel', key: first.key }]);
    const [settlement, next] = replaced.jobs;
    assert.equal(replaced.jobs.length, 2);
    assert.deepEqual(settlement.payload, { key: first.key, receipt: firstRecord });
    assert.deepEqual(next.payload, { key: replaced.state.key, receipt: receiptKey(command) });
    assert.notEqual(next.payload.receipt, firstRecord);
    assert.ok(![first.key, next.key].includes(settlement.key), 'the cancelled task stays cancelled');
    assert.deepEqual(new Set(replaced.jobs.map(job => job.serializationKey)), new Set(['decision-review']));
    other.live.generate = () => Effect.die('Settlement cannot send either note');
    const settled = yield* other.run(settlement);
    assert.deepEqual(settled.state, replaced.state, 'the newer request keeps its state');
    assert.deepEqual([...other.receipts], [[firstRecord, { attempt: first.key, outcome: 'completed' }]]);
    assert.ok(!JSON.stringify([...other.receipts.values()]).includes(recommendation.explanation));
    assert.equal(other.calls.length, 1);

    // The same decision after expiry shares the receipt. Settlement runs before the new reservation.
    const host = fixture();
    host.live.loseReceiptReply = receipt => receipt.checkpoint !== undefined;
    const { jobs: [expired] } = yield* host.request();
    assert.ok(Result.isFailure(yield* host.run(expired).pipe(Effect.result)));
    host.live.loseReceiptReply = undefined;
    const [entry] = host.receipts;
    const [recordKey] = found(entry);
    const later = new Date(Date.now() + 61_000).toISOString();
    const renewed = yield* host.request({ logicalTime: later });
    const [cleanup, fresh] = renewed.jobs;
    assert.equal(renewed.jobs.length, 2);
    assert.deepEqual(cleanup.payload, { key: expired.key, receipt: recordKey });
    assert.deepEqual(fresh.payload, { key: renewed.state.key, receipt: recordKey });
    yield* host.run(cleanup);
    assert.deepEqual([...host.receipts.values()], [{ attempt: expired.key, outcome: 'completed' }]);
    assert.equal(host.calls.length, 1);
    yield* host.run(fresh);
    assert.deepEqual([...host.receipts.values()], [{ attempt: fresh.key, outcome: 'completed' }]);
    assert.deepEqual(yield* host.read(), { state: 'ready', ...recommendation });
    assert.equal(host.calls.length, 2, 'the new request sends once');
    // A late settlement never replaces the newer attempt's receipt.
    assert.equal((yield* host.run(cleanup)).projectWrites, undefined);
    assert.deepEqual([...host.receipts.values()], [{ attempt: fresh.key, outcome: 'completed' }]);
    assert.equal(host.calls.length, 2);
  })));

test('a review task whose request a retraction reset clears only its own saved answer', () =>
  Effect.runPromise(Effect.gen(function* () {
    const host = fixture();
    host.live.loseReceiptReply = receipt => receipt.checkpoint !== undefined;
    const { jobs: [job] } = yield* host.request();
    assert.ok(Result.isFailure(yield* host.run(job).pipe(Effect.result)));
    host.live.loseReceiptReply = undefined;
    host.live.exists = false;
    host.live.generate = () => Effect.die('A reset review cannot send');
    // T3 resets the request on retraction and leaves the task to run again.
    const retry = { claim: { scope, attempt: 2 }, snapshot: { pluginId: 'tracedecay/workspace',
      domainId: decisionReviewDomain.localId, scope, stateVersion: 1, revision: -1, state: domain.initialState, relations: [] } };
    const [entry] = host.receipts;
    const [recordKey, saved] = found(entry);
    const other = { ...saved, attempt: 'later-attempt' };
    host.receipts.set(recordKey, other);
    assert.equal((yield* host.run(job, retry)).projectWrites, undefined, 'another attempt keeps its answer');
    assert.deepEqual([...host.receipts.values()], [other]);
    host.receipts.set(recordKey, saved);
    const settled = yield* host.run(job, retry);
    assert.deepEqual(settled.state, domain.initialState);
    assert.deepEqual([...host.receipts.values()], [{ attempt: job.key, outcome: 'completed' }]);
    assert.equal(host.calls.length, 1);
  })));

test('a refused retry retains the original unacknowledged attempt and requires its exact confirmation', () =>
  Effect.runPromise(Effect.gen(function* () {
    const host = fixture();
    const { jobs: [first] } = yield* host.request();
    host.live.generate = () => Effect.fail(new FeatureGenerationError({ code: 'provider', retryable: true }));
    yield* host.run(first);
    const { jobs: [retry] } = yield* host.request({ command: { ...input, confirmUncertainAttempt: first.key } });
    host.live.prepare = () => { host.live.digest = 'e'.repeat(64); };
    yield* host.run(retry);
    host.live.digest = digest;
    assert.deepEqual(yield* host.read(), { state: 'uncertain', attempt: first.key });
    assert.equal(yield* host.request().pipe(Effect.flip), 'conflict');
    assert.equal(host.calls.length, 1);
  })));

test('a malformed vote or receipt stops a review request', () =>
  Effect.runPromise(Effect.gen(function* () {
    const host = fixture();
    host.live.verdict = 7;
    assert.equal(yield* host.validate().pipe(Effect.flip), 'unavailable');
    host.live.verdict = 'unhelpful';
    host.receipts.set(receiptKey(binding), { attempt: 'earlier', outcome: 'completed', checkpoint: 'damaged' });
    assert.equal(yield* host.validate().pipe(Effect.flip), 'unavailable');
  })));

test('a new review pads over an answer an earlier attempt left', () =>
  Effect.runPromise(Effect.gen(function* () {
    const host = fixture();
    host.receipts.set(receiptKey(binding), { attempt: 'earlier', outcome: 'completed',
      checkpoint: { binding: digest, output: recommendation } });
    const { jobs: [job] } = yield* host.request();
    // The fixture's writer checks the stored length whenever an answer is replaced.
    yield* host.run(job);
    assert.equal(host.calls.length, 1);
    assert.deepEqual(yield* host.read(), { state: 'ready', ...recommendation });
  })));

test('a host without a transport admission hook cannot receive a review note', () =>
  Effect.runPromise(Effect.gen(function* () {
    const host = fixture();
    host.live.unsupportedHost = true;
    const { jobs: [job] } = yield* host.request();
    yield* host.run(job);
    assert.deepEqual(yield* host.read(), { state: 'unavailable' });
    assert.equal(host.calls.length, 0);
    assert.equal(host.receipts.size, 0);
  })));

test.skipIf(!process.env.T3_ROOT)('the host preserves v1 review receipts and fences old readers after a v2 checkpoint',
  { timeout: 60_000 }, async t => {
    const { bind, runHost, Storage } = await generationStorage(t, 'tracedecay', scope, '2026-12-01T00:00:00Z');
    const { localId } = decisionReviewReceiptCollection;
    const legacy = {
      declaration: { localId, schemaVersion: 1, minimumReaderVersion: 1, migrations: [] },
      schema: Schema.Struct({ attempt: Schema.String, outcome: Schema.Literals(['completed', 'dispatched', 'not-dispatched']) }),
      migrations: [],
    };
    const outcomes = ['dispatched', 'not-dispatched', 'completed'];
    const receipts = outcomes.map(outcome => ({ type: 'put', key: outcome, value: { attempt: 'old-' + outcome, outcome } }));
    const checkpoint = { attempt: 'new', outcome: 'completed', checkpoint: { binding: digest, output: recommendation } };
    await runHost(Effect.gen(function* () {
      const old = bind(yield* Storage.FeatureProjectStorageStore, legacy);
      yield* old.writer.commit(localId, { mutationId: 'old-review', expectedRevision: 0, changes: receipts });
    }));
    await runHost(Effect.gen(function* () {
      const store = yield* Storage.FeatureProjectStorageStore;
      const current = bind(store, decisionReviewReceiptStorage);
      for (const { key, value } of receipts) {
        assert.deepEqual((yield* current.reader.read(localId, key)).record, { key, schemaVersion: 2, value });
      }
      assert.equal((yield* bind(store, legacy).reader.read(localId, 'dispatched')).record.schemaVersion, 1);
      yield* current.writer.commit(localId, { mutationId: 'saved-answer', expectedRevision: 1,
        changes: [{ type: 'put', key: 'new', value: checkpoint }] });
    }));
    await runHost(Effect.gen(function* () {
      const store = yield* Storage.FeatureProjectStorageStore;
      const old = bind(store, legacy);
      for (const operation of [
        old.reader.read(localId, 'new'), old.reader.list(localId, {}),
        old.writer.commit(localId, { mutationId: 'old-delete', expectedRevision: 2, changes: [{ type: 'delete', key: 'new' }] }),
      ]) assert.equal((yield* operation.pipe(Effect.flip)).reason, 'incompatible');
      const { reader } = bind(store, decisionReviewReceiptStorage);
      assert.deepEqual((yield* reader.read(localId, 'new')).record.value, checkpoint);
      assert.deepEqual((yield* reader.read(localId, 'dispatched')).record.value, found(receipts[0]).value);
    }));
  });
