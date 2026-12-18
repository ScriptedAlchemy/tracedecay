import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import { configureHostedSummary, readHostedSummary } from '../src/lcm/hostedDefinition.ts';
import { traceDecayRelease } from '../src/release.ts';
import { identity } from '../src/schema.ts';
import { featurePlugin } from '../src/server.ts';
import { fixtureHost } from './fixtureHost.mjs';
import { generationWorker } from './generationFixture.mjs';

const modelSelection = { instanceId: 'fixture', model: 'simulated' };
const question = 'Fix the failing store test.';
const answer = 'The store test passes after the retry fix.';
const privateText = {
  progress: 'PRIVATE progress narration', reasoning: 'PRIVATE reasoning', command: 'PRIVATE command line',
  output: 'PRIVATE tool output', patch: 'PRIVATE patch', path: 'private/path.ts', tool: 'private_tool',
  pattern: 'PRIVATE pattern', step: 'PRIVATE step',
};
const command = { type: 'command_execution', input: privateText.command, output: privateText.output.repeat(40_000), exitCode: 0 };
const settledWork = [
  { type: 'reasoning', text: privateText.reasoning, streaming: false },
  { type: 'file_search', pattern: privateText.pattern, results: [{ fileName: privateText.path, preview: privateText.output }] },
  { ...command, status: 'failed', exitCode: 1 },
  { type: 'file_change', fileName: privateText.path, diffStr: privateText.patch.repeat(4_000),
    changes: [{ operation: 'update', path: privateText.path }] },
  command,
  { type: 'dynamic_tool', toolName: privateText.tool, input: { secret: privateText.command }, output: privateText.output },
  { type: 'todo_list', planId: 'plan', steps: [{ id: 'step', text: privateText.step, status: 'completed' }] },
];

// T3's own event sink, projection, evidence reader and coordinator handle these records.
function codingRun(threadId, ordinal, startedAt, work) {
  const runId = 'coding-' + ordinal;
  const completedAt = DateTime.add(startedAt, { seconds: 1 });
  const event = (id, type, payload, occurredAt = completedAt) =>
    ({ id: `${runId}-${id}`, type, threadId, runId, payload, occurredAt });
  const run = {
    id: runId, threadId, ordinal, providerInstanceId: 'fixture', modelSelection, providerThreadId: null,
    userMessageId: runId + '-user', rootNodeId: null, activeAttemptId: null, status: 'running',
    requestedAt: startedAt, startedAt, completedAt: null, checkpointId: null, contextHandoffId: null,
  };
  let position = 0;
  const item = (id, body) => event(id, 'turn-item.updated', {
    id: `${runId}-${id}`, threadId, runId, nodeId: null, providerThreadId: null, providerTurnId: null, nativeItemRef: null,
    parentItemId: null, ordinal: ++position, status: 'completed', title: null, startedAt, completedAt, updatedAt: completedAt, ...body,
  });
  const message = (name, role, text, body) => {
    const id = `${runId}-${name}`;
    const user = role === 'user';
    return [
      event(name + '-message', 'message.updated', {
        id, threadId, runId, nodeId: null, role, text, attachments: [], streaming: false, createdAt: startedAt, updatedAt: completedAt,
        createdBy: user ? 'user' : 'agent', creationSource: user ? 'web' : 'provider',
      }),
      item(name + '-item', { messageId: id, text, ...body }),
    ];
  };
  const completed = { ...run, status: 'completed', completedAt };
  return {
    runId, completedAt,
    started: event('started', 'run.created', run, startedAt),
    terminal: [
      ...message('user', 'user', question, { type: 'user_message', createdBy: 'user', creationSource: 'web', attachments: [], inputIntent: 'turn_start' }),
      ...message('progress', 'assistant', privateText.progress, { type: 'assistant_message', streaming: false, phase: 'commentary' }),
      ...work.map((body, index) => item('work-' + index, body)),
      ...message('answer', 'assistant', answer, { type: 'assistant_message', streaming: false, phase: 'final_answer' }),
      event('completed', 'run.updated', completed),
    ],
    // T3 captures a checkpoint once the run has settled and records it on the same run.
    checkpoint: [
      item('checkpoint', { type: 'checkpoint', checkpointId: runId + '-checkpoint', scopeId: runId + '-scope',
        files: [{ path: privateText.path, kind: 'modified', additions: 1, deletions: 0 }] }),
      event('checkpointed', 'run.updated', { ...completed, checkpointId: runId + '-checkpoint' }),
    ],
  };
}

test('T3 hands off a coding run with counts of its settled work and keeps the session for unsettled work',
  { skip: !process.env.T3_ROOT, timeout: 60000 }, async t => {
    const projectId = 'coding-handoff';
    const host = await fixtureHost(t, projectId);
    // Register this checkout's source so the test never depends on a rebuilt remote.
    const { projectWorkers: _declaredWorkers, ...release } = traceDecayRelease(
      'http://127.0.0.1/mf-manifest.json', '/federation/tracedecay/mf-manifest.json');
    const { projectWorkers: _registeredWorkers, ...source } = featurePlugin;
    const services = host.Domain.layer.pipe(Layer.provideMerge(host.Runtime.layerFromSelectionWithDomains(
      { format: 1, plugins: [{ enabled: true, release }] }, async () => ({ featurePlugin: source }),
    ).pipe(Layer.provideMerge(host.infrastructure))));
    const scope = { environmentId: host.environmentId, projectId, threadId: 'coding' };
    const prompts = [];
    // Simulated output only. No provider is reached in this test.
    const drain = await generationWorker(modelSelection.instanceId, ({ prompt }) => Effect.sync(() => {
      prompts.push(prompt);
      const sources = JSON.parse(prompt.split('\n')[1]);
      return { statements: [{ text: 'The retry fix made the store test pass.', sourceKeys: sources.map(row => row.key) }] };
    }));
    let requests = 0;
    const read = Effect.gen(function* () {
      const runtime = yield* host.Runtime.FeatureRuntime;
      return (yield* runtime.invoke({ ...identity, generation: runtime.catalog[0].generation, scope,
        requestId: 'read-' + ++requests, operationId: readHostedSummary.localId,
        operationVersion: readHostedSummary.version, input: {} }, host.principal)).value;
    });

    await host.run(Effect.gen(function* () {
      yield* host.createProject;
      const sink = yield* host.Sink.EventSinkV2;
      yield* sink.write({ events: [host.threadCreated(scope)] });
      const runtime = yield* host.Runtime.FeatureRuntime;
      yield* (yield* host.Domain.DomainCommit).execute({ ...identity, generation: runtime.catalog[0].generation, scope,
        commandId: 'enable', requestId: 'enable', domainId: 'summary', commandName: configureHostedSummary.localId,
        commandVersion: configureHostedSummary.version, input: { enabled: true, modelSelection } }, host.principal);
      const settle = function* (ordinal, work) {
        const run = codingRun(scope.threadId, ordinal, yield* DateTime.now, work);
        yield* sink.write({ events: [run.started] });
        yield* sink.write({ events: run.terminal });
        assert.equal(yield* drain, 1);
        return run;
      };

      const first = yield* settle(1, settledWork);
      const published = yield* read;
      assert.equal(published.state, 'ready');
      const coverage = { omittedMessages: 0, clippedMessages: 0, excludedMessages: 1, otherItems: settledWork.length };
      assert.deepEqual(published.summary.coverage, coverage);
      assert.deepEqual(JSON.parse(prompts[0].split('\n')[1]).map(({ text }) => text), [question, answer]);

      // The capture lands after publication. It must neither retire the summary nor count as work.
      yield* sink.write({ events: first.checkpoint });
      const captured = yield* read;
      assert.equal(captured.state, 'ready');
      assert.equal(captured.summary.revision, published.summary.revision);
      assert.deepEqual(captured.summary.coverage, coverage);

      const coordinator = yield* host.ContextCoordinator;
      const text = 'tracedecay handoff';
      const request = function* (name, throughRunOrdinal, at) {
        const runId = 'handoff-' + name;
        const messageId = runId + '-user';
        yield* sink.write({ events: [{
          id: runId + '-message', type: 'message.updated', threadId: scope.threadId, runId, occurredAt: at,
          payload: { id: messageId, threadId: scope.threadId, runId, nodeId: null, role: 'user', createdBy: 'user',
            creationSource: 'web', text, attachments: [], streaming: false, createdAt: at, updatedAt: at },
        }] });
        return yield* coordinator.prepareSessionTransition({
          turn: { threadId: scope.threadId, projectId, messageId, runId, attemptId: runId + '-attempt',
            providerThreadId: 'existing-provider', nativeThreadId: 'native', phase: 'start', text },
          coverage: Effect.succeed({ fromRunOrdinal: 1, throughRunOrdinal }),
          budgetBytes: 65_536, isCurrent: Effect.succeed(true), isGenerationCurrent: () => true,
        });
      };
      const handoff = Option.getOrThrow(yield* request('first', 1, first.completedAt));
      assert.equal(yield* handoff.isCurrent, true);
      const [preamble, json] = handoff.summary.split('\n');
      assert.match(preamble, /work field counts tool activity/);
      const [run] = JSON.parse(json);
      assert.equal(run.runId, first.runId);
      assert.equal(run.revision, published.summary.revision);
      assert.deepEqual(run.work, {
        commands: { completed: 1, failed: 1 }, edits: { completed: 1 }, fileSearches: { completed: 1 },
        otherTools: { completed: 1 }, withheld: { reasoning: 1, taskLists: 1, progressMessages: 1 },
      });
      assert.deepEqual(run.statements[0].sourceKeys, run.sources.map(({ key }) => key));
      for (const shown of [handoff.summary, ...prompts])
        for (const secret of Object.values(privateText)) assert.ok(!shown.includes(secret), secret);

      // A command that has not settled is work whose outcome nobody can state yet.
      const second = yield* settle(2, [command, { ...command, status: 'running', completedAt: null }]);
      const latest = yield* read;
      assert.equal(latest.state, 'ready');
      assert.equal(latest.summary.runId, second.runId);
      assert.ok(Option.isNone(yield* request('second', 2, second.completedAt)));
      assert.equal(prompts.length, 2);
    }), services);
  });
