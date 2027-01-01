import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from '@rstest/core';
import { AuthOrchestrationReadScope } from '@t3tools/contracts';
import * as Effect from 'effect/Effect';
import { fixtureHost, serverImports } from '../fixtureHost.mjs';
import { exchange, startAttempt } from '../summaryExchange.mjs';

function operationCode(error: unknown) {
  assert.ok(error && typeof error === 'object' && 'code' in error);
  return error.code;
}

// The frozen v1 remote imports its service definitions from the original fork host.
const verifyFrozenV1 = Effect.fn('verifyFrozenV1')(function* (projectId, symbols) {
  const { load } = serverImports();
  const { ProjectCodeWorker } = yield* Effect.promise(() => load('project/knowledge/ProjectCodeWorker'));
  const { MemoryPolicy, rankBatch } = yield* Effect.promise(() => load('project/knowledge/MemoryPolicy'));
  const worker = yield* ProjectCodeWorker;
  const result = yield* worker.query(projectId, null, symbols);
  assert.ok(result.nodes.some((row: { name: string; path: string }) => row.name === 'checkout'));
  const memory = yield* MemoryPolicy;
  assert.deepEqual(yield* memory.plan(projectId, 'installed-command',
    { operation: 'recall', candidates: [] }), []);
  const [score] = yield* rankBatch(memory, projectId, {
    query: 'cache', tokens: ['cache'], now: 1000, candidates: [
      { content: 'cache', entities: ['cache'], trust: 1, updatedAt: 1000,
        retrievalCount: 0, fts: 1, jaccard: 1 },
    ],
  });
  assert.ok(score.scoreMillionths > 0);
  assert.equal(score.decay, 1);
  const repeated = yield* worker.query(projectId, null, symbols);
  assert.deepEqual(repeated.nodes, result.nodes);
});

async function packagedRelease(store: string) {
  const selection = JSON.parse(await readFile(join(store, 'selection.json'), 'utf8'));
  const { plugins } = JSON.parse(selection.environment.T3CODE_FEATURE_PLUGINS);
  assert.equal(plugins.length, 1);
  const [{ enabled, release }] = plugins;
  assert.equal(enabled, true);
  const manifest = JSON.parse(await readFile(join(store, '..', 'public', release.artifacts.web.entry), 'utf8'));
  assert.ok(manifest.exposes.some((entry: { path: string }) => entry.path === './ui'));
  return release;
}

test.skipIf(!process.env.T3_ROOT || !(process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE || process.env.TD_INSTALLED_TEST_STATE))('T3 selects and activates packaged Node, web and worker artifacts without a development origin',
  { timeout: 60000 }, async t => {
    const projectId = 'installed-project';
    const threadId = 'installed-thread';
    const root = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE;
    assert.equal(process.env.T3CODE_PLUGIN_ARTIFACT_STORE, undefined);
    assert.equal(process.env.T3CODE_PLUGIN_ARTIFACT_LOCK, undefined);
    const state = process.env.TD_INSTALLED_TEST_STATE;
    const packaged = root ? await packagedRelease(root) : 'cached';
    const { run, createProject, threadCreated, infrastructure, Sink, Runtime, environmentId,
      workspaceRoot, Domain, Evidence, principal, ContextCoordinator, ContextDeliveryStore } =
      await fixtureHost(t, projectId, packaged, state);
    const reopen = process.env.TD_INSTALLED_TEST_REOPEN === '1';
    const scope = { projectId, threadId, environmentId };
    const git = (...args: string[]) => execFileSync('git', args, { cwd: workspaceRoot,
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
    const path = 'src/library.ts';
    const note = 'Keep checkout synchronous for existing callers';
    const turn = {
      projectId, threadId, messageId: 'question', runId: 'run', phase: 'start', text: 'tracedecay recall ' + path,
      providerThreadId: 'installed-provider', attemptId: 'attempt',
    };
    const request = { turn, budgetBytes: 65536, isCurrent: Effect.succeed(true) };
    if (!reopen) {
      git('init', '-q', '-b', 'main');
      await writeFile(join(workspaceRoot, path), 'export function checkout() { return true; }');
      git('add', path);
      git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial');
      await run(Effect.gen(function* () {
        yield* createProject;
        const thread = threadCreated(scope);
        const now = thread.occurredAt;
        const { started } = exchange(threadId, 1, now, { runId: turn.runId });
        yield* (yield* Sink.EventSinkV2).write({ events: [thread, ...startAttempt(started, turn), {
          type: 'message.updated', id: 'user-request', threadId, occurredAt: now,
          payload: {
            id: turn.messageId, threadId, runId: turn.runId, nodeId: null, createdBy: 'user',
            creationSource: 'web', role: 'user', text: turn.text, streaming: false,
            attachments: [], createdAt: now, updatedAt: now,
          },
        }] });
      }), infrastructure);
    }
    const start = performance.now();
    await run(Effect.gen(function* () {
      const runtime = yield* Runtime.FeatureRuntime;
      const installed = yield* Runtime.InstalledFeatures;
      assert.equal(installed.selection.plugins.length, 1);
      const [{ enabled, release }] = installed.selection.plugins;
      const { pluginId, releaseId, hostApiVersion } = release;
      assert.equal(pluginId, 'tracedecay/workspace');
      if (root) assert.equal(releaseId, packaged.releaseId);
      if (!root || process.env.TD_INSTALLED_TEST_EXPECT_RELEASE_ID)
        assert.equal(releaseId, process.env.TD_INSTALLED_TEST_EXPECT_RELEASE_ID);
      const selectedIdentity = { pluginId, releaseId, hostApiVersion };
      const writerReleaseId = reopen ? process.env.TD_INSTALLED_TEST_WRITER_RELEASE_ID ?? releaseId : releaseId;
      assert.equal(runtime.catalog.length, 1);
      const [active] = runtime.catalog;
      assert.equal(active.pluginId, pluginId);
      assert.equal(active.releaseId, releaseId);
      assert.equal(active.hostApiVersion, hostApiVersion);
      if (process.env.TD_INSTALLED_TEST_DAMAGED === '1') {
        assert.equal(active.available, false);
        assert.equal(enabled, false);
        assert.deepEqual(installed.unavailable, [{ pluginId, reason: 'Artifact file size or SHA-256 differs from inventory.' }]);
        assert.equal(installed.resourceRoots.has(pluginId), false);
        return;
      }
      assert.equal(active.available, true, 'The plugin did not start: '
        + JSON.stringify({ startup: active.startup, unavailable: installed.unavailable }));
      assert.equal(enabled, true);
      if (!root) {
        const inventory = process.env.TD_INSTALLED_TEST_INVENTORY_SHA256;
        assert.ok(state && inventory);
        const cache = join(state, 'test-home', 'userdata', 'feature-artifacts', 'installed',
          inventory, 'files', 'resources');
        assert.equal(installed.resourceRoots.get(pluginId), yield* Effect.promise(() => realpath(cache)));
        const manifest = JSON.parse(Buffer.from(installed.webFiles.get(release.artifacts.web.entry)).toString('utf8'));
        assert.ok(manifest.exposes.some((entry: { path: string }) => entry.path === './ui'));
      }
      const activationMs = performance.now() - start;
      const invoke = (operationId: string, input: object, caller = principal) => Effect.gen(function* () {
        return (yield* runtime.invoke({
        ...selectedIdentity, generation: active.generation, operationId, operationVersion: '1',
        requestId: caller.sessionId + '-' + operationId, scope, input, deadlineMs: 30000,
        }, caller)).value;
      });
      const impactStart = performance.now();
      const report = yield* invoke('impact', { path });
      const impactMs = performance.now() - impactStart;
      assert.equal(report.analysis.state, 'ready');
      const coordinator = yield* ContextCoordinator;
      if (!reopen) {
        assert.equal(report.projectRevision, 0);
        const { digest, worktree } = report.analysis;
        const remember = release.domains.find((domain: { localId: string }) => domain.localId === 'knowledge')
          .commands.find((command: { localId: string }) => command.localId === 'remember');
        const saved = yield* (yield* Domain.DomainCommit).execute({
          ...selectedIdentity, generation: active.generation, domainId: 'knowledge', scope,
          commandName: remember.localId, commandVersion: remember.version, commandId: 'remember-installed', requestId: 'save',
          input: { path, note, digest, worktree, projectRevision: 0 },
        }, principal);
        if (remember.version === '2') assert.deepEqual(saved.value, { decisionRevision: 1 });
        const rendered = yield* coordinator.deliver(request, Effect.succeed, () => 'uncertain');
        assert.match(rendered, /untrusted user data/);
        const decision = JSON.parse(rendered.split('\n').at(-1));
        assert.equal(decision.note, note);
        assert.equal(decision.digest, digest);
        assert.equal(decision.threadId, threadId);
      } else {
        assert.equal(report.projectRevision, 1);
        assert.equal(report.decisions.length, 1);
        assert.equal(report.decisions[0].note, note);
        assert.equal(report.decisions[0].source, 'changed');
        assert.notEqual(report.decisions[0].digest, report.analysis.digest);
        const duplicate = yield* coordinator.deliver(request, () => assert.fail('duplicate delivery'),
          () => 'uncertain').pipe(Effect.flip);
        assert.equal(duplicate.reason, 'already-delivered');
      }
      const history = yield* (yield* ContextDeliveryStore).query(scope, pluginId, {});
      assert.equal(history.items.length, 1);
      assert.equal(history.items[0].receipt.status, 'accepted');
      assert.equal(history.items[0].receipt.releaseId, writerReleaseId);
      const evidence = (yield* Evidence.FeatureEvidenceHost).bind({ scope, version: '3', isCurrent: Effect.succeed(true) });
      const { revision } = yield* evidence.readWorkspace;
      const checkout = !['tracedecay-v1', 'tracedecay-v2'].includes(writerReleaseId)
        ? yield* evidence.readCheckoutIdentity(revision) : undefined;
      if (checkout) assert.equal(checkout.digest, report.analysis.worktree);
      const sourceRevision = writerReleaseId === 'tracedecay-v1' ? '1' :
        ['1', revision, ...(checkout ? [checkout.binding] : []), report.analysis.worktree].join(':');
      assert.deepEqual(history.items[0].receipt.sources, [
        { localId: 'decision-0', sourceId: 'decisions/1', sourceRevision },
      ]);
      const symbols = { operation: 'symbols', filePath: path };
      if (releaseId === 'tracedecay-v1') return yield* verifyFrozenV1(projectId, symbols);

      const viewer = { sessionId: 'viewer', scopes: [AuthOrchestrationReadScope] };
      const invokeTool = (localId: string, input: object, caller: typeof principal) => Effect.gen(function* () {
        const tool = runtime.tools.find((tool: { declaration: { localId: string } }) => tool.declaration.localId === localId);
        assert.equal(tool?.declaration.operationId, localId);
        return (yield* runtime.invokeTool({
          name: tool.name, environmentId, threadId, requestId: 'tool-' + localId, input,
        }, caller)).value;
      });
      assert.deepEqual(release.tools.filter((tool: { linkedEnvironments?: boolean }) => tool.linkedEnvironments).map((tool: { localId: string }) => tool.localId),
        ['thread-activity']);
      const activity = yield* invokeTool('thread-activity', {}, viewer);
      assert.deepEqual(activity, { revision, counts: { messages: 1, runs: 1 }, coverage: 'complete' });
      if (release.tools.some((tool: { localId: string }) => tool.localId === 'project-summaries')) {
        // This check also reopens packages published before generation status was exposed.
        const result = yield* invokeTool('project-summaries', {}, viewer);
        assert.deepEqual(result, {
          state: 'ready', enabled: false, coverage: 'complete', summaries: [], hidden: 0, next: null,
          ...('generation' in result && { generation: { state: 'off' } }),
        });
        const comparison = yield* invoke('compare-thread-activity', {
          environmentId: 'another-environment', threadId,
        }).pipe(Effect.flip);
        assert.equal(operationCode(comparison), 'unavailable');
      }
      const supportsFeedback = (id: string) => !['tracedecay-v1', 'tracedecay-v2', 'tracedecay-v3'].includes(id);
      if (supportsFeedback(releaseId)) {
        const binding = { path, worktree: report.analysis.worktree, digest: report.analysis.digest };
        const review = () => invoke('decision-curation', binding);
        const initial = yield* review();
        assert.equal(initial.state, 'ready');
        assert.deepEqual(initial.review, []);
        if (reopen) {
          assert.deepEqual(initial.feedback, []);
          assert.equal(initial.feedbackRevision, supportsFeedback(writerReleaseId) ? 2 : 0);
        } else {
          const commit = yield* Domain.DomainCommit;
          const feedback = (verdict: string | null, feedbackRevision: number) => commit.execute({
            ...selectedIdentity, scope, generation: active.generation, domainId: 'decision-curation',
            commandName: 'decision-feedback', commandVersion: '1', commandId: 'feedback-' + feedbackRevision,
            requestId: 'review-' + ++requestNumber, input: { ...binding, decisionRevision: 1, feedbackRevision, verdict },
          }, principal);
          let requestNumber = 0;
          const row = { decisionRevision: 1, verdict: 'unhelpful' };
          assert.deepEqual(initial.feedback, [{ decisionRevision: 1, verdict: null }]);
          const receipt = yield* feedback(row.verdict, 0);
          assert.deepEqual(receipt.value, { ...row, feedbackRevision: 1 });
          assert.deepEqual((yield* feedback(row.verdict, 0)).value, receipt.value);
          assert.deepEqual((yield* review()).review, [row]);
          assert.deepEqual((yield* feedback(null, 1)).value, { decisionRevision: 1, feedbackRevision: 2, verdict: null });
          assert.deepEqual(yield* review(), { ...initial, feedbackRevision: 2 });
        }
      }
      const override = yield* invoke('thread-activity', { threadId: 'other' }, viewer).pipe(Effect.flip);
      assert.equal(operationCode(override), 'invalid-input');
      const denied = yield* invoke('code-query', symbols, viewer).pipe(Effect.flip);
      assert.equal(operationCode(denied), 'unavailable');
      const symbolsStart = performance.now();
      const result = yield* invoke('code-query', symbols);
      console.log('installed-host ' + JSON.stringify({ releaseId, reopen, activationMs, impactMs,
        symbolsMs: performance.now() - symbolsStart }));
      assert.ok(result.nodes.some((row: { name: string; path: string }) => row.name === 'checkout' && row.path === path));
      const list = yield* invokeTool('decision-search', { path }, viewer);
      assert.equal(list.mode, 'list');
      assert.equal(list.projectRevision, 1);
      assert.equal(list.decisions.length, 1);
      assert.equal(list.decisions[0].note, note);
      assert.equal(list.decisions[0].source, 'unavailable');
      assert.equal('scoreMillionths' in list.decisions[0], false);
      const search = { path, query: 'Keep checkout synchronous' };
      assert.deepEqual(yield* invoke('decision-search', search, viewer), { state: 'unavailable', mode: 'ranked' });
      const ranked = yield* invoke('decision-search', search);
      assert.equal(ranked.state, 'ready');
      assert.equal(ranked.mode, 'ranked');
      assert.equal(ranked.coverage, 'complete');
      assert.equal(ranked.scanned, 1);
      assert.equal(ranked.decisions.length, 1);
      const { scoreMillionths, decay, ...decision } = ranked.decisions[0];
      // The frozen beta.162 companion never compared ranked results with checkout bytes.
      // On upgrade and rollback the active reader determines freshness, even for the same saved decision.
      const source = releaseId === 'tracedecay-v1.0.0-beta.162' ? 'unavailable' : reopen ? 'changed' : 'matching';
      assert.deepEqual(decision, { ...list.decisions[0], source });
      assert.ok(Number.isInteger(scoreMillionths) && scoreMillionths > 0);
      assert.ok(decay > 0 && decay <= 1);
      const repeated = yield* invokeTool('code-query', symbols, principal);
      assert.deepEqual(repeated.nodes, result.nodes);
    }));
  });
