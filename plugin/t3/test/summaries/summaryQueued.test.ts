import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import type { RunId } from '@t3tools/contracts';
import { FeatureEvidence } from '@t3tools/plugin-api/feature-evidence';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as SecureRandom from 'effect/crypto/SecureRandom';
import { readRunSources, readSummaryRun } from '../../src/lcm/turnEvidence.ts';
import { fixtureHost, serverImports } from '../fixtureHost.mjs';
import { projectSummaryHost, scripted } from '../projectSummaryFixture.mjs';

type Projection = {
  readonly thread: { readonly projectId: string };
  readonly turnItems: readonly { readonly inputIntent?: string; readonly messageId: string; readonly text: string }[];
  readonly runs: readonly { readonly id: RunId; readonly userMessageId: string; readonly status: string }[];
};
type Replay = {
  readonly projections: Iterable<readonly [string, Projection]>;
  readonly domainEvents: readonly unknown[];
};
type Selected = Effect.Success<ReturnType<typeof readRunSources>>;

test.skipIf(!process.env.T3_ROOT)('a queued turn completed by T3 cites exactly the user message that started it',
  { timeout: 120000 }, async t => {
    const { load, testkit } = serverImports();
    const { findReplayFixture, runReplayFixture } = await testkit('ProviderReplayFixtures');
    const { AcpRegistryOrchestratorReplayHarness } = await load('orchestration-v2/Adapters/AcpRegistryAdapter.testkit');
    const fixture = findReplayFixture('queued_turn');
    const { projections, domainEvents }: Replay = await Effect.runPromise(runReplayFixture({
      fixtureName: fixture.name, buildInput: fixture.buildInput,
      driver: fixture.providers.find((provider: { readonly driver: string }) => provider.driver === 'acpRegistry'),
      harness: AcpRegistryOrchestratorReplayHarness,
    }).pipe(Effect.provide(SecureRandom.layerWebCrypto)));
    const [replayed] = projections;
    assert.ok(replayed);
    const [threadId, projection] = replayed;
    const { projectId } = projection.thread;
    const queued = projection.turnItems.find(item => item.inputIntent === 'queued_turn');
    assert.ok(queued);
    const turn = projection.runs.find(run => run.userMessageId === queued.messageId);
    assert.ok(turn);
    assert.equal(turn.status, 'completed');
    const { FeatureEvidenceHost } = await load('plugins/FeatureEvidenceHost');
    const host = await fixtureHost(t, projectId);
    const result: Selected = await host.run(Effect.gen(function* () {
      yield* host.createProject;
      yield* (yield* host.Sink.EventSinkV2).write({ events: domainEvents });
      const project = (yield* FeatureEvidenceHost).bindProject({
        projectId, workerId: 'summary', version: '2', isCurrent: Effect.succeed(true),
      });
      const evidence = yield* project.thread(threadId);
      const workspace = yield* evidence.readWorkspace;
      return yield* Effect.gen(function* () {
        const run = yield* readSummaryRun(workspace, turn.id);
        return yield* readRunSources(workspace, run);
      }).pipe(Effect.provideService(FeatureEvidence, evidence));
    }), host.infrastructure);
    assert.ok(result);
    assert.deepEqual(result.sources.filter(source => source.citation.role === 'user')
      .map(source => [source.citation.messageId, source.text]), [[turn.userMessageId, queued.text]]);
    assert.equal(result.sources.at(-1)?.citation.role, 'assistant');
  });

test.skipIf(!process.env.T3_ROOT)('revoking summary consent before dispatch leaves the hourly budget untouched',
  { timeout: 60_000 }, async t => {
    const prepared = Deferred.makeUnsafe<void>();
    const resume = Deferred.makeUnsafe<void>();
    let sends = 0;
    const app = await projectSummaryHost(t, 'queued-admission', {
      answer: request => Effect.gen(function* () {
        yield* Deferred.succeed(prepared, undefined);
        yield* Deferred.await(resume);
        yield* request.beforeDispatch;
        sends++;
        return yield* scripted()({ ...request, beforeDispatch: Effect.void });
      }),
    });
    await app.run(Effect.gen(function* () {
      yield* app.start('a');
      yield* app.on({ hourlyLimit: 1 });
      yield* app.say('a', 1);
      const worker = yield* Effect.forkChild(app.settle);
      yield* Deferred.await(prepared);
      yield* app.off;
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(worker);
      assert.equal(sends, 0);
      assert.deepEqual(app.stored().flatMap(({ value }) => 'sent' in value ? value.sent : []), []);
      yield* app.on({ hourlyLimit: 1 });
      yield* app.say('a', 2);
      yield* app.settle;
      assert.equal(sends, 1);
      assert.deepEqual(app.stored().flatMap(({ value }) =>
        'status' in value && value.status === 'published' ? [value.runId] : []), ['a-2']);
    }).pipe(Effect.timeout('20 seconds')));
  });
