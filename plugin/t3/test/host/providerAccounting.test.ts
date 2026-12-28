import assert from 'node:assert/strict';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import { installedTest } from '../installedRestart.mjs';
import { providerJourney, reviewAndSummary } from '../providerJourney.mjs';
import { loopback } from '../providerLoopback.mjs';

const test = installedTest(import.meta.filename);

function restartOptions(binaryPath: string | undefined, phases: number) {
  // installedTest sums the phase budgets. Keep the original minute for the in-process suite.
  const timeout = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE ? 60_000 : 60_000 / phases;
  return { phases, timeout, skip: !process.env.T3_ROOT || !binaryPath };
}

type Tool = { type?: string; name?: string; description?: string; tools?: Tool[] };
type Before = { mode: string; state: { attempt: string }; rows: unknown[]; binding: object; input: object };

for (const [driver, binaryPath] of [['claude', process.env.TRACEDECAY_TEST_CLAUDE], ['codex', process.env.TRACEDECAY_TEST_CODEX]]) {
  test(driver + ' adapter persists review and summary usage without replay', restartOptions(binaryPath, 2), async (t, restart) => {
    const { endpoint, config } = await loopback(t, driver, binaryPath);
    const result = await reviewAndSummary(t, config, restart);
    if (restart.phase) {
      assert.equal(endpoint.calls.length, 0);
      return;
    }
    assert.ok(result);
    assert.equal(endpoint.calls.length, 2);
    for (const request of endpoint.calls) {
      assert.equal(request.model, config.model);
      assert.doesNotMatch(JSON.stringify(request), /privateValue|cited\.ts/);
      const tools: Tool[] = request.tools ?? [];
      if (driver === 'claude') assert.deepEqual(tools.map(tool => tool.name), ['StructuredOutput']);
      else if (tools.length) {
        // Codex exec can advertise its Plan-only question even in non-interactive mode.
        assert.deepEqual(tools.map(tool => [tool.type, tool.name]), [['namespace', 'message_user']]);
        assert.deepEqual(tools[0]?.tools?.map(tool => tool.name), ['request_user_input']);
        assert.match(tools[0]?.tools?.[0]?.description ?? '', /only available in Plan mode/);
      }
    }
    assert.match(JSON.stringify(endpoint.calls[0]), /persistent store/);
    assert.doesNotMatch(JSON.stringify(endpoint.calls[1]), /persistent store/);
    for (const row of result.rows) assert.deepEqual(row.usage_json, {
      usageScope: 'main_agent', usageStatus: 'complete', hasSubagents: false,
      inputTokens: 50, cachedInputTokens: 13, outputTokens: 12,
      ...(driver === 'claude' ? { cacheCreationTokens: 6, reasoningTokens: 0 } : { reasoningTokens: 2 }),
    });
    return result;
  });
}

for (const [driver, binaryPath, modes] of [
  ['claude', process.env.TRACEDECAY_TEST_CLAUDE, ['stop', 'partial', 'drop']],
  ['codex', process.env.TRACEDECAY_TEST_CODEX, ['drop']],
] as const) {
  const name = driver + ' retains one uncertain request across restart for ' + modes.join(', ');
  test(name, restartOptions(binaryPath, modes.length + 1), async (t, restart) => {
    const { endpoint, config } = await loopback(t, driver, binaryPath);
    const { host, client, seed, services, drain, ledger, calls, EffectOutboxV2 } =
      await providerJourney(t, restart, { ...config, checkInput: undefined });
    const before = restart.previous as Before | undefined;
    assert.equal(before?.rows.length ?? 0, restart.phase);
    return host.run(Effect.gen(function* () {
      const { read, write } = yield* client;
      if (before) {
        yield* (yield* EffectOutboxV2).reconcileAfterProcessLoss;
        assert.deepEqual(yield* read('model-review', before.binding), before.state);
        assert.equal((yield* write(before.mode, 'decision-review', 'request-review', before.input)).replayed, true);
        const unconfirmed = yield* write(before.mode + '-unconfirmed', 'decision-review', 'request-review', before.input).pipe(Effect.flip);
        assert.equal(unconfirmed.code, 'conflict');
        assert.equal(yield* drain, 0);
        assert.deepEqual(yield* ledger, before.rows);
        assert.equal(calls.length, 0);
        assert.equal(endpoint.calls.length, 0);
      }
      const mode = modes[restart.phase];
      if (!mode) return;
      endpoint.mode = mode;
      const binding = before ? before.binding : (yield* seed) as object;
      const [choice] = (yield* read('generation-models', {})) as object[];
      const input = { ...binding, modelSelection: { ...choice, source: 'provider' },
        ...(before && { confirmUncertainAttempt: before.state.attempt }) };
      yield* write(mode, 'decision-review', 'request-review', input);
      if (mode === 'stop') {
        const running = yield* Effect.forkChild(drain);
        yield* Effect.promise(() => endpoint.entered).pipe(Effect.timeout('10 seconds'));
        yield* write('cancel', 'decision-review', 'cancel-review', binding);
        yield* Fiber.join(running);
      } else assert.equal(yield* drain, 1);
      const rows = yield* ledger;
      assert.equal(rows.length, (before?.rows.length ?? 0) + 1);
      assert.equal(calls.length, 1);
      assert.equal(endpoint.calls.length, 1);
      const row = rows.at(-1);
      assert.ok(row);
      assert.equal(row.command_id, mode);
      assert.equal(row.attempt_count, 1);
      assert.equal(row.outcome, mode === 'stop' ? 'interrupted' : 'failed');
      if (mode === 'stop') assert.equal(row.usage_json, null);
      if (mode === 'partial') {
        assert.equal(row.usage_json?.usageStatus, 'partial');
        assert.equal(row.usage_json?.inputTokens, 50);
        assert.equal(row.usage_json?.outputTokens, 1);
      }
      if (mode === 'drop') assert.equal(row.usage_json?.usageStatus, 'unavailable');
      const state = yield* read('model-review', binding);
      assert.equal(state.state, 'uncertain');
      assert.notEqual(state.attempt, before?.state.attempt);
      console.log(JSON.stringify({ mode, outcome: row.outcome, usage: row.usage_json, requests: endpoint.calls.length }));
      return { state, rows, binding, input, mode };
    }), services);
  });
}
