import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { currentFixtureHost, serverImports } from './fixtureHost.mjs';
import { drainGeneration, providerLayer } from './generationFixture.mjs';
import { messagesOf, setSummaries } from './projectSummaryFixture.mjs';
import { note, path, prepareCitation, reviewFixture } from './reviewFixture.mjs';
import { exchange } from './summaryExchange.mjs';

export async function providerJourney(t, { root, phase }, { driver, instanceId, model, binaryPath, homePath, environment, checkInput }) {
  const projectId = 'provider-accounting-' + driver;
  const host = await currentFixtureHost(t, projectId, root);
  const scope = { environmentId: host.environmentId, projectId, threadId: 'author' };
  if (phase === 0) await prepareCitation(host);
  const { client, seed } = reviewFixture(host, scope);
  const { load, require } = serverImports();
  const { SqlClient } = await import(require.resolve('effect/sql/SqlClient'));
  const { FeatureProviders } = await load('textGeneration/FeatureProviders');
  const { EffectOutboxV2 } = await load('orchestration-v2/EffectOutbox');
  const { layerTest } = await load('config');
  assert.ok(driver === 'claude' || driver === 'codex');
  const make = driver === 'claude'
    ? (await load('textGeneration/ClaudeTextGeneration')).makeClaudeTextGeneration
    : (await load('textGeneration/CodexTextGeneration')).makeCodexTextGeneration;
  const version = driver === 'codex' ? await promisify(execFile)(binaryPath, ['--version'], {
    env: environment, cwd: host.workspaceRoot, timeout: 5000,
  }).then(({ stdout }) => stdout.trim().split(' ').at(-1)) : undefined;
  const settings = { enabled: true, binaryPath, homePath, customModels: [], launchArgs: '' };
  const calls = [];
  const generate = request => Effect.gen(function* () {
    assert.deepEqual(request.modelSelection, { instanceId, model });
    assert.match(request.cwd, /t3-feature-/);
    assert.doesNotMatch(request.prompt, /privateValue|cited\.ts/);
    checkInput?.(calls.length, request.prompt);
    calls.push(request.prompt);
    const adapter = yield* make(settings, environment, version ? Effect.succeed({ models: [], version }) : undefined).pipe(
      Effect.provide(layerTest(host.workspaceRoot, { prefix: 'feature-adapter-' })));
    return yield* adapter.generateFeature(request);
  });
  const providers = await providerLayer(host.infrastructure, { instanceId, model }, generate, [], join(root, 'provider-home'));
  const services = host.Domain.layer.pipe(Layer.provideMerge(host.selected), Layer.provideMerge(providers));
  const drain = await drainGeneration(Layer.empty);
  const ledger = Effect.gen(function* () {
    const sql = yield* SqlClient;
    const keys = yield* sql`SELECT task_id, command_id FROM t3_feature_provider_dispatches ORDER BY rowid`;
    const provider = yield* FeatureProviders;
    return yield* Effect.forEach(keys, ({ task_id, command_id }) => provider.listDispatches(task_id, command_id).pipe(
      Effect.map(rows => {
        assert.equal(rows.length, 1);
        assert.doesNotMatch(JSON.stringify(rows), /privateValue|persistent store|cited\.ts/);
        return rows[0];
      })));
  });
  return { host, scope, client, seed, services, drain, calls, ledger, EffectOutboxV2 };
}

// The driver is confined to two synthetic inputs. Replays must not even enter the adapter.
export async function reviewAndSummary(t, config, restart) {
  const question = 'Which color did the team choose?';
  const answer = 'We chose blue.';
  const checkInput = (index, prompt) => {
    assert.ok(index < 2, 'Unexpected additional provider request');
    if (index === 0) {
      assert.deepEqual(JSON.parse(prompt.split('\n')[1]), { decision: note });
      assert.match(prompt, /unhelpful/);
    } else assert.deepEqual(messagesOf({ prompt }).map(row => row.text), [question, answer]);
  };
  const { host, scope, client, seed, services, drain, calls, ledger, EffectOutboxV2 } =
    await providerJourney(t, restart, { ...config, checkInput });
  if (restart.phase) {
    const before = restart.previous;
    await host.run(Effect.gen(function* () {
      yield* (yield* EffectOutboxV2).reconcileAfterProcessLoss;
      const { read, write } = yield* client;
      assert.equal((yield* write('ask', 'decision-review', 'request-review', before.input)).replayed, true);
      const { duplicate } = exchange(scope.threadId, 1, DateTime.makeUnsafe(before.startedAt));
      yield* (yield* host.Sink.EventSinkV2).write({ events: [duplicate] });
      assert.equal(yield* drain, 0);
      assert.deepEqual(yield* read('model-review', before.binding), before.review);
      assert.deepEqual((yield* read('project-summaries', {})).summaries, [before.publication]);
      assert.deepEqual(yield* read('project-summary', before.citation), before.expanded);
      assert.deepEqual(yield* ledger, before.rows);
      assert.equal(calls.length, 0);
    }), services);
    return;
  }
  return host.run(Effect.gen(function* () {
    const binding = yield* seed;
    const { read, write } = yield* client;
    const [choice] = yield* read('generation-models', {});
    assert.equal(choice.model, config.model);
    assert.equal(choice.instanceId, config.instanceId);
    assert.ok(choice.revision);
    const modelSelection = { ...choice, source: 'provider' };
    const input = { ...binding, modelSelection };
    const ask = () => write('ask', 'decision-review', 'request-review', input);
    assert.deepEqual(yield* ledger, []);
    assert.deepEqual((yield* ask()).value, { state: 'pending' });
    assert.equal((yield* ask()).replayed, true);
    assert.equal(yield* drain, 1);
    const review = yield* read('model-review', binding);
    const [first] = yield* ledger;
    console.log(JSON.stringify({ domain: first.domain_id, outcome: first.outcome, usage: first.usage_json, state: review.state }));
    assert.equal(review.state, 'ready');
    const impact = yield* read('impact', { path });
    assert.equal(impact.projectRevision, 1);
    assert.equal(impact.decisions[0].note, note);
    const vote = yield* read('decision-curation', { path, digest: binding.digest, worktree: binding.worktree });
    assert.deepEqual(vote.feedback, [{ decisionRevision: 1, verdict: 'unhelpful' }]);
    yield* setSummaries(host, scope.projectId, { enabled: true, modelSelection: choice });
    const startedAt = yield* DateTime.now;
    const turn = exchange(scope.threadId, 1, startedAt, {
      input: { text: question }, replies: [{ text: answer }],
    });
    yield* (yield* host.Sink.EventSinkV2).write({ events: [turn.started, ...turn.terminal] });
    assert.equal(yield* drain, 2, 'one task chooses the messages and one sends the request');
    const { summaries: [publication] } = yield* read('project-summaries', {});
    const rows = yield* ledger;
    assert.equal(rows.length, 2);
    const second = rows[1];
    console.log(JSON.stringify({ domain: second.domain_id, outcome: second.outcome, usage: second.usage_json }));
    const citation = { id: publication.id, source: 1 };
    const expanded = yield* read('project-summary', citation);
    assert.equal(expanded.model, `${config.instanceId} / ${config.model}`);
    assert.deepEqual(expanded.originals.map(({ text }) => text), [question, answer]);
    assert.deepEqual(rows.map(row => row.domain_id), ['decision-review', 'project-summaries']);
    assert.notEqual(first.dispatch_id, second.dispatch_id);
    assert.notEqual(first.task_id, second.task_id);
    for (const row of rows) {
      assert.equal(row.outcome, 'returned');
      assert.equal(row.attempt_count, 1);
      assert.equal(row.instance_id, config.instanceId);
      assert.equal(row.model, config.model);
      assert.equal(row.route_revision, choice.revision);
    }
    assert.equal(calls.length, 2);
    return { rows, review, binding, input, publication, citation, expanded, startedAt: DateTime.formatIso(startedAt) };
  }), services);
}
