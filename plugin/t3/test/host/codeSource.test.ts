import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from '@rstest/core';
import { AuthOrchestrationReadScope } from '@t3tools/contracts';
import * as Effect from 'effect/Effect';
import { saveFact } from '../../src/facts/definition.ts';
import { agents, panel } from '../factsFixture.mjs';
import { fixtureHost } from '../fixtureHost.mjs';
import { hostCode, symbol } from '../hostCodeFixture.mjs';

test.skipIf(!process.env.T3_ROOT)('the thread source tool reads one saved declaration or range only with filesystem access',
  { timeout: 30_000 }, async t => {
    const { host, scope, workspaceRoot } = await hostCode(t);
    await host.run(Effect.gen(function* () {
      const runtime = yield* host.Runtime.FeatureRuntime;
      const tool = runtime.tools.find((row: { declaration: { localId: string } }) => row.declaration.localId === 'code-source');
      assert.ok(tool);
      const { environmentId, threadId } = scope;
      let sequence = 0;
      const invoke = (input: object, principal = host.principal) => runtime.invokeTool({
        name: tool.name, environmentId, threadId, input, requestId: 'source-' + ++sequence,
      }, principal);
      const range = { path: symbol.filePath, startLine: 2, endLine: 2 };
      const viewer = { sessionId: 'viewer', scopes: [AuthOrchestrationReadScope] };
      yield* invoke(range, viewer).pipe(Effect.flip);
      yield* invoke({ ...range, repository: 'foreign' }).pipe(Effect.flip);
      yield* invoke({ ...range, checkoutPath: workspaceRoot }).pipe(Effect.flip);
      const lines = (yield* invoke(range)).value;
      assert.equal(lines.state, 'range');
      assert.equal(lines.checkoutPath, workspaceRoot);
      assert.equal(lines.text, '  return "hello";\n');
      const declaration = (yield* invoke({ symbol: { ...symbol, line: 2 } })).value;
      assert.equal(declaration.state, 'source');
      assert.equal(declaration.digest, lines.digest);
      assert.equal(declaration.text, 'export function greet() {\n  return "hello";\n}\n');
    }));
  });

test.skipIf(!process.env.T3_ROOT)('impact, a cited fact and its check stay with one repository of a folder that holds two',
  { timeout: 60_000 }, async t => {
    const projectId = 'two-repositories', threadId = 'thread';
    const host = await fixtureHost(t, projectId);
    // The project folder is no checkout itself, and both repositories have a file of the same path.
    const path = 'src/index.ts';
    const roots = { one: join(host.workspaceRoot, 'one'), two: join(host.workspaceRoot, 'two') };
    const sources = { one: 'export function first() {}\nexport function caller() { first(); }\n', two: 'export function second() {}\n' };
    for (const name of ['one', 'two'] as const) {
      await mkdir(join(roots[name], 'src'), { recursive: true });
      execFileSync('git', ['init', '-q', '--template='], { cwd: roots[name] });
      await writeFile(join(roots[name], path), sources[name]);
    }
    await host.run(Effect.gen(function* () {
      yield* host.createProjectAt(projectId, host.workspaceRoot, Object.entries(roots).map(([name, root]) => ({ path: root, name })));
      yield* (yield* host.Sink.EventSinkV2).write({ events: [host.threadCreated({ projectId, threadId })] });
    }), host.infrastructure);
    await host.run(Effect.gen(function* () {
      const agent = (yield* agents(host))(threadId);
      const call = (localId: string, input: object) => Effect.map(agent(localId, input), answer => {
        assert.ok(answer.value, localId + ' ' + JSON.stringify(answer));
        return answer.value;
      });
      const { repositories } = yield* call('code-repositories', {});
      const id = (name: string) => repositories.find((row: { name: string }) => row.name === name).id;
      const sha = (text: string) => createHash('sha256').update(text).digest('hex');

      assert.equal((yield* call('impact', { path })).analysis.state, 'repository-required');
      const one = (yield* call('impact', { path, symbol: 'first', repository: id('one') })).analysis;
      assert.deepEqual([one.state, one.worktree, one.digest], ['ready', sha(roots.one), sha(sources.one)]);
      assert.deepEqual(one.callers.map((row: { name: string }) => row.name), ['caller']);
      const two = (yield* call('impact', { path, repository: id('two') })).analysis;
      assert.deepEqual([two.worktree, two.symbols.map((row: { name: string }) => row.name)], [sha(roots.two), ['second']]);

      const file = ({ worktree, digest }: { worktree: string; digest: string }) => ({ type: 'file', path, worktree, digest });
      // An agent may only save during a run of its thread, which this host does not start.
      const save = panel(host, { environmentId: host.environmentId, projectId, threadId });
      yield* save(saveFact, { kind: 'note', statement: 'Both entry points stay public.', memoryRevision: 0, citations: [file(one), file(two)] }, 'save');
      const states = Effect.map(call('memory-search', { query: 'entry points' }), found =>
        found.items[0].citations.map((citation: { state: string }) => citation.state));
      assert.deepEqual(yield* states, ['matching', 'matching']);
      yield* Effect.promise(() => writeFile(join(roots.two, path), 'export function renamed() {}\n'));
      assert.deepEqual(yield* states, ['matching', 'changed']);
    }));
  });
