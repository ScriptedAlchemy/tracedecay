import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import { AuthOrchestrationReadScope, type ServerProviderSkill, type ThreadId } from '@t3tools/contracts';
import * as Context from 'effect/Context';
import * as McpSchema from 'effect/ai/McpSchema';
import * as McpServer from 'effect/ai/McpServer';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { remember } from '../../src/impact.ts';
import { identity } from '../../src/schema.ts';
import { fixtureHost, serverImports } from '../fixtureHost.mjs';

type Scope = { environmentId: string; projectId: string; threadId: string };
type Report = { analysis: unknown; decisions: unknown };
type Named = { name: string };
type Issue = { id: string; key: string };
type Value = {
  entries: { path: string; files: number }[]; branch: string; checkoutId: string; attention: object[]; approvals: number;
  incomplete: boolean; state: string; partial: boolean; issues: Issue[];
};

async function workspace(t: TestContext, backgroundCount: number) {
  const projectId = 'fixture-project';
  const host = await fixtureHost(t, projectId);
  const { run, infrastructure, createProject, threadCreated, inspectImpact, readRoster, workspaceRoot,
    Sink, Workers, environmentId, linkKey } = host;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: workspaceRoot,
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  git('init', '-q', '-b', 'main');
  const edit = (version: number) => writeFile(join(workspaceRoot, 'src/lib.rs'),
    'mod consumer;\npub fn target() -> i32 { ' + version + ' }\n');
  await edit(1);
  await writeFile(join(workspaceRoot, 'src/consumer.rs'),
    'use crate::target;\npub fn caller() -> i32 { target() }\n#[test]\nfn reaches() { assert_eq!(caller(), 1); }\n');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'start');
  const threadId = 'fixture-thread';
  const scope = { environmentId, projectId, threadId };
  const sibling = { ...scope, threadId: 'sibling' };
  const background = Object.fromEntries(Array.from({ length: backgroundCount }, (_, i) => ['worker-' + i, 'Fixture']));
  const now = DateTime.makeUnsafe('2026-12-01T00:00:00Z');
  const iso = DateTime.formatIso(now);
  // Fill a page by bytes. A cold scan of 33 separate Git identities can
  // exhaust the deadline before this cursor test reaches the archive.
  const issues = Array.from({ length: 20 }, (_, i) => ({
    tracker: 'github', host: 'github.com', projectId, scope: 'example/background', key: String(i + 1),
    displayKey: '#' + (i + 1), title: 'Background issue '.repeat(48).trim(), linkedAt: iso, source: 'manual',
    url: 'https://github.com/example/background/issues/' + (i + 1),
  }));
  const seed = Effect.gen(function* () {
    const sink = yield* Sink.EventSinkV2;
    yield* createProject;
    yield* sink.write({ events: [
      threadCreated(scope, {
        issues: [{
          tracker: 'github', host: 'github.com', projectId, scope: 'example/fixture', key: '7',
          title: 'Keep the orchard watered', displayKey: '#7', linkedAt: iso, source: 'manual',
          url: 'https://github.com/example/fixture/issues/7',
        }],
        pullRequests: [{
          ...linkKey, url: 'https://github.com/example/fixture/pull/7', source: 'manual',
          linkedAt: iso, snapshot: null, stack: null,
        }],
      }),
      threadCreated(sibling),
      ...Object.keys(background).map(threadId => threadCreated({ projectId, threadId }, { issues })),
    ] });
  });
  const path = 'src/lib.rs';
  const inspect = (scope: Scope) => inspectImpact(scope, { path, symbol: 'target' });
  const read = inspect(scope);
  const expectRoster = (names: Record<string, string>, links?: string[][]) => Effect.gen(function* () {
    const workers = yield* Workers.FeatureProjectWorkers;
    // The worker rests up to five seconds between reads, so a busy machine needs more than two of them.
    const end = performance.now() + 30000;
    const expected = Object.entries({ ...names, ...background }).sort();
    while (true) {
      const { outcome, first } = yield* readRoster();
      const actual = 'threads' in outcome ? outcome.threads.map(row => [row.threadId, row.actors[0]?.name]).sort() : undefined;
      const actor = 'threads' in outcome ? outcome.threads.find(row => row.threadId === threadId)?.actors[0] : undefined;
      const keys = actor?.work?.map(item => [item.kind, item.scope, item.key]) ?? [];
      if (outcome.status === 'complete' && JSON.stringify(actual) === JSON.stringify(expected) &&
        (!links || JSON.stringify(keys) === JSON.stringify(links))) {
        if (links) {
          assert.equal(actor?.checkout?.branch, 'main');
          assert.ok(!JSON.stringify(actor).includes(workspaceRoot));
          assert.ok('threads' in outcome);
          for (const row of outcome.threads) {
            if (row.threadId === threadId) continue;
            const work = row.actors[0]?.work ?? [];
            assert.equal(work.length, row.threadId === sibling.threadId ? 0 : issues.length);
            assert.ok(work.every(item => item.kind === 'issue' && item.scope === 'github.com/example/background'));
          }
        }
        return first as { value: { next?: unknown } } | undefined;
      }
      if (performance.now() > end || outcome.status === 'failed') {
        console.log(JSON.stringify({ status: outcome.status, state: 'state' in outcome ? outcome.state : undefined,
          actual, expected, workers: workers.statuses() }));
        assert.equal(outcome.status, 'complete');
        assert.deepEqual(actual, expected);
        assert.deepEqual(keys, links);
        assert.fail('Roster did not converge');
      }
      // Match the panel after activity. Each saved page rechecks membership while the worker catches up.
      yield* Effect.sleep('250 millis');
    }
  });
  await run(seed, infrastructure);
  return { host, projectId, threadId, scope, sibling, now, path, edit, inspect, read, expectRoster };
}

// Archiving the lead must invalidate the continuation even when the remaining rows still span pages.
test.skipIf(!process.env.T3_ROOT)('an archived thread invalidates the roster cursor and returns on restore',
  { timeout: 60000 }, async t => {
    const { host, threadId, now, expectRoster } = await workspace(t, 4);
    const { run, Projection, Sink, readRoster } = host;
    await run(Effect.gen(function* () {
      const source = yield* (yield* Projection.ProjectionStoreV2).getThread(threadId);
      const sink = yield* Sink.EventSinkV2;
      const beforeArchive = yield* expectRoster({ [threadId]: 'Fixture', sibling: 'Fixture' },
        [['pr', 'example/fixture', '#7'], ['issue', 'github.com/example/fixture', '#7']]);
      assert.ok(beforeArchive?.value.next);
      yield* sink.write({ events: [{
        id: 'archive', type: 'thread.archived', threadId, occurredAt: now, payload: { ...source, archivedAt: now },
      }] });
      yield* expectRoster({ sibling: 'Fixture' });
      const resumed = (yield* readRoster(beforeArchive)).outcome;
      assert.ok(resumed.status === 'complete');
      assert.equal(resumed.attempts, 2);
      assert.equal(resumed.threads.length, 5);
      assert.ok(resumed.pages > 1);
      assert.equal(resumed.threads.some(row => row.threadId === threadId), false);
      yield* sink.write({ events: [{
        id: 'restore', type: 'thread.unarchived', threadId, occurredAt: now, payload: source,
      }] });
      yield* expectRoster({ [threadId]: 'Fixture', sibling: 'Fixture' });
    }));
  });

test.skipIf(!process.env.T3_ROOT)('emitted T3 workspace serves project evidence and the selected analysis capabilities',
  { timeout: 60000 }, async t => {
    const { host, projectId, threadId, scope, sibling, now, path, edit, inspect, read, expectRoster } = await workspace(t, 0);
    const { run, infrastructure, readRoster, workspaceRoot, resources, Sink, Domain, Runtime, Projection,
      principal, environmentId, linkKey, providerReads, issueReads } = host;
    const { load } = serverImports();
    const Mcp = await load('mcp/McpHttpServer');
    const { McpInvocationContext } = await load('mcp/McpInvocationContext');
    const { ThreadManagementService } = await load('orchestration-v2/ThreadManagementService');
    const packs = await load('skillPacks/SkillPacks');
    const binding = await load('skillPacks/SkillPackHost');
    const { dependencies } = await load('skillPacks/SkillPacks.testkit');
    const settings = await load('serverSettings');
    const skills = packs.layer.pipe(Layer.provideMerge(binding.layer),
      Layer.provide(dependencies(host.cacheRoot, [], settings.layerTest())));
    const checkSkills = Effect.gen(function* () {
      yield* packs.bindFeatureRuntime(yield* Runtime.FeatureRuntime);
      const service = yield* packs.SkillPacks;
      const catalog: readonly ServerProviderSkill[] | undefined = yield* service.catalog;
      const shipped = readdirSync(join(import.meta.dirname, '../../../skills'), { withFileTypes: true })
        .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'));
      for (const { name } of shipped) {
        const skill = catalog?.find(entry => entry.name === 'tracedecay:' + name);
        assert.ok(skill?.enabled && skill.userInvocationOnly, name);
        const file = `skills/${name}/SKILL.md`;
        assert.deepEqual(readFileSync(skill.path), readFileSync(join(import.meta.dirname, '../..', file)));
        const { text } = yield* service.expandComposer({
          projectId, text: '$' + skill.name, records: [], supportsOrchestrationTools: false,
        }, { createdBy: 'user' });
        assert.ok(text.includes(file), text);
      }
    }).pipe(Effect.provide(skills));
    if (resources.length === 0) {
      assert.ok(!process.env.CI, 'CI must test a build with the engine. Build with --engine.');
      console.log('Squad-only build. Native worktree checks require --engine.');
      await run(Effect.gen(function* () {
        yield* checkSkills;
        assert.equal((yield* read).analysis.state, 'unavailable');
        yield* expectRoster({ [threadId]: 'Fixture', sibling: 'Fixture' });
      }));
      return;
    }
    assert.deepEqual(resources.map((entry: { localId: string }) => entry.localId), ['engine', 'addon']);
    const first = await run(Effect.gen(function* () {
      yield* checkSkills;
      const runtime = yield* Runtime.FeatureRuntime;
      const domain = yield* Domain.DomainCommit;
      const start = performance.now();
      const initial = yield* read;
      const cold = performance.now();
      assert.equal(initial.analysis.state, 'ready');
      assert.deepEqual(initial.analysis.callers.map((row: Named) => row.name), ['caller']);
      assert.deepEqual(initial.analysis.tests.map((row: Named) => row.name), ['reaches']);
      const warm = yield* read;
      console.log('Two Rust files. First read ' + Math.round(cold - start) + ' ms. Warm read ' + Math.round(performance.now() - cold) + ' ms.');
      assert.equal(initial.analysis.reused, false);
      assert.equal(warm.analysis.reused, true);
      const denied = yield* runtime.invoke({ ...identity, generation: runtime.catalog[0].generation,
        operationId: 'impact', operationVersion: '1', requestId: 'without-filesystem',
        scope, input: { path } }, { sessionId: 'viewer', scopes: [AuthOrchestrationReadScope] });
      assert.equal(denied.value.analysis.state, 'unavailable');
      const tool = runtime.tools.find((tool: { declaration: { localId: string }; name: string }) => tool.declaration.localId === 'impact');
      const projections = yield* Projection.ProjectionStoreV2;
      const mcp = yield* Layer.build(Mcp.layerFeatureToolkit.pipe(
        Layer.provide(Layer.succeed(Runtime.FeatureRuntime, runtime)),
        Layer.provideMerge(Mcp.layerInProcessMcpServer),
        Layer.provide(Layer.mock(ThreadManagementService)({
          getThreadShell: (id: ThreadId) => projections.getThreadShell(id).pipe(Effect.orDie),
        })),
      ));
      const server = Context.get(mcp, McpServer.McpServer);
      const clientInfo = { name: 'tracedecay-proof', version: '1' };
      const protocolVersion = '2025-06-18';
      const client = McpSchema.McpServerClient.of({
        clientId: 1, protocolVersion, clientCapabilities: {}, clientInfo,
        initializePayload: { protocolVersion, capabilities: {}, clientInfo },
        getClient: Effect.die('Unexpected client callback'),
      });
      const call = (extra = {}) => server.callTool({
        name: tool.name, arguments: { threadId, input: { path, symbol: 'target', ...extra } },
      }).pipe(
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.provideService(McpInvocationContext, {
          environmentId, capabilities: new Set(['orchestration']), issuedAt: 0, requestNamespace: 'td-proof',
          client: { sessionId: 'fixture', label: 'Fixture', access: 'read-only' },
        }),
        Effect.map(response => {
          assert.notEqual(response.isError, true);
          return JSON.parse(response.content.find(row => row.type === 'text')?.text ?? '').value;
        }),
      );
      assert.equal((yield* call()).analysis.state, 'unavailable');
      const authorized = () => runtime.invokeTool({
        name: tool.name, threadId, environmentId, requestId: 'authorized-impact', input: { path, symbol: 'target' },
      }, principal).pipe(Effect.map((result: { value: unknown }) => result.value as Report));
      assert.deepEqual((yield* authorized()).analysis, warm.analysis);
      assert.equal(providerReads(), 0);
      const withChecks = () => call({ linkedPullRequest: linkKey });
      const checked = yield* withChecks();
      assert.equal(checked.linkedChecks.state, 'observed');
      assert.equal(checked.linkedChecks.comparedToLocalCommit, 'unknown');
      assert.equal(checked.linkedChecks.incomplete, true);
      assert.deepEqual(checked.linkedChecks.counts, [
        { status: 'failure', count: 1 }, { status: 'action-required', count: 1 }, { status: 'pending', count: 1 },
      ]);
      assert.equal(checked.linkedChecks.observedAt, 123);
      assert.equal(providerReads(), 1);
      const invokeRead = (operationId: string, scope: object, input: object) => runtime.invoke({
        ...identity, generation: runtime.catalog[0].generation, operationId,
        operationVersion: '1', requestId: 'check-' + operationId, scope, input,
      }, principal).pipe(Effect.map((r: { value: unknown }) => r.value as Value));
      const rootScope = { type: 'project', environmentId, projectId };
      const query = { directory: '', offset: 0, branches: false };
      const map = yield* invokeRead('project-map', rootScope, query);
      assert.equal(map.entries.find((entry: { path: string }) => entry.path === 'src')?.files, 2);
      assert.equal(map.branch, 'main');
      assert.equal((yield* invokeRead('checkout-map', scope, query)).checkoutId, map.checkoutId);
      assert.equal(JSON.stringify(map).includes(workspaceRoot), false);
      // Without file access both maps refuse by type, so the page can tell it from a checkout it could not read.
      for (const [operationId, mapScope] of [['project-map', rootScope], ['checkout-map', scope]] as const) {
        const denied = yield* runtime.invoke({ ...identity, generation: runtime.catalog[0].generation,
          operationId, operationVersion: '1', requestId: 'denied-' + operationId, scope: mapScope, input: query },
        { ...principal, scopes: [AuthOrchestrationReadScope] }).pipe(Effect.flip);
        assert.equal(denied.code, 'plugin-error');
        assert.deepEqual(denied.pluginError, { state: 'forbidden' });
      }
      const checks = yield* invokeRead('boat-checks', scope, linkKey);
      assert.deepEqual(checks.attention, [
        { name: 'unit', status: 'failure' }, { name: 'publish', status: 'action-required' },
      ]);
      assert.equal(checks.approvals, 1);
      assert.ok(!JSON.stringify(checks).includes('private details'));
      assert.equal(checks.incomplete, true);
      assert.equal((yield* invokeRead('boat-checks', sibling, linkKey)).state, 'unlinked');
      assert.equal(providerReads(), 2);
      const { worktree, digest } = initial.analysis;
      const command = { ...identity, generation: runtime.catalog[0].generation, domainId: 'knowledge',
        scope, commandName: remember.localId, commandVersion: remember.version, commandId: 'remember-1', requestId: 'save-1',
        input: { path, digest, worktree, note: 'Keep the return value stable', projectRevision: initial.projectRevision } };
      const saved = yield* domain.execute(command, principal);
      const replay = yield* domain.execute({ ...command, requestId: 'retry-1' }, principal);
      assert.equal(replay.replayed, true);
      assert.equal(replay.revision, saved.revision);
      assert.deepEqual(replay.value, saved.value);
      assert.deepEqual(saved.value, { decisionRevision: initial.projectRevision + 1 });
      const conflict = yield* domain.execute({ ...command, commandId: 'different-command',
        requestId: 'stale-revision', input: { ...command.input, note: 'Do not overwrite the decision' } }, principal)
        .pipe(Effect.flip);
      assert.equal(conflict.code, 'conflict');
      const cited = yield* read;
      assert.equal(cited.decisions[0]?.note, command.input.note);
      assert.equal(cited.decisions.length, 1);
      assert.equal(cited.decisions[0]?.threadId, threadId);
      assert.equal(cited.decisions[0]?.source, 'matching');
      const agent = yield* authorized();
      assert.deepEqual(agent.decisions, cited.decisions);
      yield* Effect.promise(() => edit(2));
      const updated = yield* read;
      assert.equal(updated.decisions[0]?.source, 'changed');
      assert.equal(updated.analysis.head, initial.analysis.head);
      assert.notEqual(updated.analysis.generation, initial.analysis.generation);
      const source = yield* projections.getThread(threadId);
      const sink = yield* Sink.EventSinkV2;
      yield* expectRoster({ [threadId]: 'Fixture', sibling: 'Fixture' },
        [['pr', 'example/fixture', '#7'], ['issue', 'github.com/example/fixture', '#7']]);
      assert.equal(issueReads(), 0);
      const orchard = yield* invokeRead('open-issues', { type: 'project', projectId, environmentId }, {});
      assert.equal(issueReads(), 1);
      assert.equal(orchard.partial, true);
      assert.deepEqual(orchard.issues.map((i: Issue) => i.key), ['#7', '#8']);
      const current = (yield* readRoster()).outcome;
      assert.ok('threads' in current);
      const actor = current.threads.find(row => row.threadId === threadId)?.actors[0];
      assert.ok(actor?.work);
      assert.equal(orchard.issues[0]!.id, actor.work.find(w => w.kind === 'issue')!.id);
      assert.ok(!JSON.stringify(orchard).includes('private'));
      yield* sink.write({ events: [{
        id: 'unlink', type: 'thread.metadata-updated', threadId, occurredAt: now,
        payload: { ...source, issues: [], pullRequests: [] },
      }] });
      yield* expectRoster({ [threadId]: 'Fixture', sibling: 'Fixture' }, []);
      assert.equal((yield* withChecks()).linkedChecks.state, 'unlinked');
      assert.equal((yield* invokeRead('boat-checks', scope, linkKey)).state, 'unlinked');
      assert.equal(providerReads(), 2);
      yield* sink.write({ events: [{
        id: 'source-removed', type: 'thread.deleted', threadId, occurredAt: now,
        payload: { ...source, pullRequests: [], deletedAt: now },
      }] });
      yield* expectRoster({ sibling: 'Fixture' });
      const fromSibling = yield* inspect(sibling);
      assert.deepEqual(fromSibling.decisions, updated.decisions);
      assert.equal(((yield* read.pipe(Effect.flip)) as { code: string }).code, 'invalid-scope');
      return updated;
    }));
    await edit(3);
    await run(Effect.gen(function* () {
      const source = yield* (yield* Projection.ProjectionStoreV2).getThread(sibling.threadId);
      yield* (yield* Sink.EventSinkV2).write({ events: [{
        id: 'offline', type: 'thread.metadata-updated', threadId: sibling.threadId, occurredAt: now,
        payload: { ...source, title: 'Changed offline' },
      }] });
    }), infrastructure);
    await run(Effect.gen(function* () {
      yield* expectRoster({ sibling: 'Changed offline' });
      const reopened = yield* inspect(sibling);
      assert.notEqual(reopened.analysis.digest, first.analysis.digest);
      assert.equal(reopened.analysis.reused, false);
      assert.equal(reopened.decisions[0]?.source, 'changed');
      yield* Effect.promise(() => rm(join(workspaceRoot, path)));
      const removed = yield* inspect(sibling);
      assert.equal(removed.analysis.state, 'missing');
      assert.equal(removed.decisions[0]?.source, 'unavailable');
    }));
  });
