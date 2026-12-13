import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import * as Effect from 'effect/Effect';
import * as SecureRandom from 'effect/crypto/SecureRandom';
import { fixtureHost, serverImports } from './fixtureHost.mjs';
import { readThread } from '../src/evidence.ts';

const t3 = process.env.T3_ROOT;
const pkg = name => import(pathToFileURL(resolve(t3, 'packages', name)));

async function replayLaunchedCommand() {
  const { load } = serverImports();
  const { findReplayFixture, readReplayFixtureTranscript } = await load('orchestration-v2/testkit/ProviderReplayFixtures');
  const { runOrchestratorV2ProviderReplayScenario, enabledInstanceSettings } = await load('orchestration-v2/testkit/ProviderReplayHarness');
  const { materializeReplayTranscriptRuntimeInstructions } = await load('orchestration-v2/testkit/ReplayRuntimeInstructions');
  const { materializeFixtureInput } = await load('orchestration-v2/testkit/fixtures/shared');
  const { provideDeterministicTestRuntime } = await load('orchestration-v2/testkit/DeterministicRuntime');
  const { checkpointWorkspace } = await pkg('provider-testing/src/replayWorkspace.ts');
  const IdAllocator = await pkg('provider-core/src/server/IdAllocator.ts');
  const kit = await load('orchestration-v2/Adapters/AcpRegistryAdapterV2.testkit');
  const harness = kit.AcpRegistryOrchestratorReplayHarness;
  const fixture = findReplayFixture('simple');
  const driver = fixture.providers.find(item => item.driver === 'acpRegistry');
  const dev = readFileSync(resolve(t3, 'apps/server/scripts/dev-replay/command_output_transcript.ndjson'), 'utf8')
    .trim().split('\n').map(line => JSON.parse(line)).filter(entry => entry.type === 'emit_inbound');
  return Effect.runPromise(Effect.gen(function* () {
    const recorded = yield* readReplayFixtureTranscript(driver.transcriptFile);
    const prompt = recorded.entries.findIndex(entry => entry.label === 'session.prompt');
    const sessionId = recorded.entries[prompt].frame.params.sessionId;
    const replaced = dev.map(({ afterMs, ...entry }) => entry.frame.kind === 'notification'
      ? { ...entry, frame: { ...entry.frame, params: { ...entry.frame.params, sessionId } } } : entry);
    const transcript = yield* harness.decodeTranscript(materializeReplayTranscriptRuntimeInstructions({
      ...recorded, entries: [...recorded.entries.slice(0, prompt + 1), ...replaced,
        ...recorded.entries.filter(entry => entry.type === 'runtime_exit')],
    }, { driver: driver.driver, model: driver.modelSelection.model }));
    const fixtureInput = fixture.buildInput();
    const workspace = yield* checkpointWorkspace('simple', fixtureInput.workspaceFiles);
    const materialized = yield* materializeFixtureInput({
      scenario: 'simple', fixtureInput, driver: driver.driver, modelSelection: driver.modelSelection,
    }).pipe(Effect.provide(IdAllocator.layer), provideDeterministicTestRuntime);
    const deferredLaunchSteps = materialized.steps.flatMap(step => {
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
    }, harness, { settings: enabledInstanceSettings(driver) }).pipe(provideDeterministicTestRuntime);
  }).pipe(Effect.scoped, Effect.provide(SecureRandom.layerWebCrypto)));
}

test('a launched generic ACP command replay attributes its one command without unowned tool gaps',
  { skip: !t3, timeout: 120000 }, async t => {
    const { projections, domainEvents } = await replayLaunchedCommand();
    const [[threadId, projection]] = projections;
    assert.deepEqual(projection.turnItems.filter(item => item.type === 'command_execution')
      .map(item => [item.input === 'Preparing workspace', projection.nodes.find(node => node.id === item.nodeId)?.kind]),
      [[true, 'root_turn'], [false, 'tool_call']]);
    const { projectId } = projection.thread;
    const Evidence = await serverImports().load('plugins/FeatureEvidenceHost');
    const { run, infrastructure, Sink, createProject } = await fixtureHost(t, projectId);
    const commit = events => Effect.flatMap(Sink.EventSinkV2, sink => sink.write({ events }));
    await run(Effect.andThen(createProject, commit(domainEvents)), infrastructure);
    const summary = await run(Effect.gen(function* () {
      const host = yield* Evidence.FeatureEvidenceHost;
      const project = host.bindProject({ projectId, workerId: 'replay', version: '2', isCurrent: Effect.succeed(true) });
      return yield* readThread(yield* project.thread(threadId), threadId);
    }), infrastructure);
    assert.deepEqual(summary.gaps, []);
    assert.deepEqual(summary.actors.map(actor => actor.tools?.map(tool => [tool.kind, tool.status])), [[['command', 'completed']]]);
  });
