import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from '@rstest/core';
import { pathToFileURL } from 'node:url';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Schema from 'effect/Schema';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import { moor } from '../twoMachines/harbor.mjs';

const scripts = join(import.meta.dirname, '../twoMachines');

// The browser half needs two machines. This runs its agent, its repositories and its host check
// against T3's own ACP adapter, with a real process and a real linked worktree.
test.skipIf(!process.env.T3_ROOT)('the two-machine agent edits the checkout that asked and receives the option chosen for its own request',
  { timeout: 60_000 }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'td-berths-')));
    t.onTestFinished(() => rm(root, { recursive: true, force: true }));
    const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const profile = join(root, 'profile'), harbor = join(root, 'harbor'), worktree = join(root, 'worktree');
    execFileSync(process.execPath, [join(scripts, 'profile.mjs'), profile, join(root, 'repository'), harbor, 'Agent proof'], { env });
    const { defaultRuntimeMode, providerInstances } = JSON.parse(await readFile(join(profile, 'userdata/settings.json'), 'utf8'));

    const t3 = process.env.T3_ROOT;
    assert.ok(t3);
    // These packages export to `import` only, so they are loaded by file.
    const [Harness, Registry, Support, { AcpRegistryDriver }, { resolveSelfInvocation }] = await Promise.all([
      'provider-testing/src/adapterHarness', 'provider-acp-registry/src/testing',
      'provider-acp-registry/src/server/AcpRegistrySupport', 'provider-acp-registry/src/server/driver', 'shared/src/nodeRuntime',
    ].map(name => import(pathToFileURL(resolve(t3, 'packages', name + '.ts')).href)));
    const services = Support.layerFromHost.pipe(Layer.provide(FetchHttpClient.layer), Layer.provideMerge(Harness.testLayer()));

    // The modules are loaded by file, so their service requirements are not typed.
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const adapter = yield* Registry.makeAcpRegistryAdapter({
        selfInvocation: yield* resolveSelfInvocation(), instanceId: 'scripted', environment: env,
        settings: yield* Schema.decodeUnknownEffect(AcpRegistryDriver.configSchema)(providerInstances.scripted.config),
      });
      const turns = new Map();
      /** What T3 does for `thread start`: a checkout, a provider session there and its first turn. */
      const start = (message: string, { branch }: { branch?: string }) => Effect.gen(function* () {
        const cwd = branch ? worktree : harbor, threadId = branch ? 'linked' : 'project';
        if (branch) execFileSync('git', ['worktree', 'add', '-q', '-b', branch, worktree, 'main'], { cwd: harbor, env });
        const session = yield* Harness.open(adapter, { threadId, providerSessionId: 'session-' + threadId, cwd,
          modelSelection: { instanceId: 'scripted', model: 'scripted' }, runtimeMode: defaultRuntimeMode });
        const turn = yield* (yield* session.ensureThread()).startTurn(message);
        turns.set(threadId, { session, turn, request: yield* turn.awaitRequest() });
        return { threadId };
      });
      const run = Effect.runPromiseWith(yield* Effect.context());
      const berths = yield* Effect.promise(() => moor({ base: root,
        machine: { run: async (command: string) => execFileSync('/bin/sh', ['-c', command], { env, encoding: 'utf8' }).trim() },
        thread: (message: string, options: { branch?: string }) => run(start(message, options) as Effect.Effect<{ threadId: string }, unknown>),
      }, 'harbor', 'local'));

      const linked = turns.get('linked'), project = turns.get('project');
      assert.notEqual(linked.request.id, project.request.id);
      for (const [{ session, turn }, cwd] of [[linked, worktree], [project, harbor]]) {
        const edit = session.turnItems(turn).findLast((item: { type: string }) => item.type === 'file_change');
        assert.deepEqual([edit.status, edit.fileName], ['completed', join(cwd, 'quay/berths.ts')]);
      }
      yield* linked.turn.respond({ requestId: linked.request.id, decision: 'accept' });
      assert.equal((yield* linked.turn.awaitTerminal()).status, 'completed');
      assert.match(linked.session.assistantText(linked.turn), /Received library-once\./);
      assert.deepEqual(project.session.terminals(), []);
      yield* Effect.promise(() => berths.check());

      // Answering the other request too must fail the check that the run relies on.
      yield* project.turn.respond({ requestId: project.request.id, decision: 'decline' });
      yield* project.turn.awaitTerminal();
      assert.match(project.session.assistantText(project.turn), /Received library-reject\./);
      yield* Effect.promise(() => assert.rejects(berths.check(), { name: 'AssertionError' }));
    })).pipe(Effect.provide(services)) as Effect.Effect<void, unknown>);
  });
