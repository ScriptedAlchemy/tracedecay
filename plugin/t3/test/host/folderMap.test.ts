import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from '@rstest/core';
import * as Effect from 'effect/Effect';
import { agents } from '../factsFixture.mjs';
import { fixtureHost } from '../fixtureHost.mjs';

test.skipIf(!process.env.T3_ROOT)('a thread maps its plain project folder from T3’s listing, and only that folder',
  { timeout: 60_000 }, async t => {
    const projectId = 'plain-folder-map', threadId = 'thread', workerThread = 'worktree-thread';
    const host = await fixtureHost(t, projectId);
    // The project folder is no checkout. It holds two repositories and a file of its own.
    const roots = { one: join(host.workspaceRoot, 'one'), two: join(host.workspaceRoot, 'two') };
    for (const root of Object.values(roots)) {
      await mkdir(join(root, 'src'), { recursive: true });
      execFileSync('git', ['init', '-q', '--template='], { cwd: root });
      await writeFile(join(root, 'src', 'index.ts'), 'export const value = 1;\n');
    }
    await writeFile(join(host.workspaceRoot, 'notes.txt'), 'plain\n');
    await host.run(Effect.gen(function* () {
      yield* host.createProjectAt(projectId, host.workspaceRoot, Object.entries(roots).map(([name, root]) => ({ path: root, name })));
      yield* (yield* host.Sink.EventSinkV2).write({ events: [
        host.threadCreated({ projectId, threadId }),
        // A thread working in one repository is not working in the project folder.
        host.threadCreated({ projectId, threadId: workerThread }, { worktreePath: roots.one }),
      ] });
    }), host.infrastructure);
    await host.run(Effect.gen(function* () {
      const agents_ = yield* agents(host);
      const read = (thread: string, input: object) => agents_(thread)('checkout-map', { directory: '', offset: 0, branches: false, ...input });
      const map = (input: object = {}) => Effect.map(read(threadId, input), answer => {
        assert.ok(answer.value, JSON.stringify(answer));
        return answer.value;
      });
      const refusal = (thread: string, input: object) => Effect.map(read(thread, input), answer => {
        assert.equal(answer.value, undefined, JSON.stringify(answer));
        return JSON.stringify(answer);
      });

      const folder = yield* map();
      assert.equal(folder.source, 'workspace');
      assert.equal(folder.partial, true);
      assert.deepEqual([folder.head, folder.branch, folder.tips], [null, null, []]);
      assert.deepEqual(folder.entries.map((row: { path: string; repository?: boolean; files: number }) =>
        [row.path, row.repository === true, row.files]), [['one', true, 0], ['two', true, 0], ['notes.txt', false, 1]]);
      assert.equal(folder.count, 1);
      // A plain folder has no Git history or search index, and a repository's entrance is no folder of it.
      assert.match(yield* refusal(threadId, { search: 'notes' }), /invalid-input/);
      assert.match(yield* refusal(threadId, { branches: true }), /invalid-input/);
      assert.match(yield* refusal(threadId, { directory: 'one' }), /missing/);
      // Each repository is still mapped by its own worker, from its ID.
      const { repositories } = (yield* agents_(threadId)('code-repositories', {})).value;
      const one = repositories.find((row: { name: string }) => row.name === 'one').id;
      const repository = yield* map({ repository: one });
      assert.equal(repository.source, undefined);
      assert.deepEqual(repository.entries.map((row: { path: string }) => row.path), ['src']);
      // T3 offers the listing only to a thread working in the project folder.
      const elsewhere = yield* read(workerThread, {});
      assert.notEqual(elsewhere.value?.source, 'workspace', JSON.stringify(elsewhere));
    }));
  });
