import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from '@rstest/core';
import { ThreadId } from '@t3tools/contracts';
import { pathToFileURL } from 'node:url';
import * as Effect from 'effect/Effect';
import type * as Layer from 'effect/Layer';
import * as SecureRandom from 'effect/crypto/SecureRandom';
import { fixtureHost, serverImports } from '../fixtureHost.mjs';
import { readThread } from '../../src/evidence.ts';

type Item = { type: string; input?: unknown; nodeId: string };
type TranscriptEntry = { type: string; label?: string; afterMs?: number; frame: { kind?: string; params: { sessionId?: string | undefined } } };
type Step = { type: string; command: { type: string; threadId: string } };
type Transcript = { entries: TranscriptEntry[] };
type Events = { type: string }[];
type Replayed = {
  projections: Map<string, { turnItems: Item[]; nodes: { id: string; kind: string }[]; thread: { projectId: string } }>;
  domainEvents: Events;
};
type Provider = { driver: string; transcriptFile: string; modelSelection: { model: string }; runtimePolicyOverride: object };
type ReplayTestkit = {
  findReplayFixture(name: string): { providers: Provider[]; buildInput(): { workspaceFiles: unknown } };
  readReplayFixtureTranscript(file: string): Effect.Effect<Transcript>;
  runOrchestratorV2ProviderReplayScenario(scenario: object, harness: unknown): Effect.Effect<Replayed>;
  materializeReplayTranscriptRuntimeInstructions(transcript: Transcript, options: object): Transcript;
  materializeFixtureInput(input: object): Effect.Effect<{ steps: Step[]; commands: unknown; projectionThreadIds: unknown }>;
  provideDeterministicTestRuntime<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
};
type Actor = { tools?: readonly { kind: string; status: string }[] };

const t3 = process.env.T3_ROOT;
const pkg = (name: string) => import(pathToFileURL(resolve(t3 ?? '', 'packages', name)).href);

async function replayLaunchedCommand() {
  const { load, testkit } = serverImports();
  const { findReplayFixture, readReplayFixtureTranscript }: ReplayTestkit = await testkit('ProviderReplayFixtures');
  const { runOrchestratorV2ProviderReplayScenario }: ReplayTestkit = await testkit('ProviderReplayHarness');
  const { materializeReplayTranscriptRuntimeInstructions }: ReplayTestkit = await testkit('ReplayRuntimeInstructions');
  const { materializeFixtureInput }: ReplayTestkit = await testkit('fixtures/shared');
  const { provideDeterministicTestRuntime }: ReplayTestkit = await testkit('DeterministicRuntime');
  const { checkpointWorkspace }: { checkpointWorkspace(name: string, files: unknown): Effect.Effect<string> } =
    await pkg('provider-testing/src/replayWorkspace.ts');
  const IdAllocator: { layer: Layer.Layer<never> } = await pkg('provider-core/src/server/IdAllocator.ts');
  const kit = await load('orchestration-v2/Adapters/AcpRegistryAdapter.testkit');
  const harness: { decodeTranscript(transcript: Transcript): Effect.Effect<Transcript> } = kit.AcpRegistryOrchestratorReplayHarness;
  const fixture = findReplayFixture('simple');
  const driver = fixture.providers.find(item => item.driver === 'acpRegistry');
  assert.ok(driver);
  const dev = readFileSync(resolve(t3 ?? '', 'apps/server/scripts/dev-replay/command_output_transcript.ndjson'), 'utf8')
    .trim().split('\n').map((line): TranscriptEntry => JSON.parse(line)).filter(entry => entry.type === 'emit_inbound');
  return Effect.runPromise(Effect.gen(function* () {
    const recorded = yield* readReplayFixtureTranscript(driver.transcriptFile);
    const prompt = recorded.entries.findIndex((entry: TranscriptEntry) => entry.label === 'session.prompt');
    const sessionId = recorded.entries[prompt]?.frame.params.sessionId;
    const replaced = dev.map(({ afterMs, ...entry }) => entry.frame.kind === 'notification'
      ? { ...entry, frame: { ...entry.frame, params: { ...entry.frame.params, sessionId } } } : entry);
    const transcript = yield* harness.decodeTranscript(materializeReplayTranscriptRuntimeInstructions({
      ...recorded, entries: [...recorded.entries.slice(0, prompt + 1), ...replaced,
        ...recorded.entries.filter((entry: TranscriptEntry) => entry.type === 'runtime_exit')],
    }, { driver: driver.driver, model: driver.modelSelection.model }));
    const fixtureInput = fixture.buildInput();
    const workspace = yield* checkpointWorkspace('simple', fixtureInput.workspaceFiles);
    const materialized = yield* materializeFixtureInput({
      scenario: 'simple', fixtureInput, driver: driver.driver, modelSelection: driver.modelSelection,
    }).pipe(Effect.provide(IdAllocator.layer), provideDeterministicTestRuntime);
    const deferredLaunchSteps = materialized.steps.flatMap<unknown>(step => {
      if (step.type !== 'dispatch' || step.command.type !== 'message.dispatch') return [step];
      const command = { ...step.command, dispatchMode: { type: 'defer_start', workspaceStrategy: { type: 'root' } } };
      const runId = `run:thread:${encodeURIComponent(command.threadId)}:ordinal:1`;
      return [{ ...step, command }, { type: 'await_run_status', threadId: command.threadId, runId, status: 'preparing' },
        { type: 'dispatch', await: true, command: { type: 'prepared-run.release', commandId: 'release-1', threadId: command.threadId, runId } }];
    });
    return yield* runOrchestratorV2ProviderReplayScenario({
      name: 'simple/acpRegistry', transcript, commands: materialized.commands, steps: deferredLaunchSteps,
      projectionThreadIds: materialized.projectionThreadIds,
      runtimePolicyOverride: { ...driver.runtimePolicyOverride, cwd: workspace },
    }, harness).pipe(provideDeterministicTestRuntime);
  }).pipe(Effect.scoped, Effect.provide(SecureRandom.layerWebCrypto)));
}

test.skipIf(!t3)('a launched generic ACP command replay attributes its one command without unowned tool gaps',
  { timeout: 120000 }, async t => {
    const { projections, domainEvents } = await replayLaunchedCommand();
    const [first] = projections;
    assert.ok(first);
    const [threadId, projection] = first;
    assert.deepEqual(projection.turnItems.filter(item => item.type === 'command_execution')
      .map(item => [item.input === 'Preparing workspace', projection.nodes.find(node => node.id === item.nodeId)?.kind]),
      [[true, 'root_turn'], [false, 'tool_call']]);
    const { projectId } = projection.thread;
    const Evidence = await serverImports().load('plugins/FeatureEvidenceHost');
    const { run, infrastructure, Sink, createProject } = await fixtureHost(t, projectId);
    const commit = (events: Events) => Effect.flatMap(
      Sink.EventSinkV2 as Effect.Effect<{ write(input: { events: Events }): Effect.Effect<void> }>, sink => sink.write({ events }));
    await run(Effect.andThen(createProject, commit(domainEvents)), infrastructure);
    const summary = await run(Effect.gen(function* () {
      const host = yield* Evidence.FeatureEvidenceHost;
      const project = host.bindProject({ projectId, workerId: 'replay', version: '2', latestCompaction: true, isCurrent: Effect.succeed(true) });
      return yield* readThread(yield* project.thread(threadId), ThreadId.make(threadId));
    }), infrastructure);
    assert.deepEqual(summary.gaps, []);
    assert.deepEqual(summary.actors.map((actor: Actor) => actor.tools?.map(tool => [tool.kind, tool.status])), [[['command', 'completed']]]);
  });
