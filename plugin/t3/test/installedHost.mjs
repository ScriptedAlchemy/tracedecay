import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import * as Effect from 'effect/Effect';
import { identity } from '../src/schema.ts';
import { fixtureHost, serverImports } from './fixtureHost.mjs';

test('T3 selects and activates packaged Node, web and worker artifacts without a development origin',
  { timeout: 60000 }, async t => {
    const projectId = 'installed-project';
    const threadId = 'installed-thread';
    const root = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE;
    const selection = JSON.parse(await readFile(join(root, 'selection.json'), 'utf8'));
    const { release } = JSON.parse(selection.environment.T3CODE_FEATURE_PLUGINS).plugins[0];
    const manifest = JSON.parse(await readFile(join(root, '..', 'public', release.artifacts.web.entry), 'utf8'));
    assert.ok(manifest.exposes.some(entry => entry.path === './ui'));
    const { run, createProject, threadCreated, infrastructure, Sink, Runtime, environmentId, inspectImpact,
      workspaceRoot, Domain, principal, ContextCoordinator, ContextDeliveryStore } =
      await fixtureHost(t, projectId, release, process.env.TD_INSTALLED_TEST_STATE);
    const reopen = process.env.TD_INSTALLED_TEST_REOPEN === '1';
    const { load } = serverImports();
    const { MemoryPolicy, rankBatch } = await load('project/knowledge/MemoryPolicy');
    const { ProjectCodeWorker } = await load('project/knowledge/ProjectCodeWorker');
    const scope = { projectId, threadId, environmentId };
    const git = (...args) => execFileSync('git', args, { cwd: workspaceRoot,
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
        yield* (yield* Sink.EventSinkV2).write({ events: [thread, {
          type: 'message.updated', id: 'user-request', threadId, occurredAt: now,
          payload: {
            id: turn.messageId, threadId, runId: turn.runId, nodeId: null, createdBy: 'user',
            creationSource: 'web', role: 'user', text: turn.text, streaming: false,
            attachments: [], createdAt: now, updatedAt: now,
          },
        }] });
      }), infrastructure);
    }
    await run(Effect.gen(function* () {
      const runtime = yield* Runtime.FeatureRuntime;
      if (process.env.TD_INSTALLED_TEST_DAMAGED === '1') {
        assert.equal(runtime.catalog[0]?.pluginId, identity.pluginId);
        assert.equal(runtime.catalog[0].available, false);
        return;
      }
      assert.equal(runtime.catalog[0]?.available, true);
      const worker = yield* ProjectCodeWorker;
      const result = yield* worker.query(projectId, null, { operation: 'symbols', filePath: path });
      assert.ok(result.nodes.some(row => row.name === 'checkout'));
      const report = yield* inspectImpact(scope, { path });
      assert.equal(report.analysis.state, 'ready');
      const coordinator = yield* ContextCoordinator;
      if (!reopen) {
        assert.equal(report.projectRevision, 0);
        const { digest, worktree } = report.analysis;
        yield* (yield* Domain.DomainCommit).execute({
          ...identity, generation: runtime.catalog[0].generation, domainId: 'knowledge', scope,
          commandName: 'remember', commandVersion: '1', commandId: 'remember-installed', requestId: 'save',
          input: { path, note, digest, worktree, projectRevision: 0 },
        }, principal);
        const rendered = yield* coordinator.deliver(request, Effect.succeed, () => 'uncertain');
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
      const history = yield* (yield* ContextDeliveryStore).query(scope, identity.pluginId, {});
      assert.equal(history.items.length, 1);
      assert.equal(history.items[0].receipt.status, 'accepted');
      assert.deepEqual(history.items[0].receipt.sources, [
        { localId: 'decision-0', sourceId: 'decisions/1', sourceRevision: '1' },
      ]);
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
      // The ranking call shares a worker with code queries.
      const repeated = yield* worker.query(projectId, null, { operation: 'symbols', filePath: path });
      assert.deepEqual(repeated.nodes, result.nodes);
    }));
  });
