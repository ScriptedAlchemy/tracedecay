import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import { providerJourney, reviewAndSummary } from '../providerJourney.mjs';
import { loopback } from '../providerLoopback.mjs';

type Tool = { type?: string; name?: string; description?: string; tools?: Tool[] };
type Before = { state: { attempt: string }; rows: unknown[]; binding: object; input: object };

for (const [driver, binaryPath] of [['claude', process.env.TRACEDECAY_TEST_CLAUDE], ['codex', process.env.TRACEDECAY_TEST_CODEX]]) {
  test.skipIf(!process.env.T3_ROOT || !binaryPath)(driver + ' adapter persists review and summary usage without replay', { timeout: 60_000 }, async t => {
    const { endpoint, config } = await loopback(t, driver, binaryPath);
    const rows = await reviewAndSummary(t, config);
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
    for (const row of rows) assert.deepEqual(row.usage_json, {
      usageScope: 'main_agent', usageStatus: 'complete', hasSubagents: false,
      inputTokens: 50, cachedInputTokens: 13, outputTokens: 12,
      ...(driver === 'claude' ? { cacheCreationTokens: 6, reasoningTokens: 0 } : { reasoningTokens: 2 }),
    });
  });
}

for (const [driver, binaryPath, modes] of [
  ['claude', process.env.TRACEDECAY_TEST_CLAUDE, ['stop', 'partial', 'drop']],
  ['codex', process.env.TRACEDECAY_TEST_CODEX, ['drop']],
] as const) {
  test.skipIf(!process.env.T3_ROOT || !binaryPath)(driver + ' retains one uncertain request across restart for ' + modes.join(', '), {
    timeout: 60_000,
  }, async t => {
    const { endpoint, config } = await loopback(t, driver, binaryPath);
    const { host, client, seed, services, drain, ledger, EffectOutboxV2 } = await providerJourney(t, { ...config, checkInput: undefined });
    let before: Before | undefined;
    for (const mode of modes) {
      endpoint.mode = mode;
      before = await host.run(Effect.gen(function* () {
        const { read, write } = yield* client;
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
        assert.equal(endpoint.calls.length, rows.length);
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
        return { state, rows, binding, input };
      }), services);
      const settled: Before | undefined = before;
      assert.ok(settled);
      await host.run(Effect.gen(function* () {
        yield* (yield* EffectOutboxV2).reconcileAfterProcessLoss;
        const { read, write } = yield* client;
        assert.deepEqual(yield* read('model-review', settled.binding), settled.state);
        assert.equal((yield* write(mode, 'decision-review', 'request-review', settled.input)).replayed, true);
        const unconfirmed = yield* write(mode + '-unconfirmed', 'decision-review', 'request-review', settled.input).pipe(Effect.flip);
        assert.equal(unconfirmed.code, 'conflict');
        assert.equal(yield* drain, 0);
        assert.deepEqual(yield* ledger, settled.rows);
        assert.equal(endpoint.calls.length, settled.rows.length);
      }), services);
    }
  });
}
