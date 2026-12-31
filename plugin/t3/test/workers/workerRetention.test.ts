import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import * as Schema from 'effect/Schema';
import { createWorker } from '../../engine.ts';

const impact = Schema.decodeUnknownSync(Schema.Struct({ reused: Schema.Boolean }));
const input = { path: 'lib.rs', symbol: 'target' };

// A worker serves the registered project and host-selected repositories.
// Count live native owners across all of them through the addon boundary.
function addon() {
  class CodeEngine {
    indexed = 0;
    cancelled = 0;
    closed = 0;
    reject: ((reason: unknown) => void) | undefined;
    constructor(readonly projectId: string, readonly worktree: string) {
      api.owners.push(this);
      api.peak = Math.max(api.peak, ++api.live);
    }
    declarationNames() { throw new Error('This fixture uses impact'); }
    selectProjectCodeV1() { throw new Error('This fixture uses impact'); }
    async index() {
      if (this.closed) throw new Error('Closed owner was reused');
      if (api.pause) {
        api.pause = false;
        await new Promise((resolve, reject) => {
          this.reject = reject;
          assert.ok(api.started);
          api.started();
        });
      }
      this.indexed++;
      return { coverage: {} };
    }
    indexRetained() { return this.index(); }
    async impact() {
      if (this.closed) throw new Error('Closed owner was queried');
      return { sourceDigest: 'fixture', symbols: [], callers: [], tests: [] };
    }
    // The walk that follows uses reaches nothing in a fixture without symbols.
    async reached() {
      if (this.closed) throw new Error('Closed owner was queried');
      return [];
    }
    cancel() {
      this.cancelled++;
      this.reject?.(Object.assign(new Error('Cancelled'), { name: 'AbortError' }));
      this.reject = undefined;
    }
    close() {
      if (!this.closed++) api.live--;
    }
  }
  const api: { owners: CodeEngine[]; live: number; peak: number; pause?: boolean; started?: () => void; CodeEngine: typeof CodeEngine } =
    { owners: [], live: 0, peak: 0, CodeEngine };
  return api;
}

async function fixture(t: TestContext) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-worker-retention-')));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: directory,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' },
  });
  async function repository(name: string) {
    const root = join(directory, name);
    git('init', '-q', root);
    await writeFile(join(root, input.path), 'pub fn target() {}\n');
    git('-C', root, 'add', input.path);
    git('-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', name);
    return root;
  }
  const registered = await repository('registered');
  const api = addon();
  const worker = createWorker({ projectId: 'fixture', workspaceRoot: registered }, api);
  t.onTestFinished(() => worker.close());
  let id = 0;
  const ask = (frame: { worktreePath?: string; repositoryRoot?: string }) => worker.query({ id: ++id, worktreePath: null, input, ...frame });
  return { directory, git, registered, repository, api, worker, ask };
}

test('registered and selected repositories share two retained engines across the worker', async t => {
  const { directory, git, registered, repository, api, worker, ask } = await fixture(t);
  const linked = join(directory, 'linked');
  git('-C', registered, 'worktree', 'add', '-q', '--detach', linked);
  const alpha = await repository('alpha');
  const beta = await repository('beta');
  assert.equal(impact(await ask({})).reused, false);
  assert.equal(impact(await ask({ worktreePath: linked })).reused, false);
  assert.equal(impact(await ask({ repositoryRoot: alpha })).reused, false);
  assert.equal(impact(await ask({ repositoryRoot: beta })).reused, false);
  assert.equal(impact(await ask({ repositoryRoot: alpha })).reused, true);
  assert.equal(impact(await ask({})).reused, false);
  assert.equal(api.owners.length, 5);
  assert.equal(api.peak, 2);
  assert.equal(api.live, 2);
  assert.deepEqual(api.owners.filter(owner => !owner.closed).map(owner => owner.indexed), [1, 1]);
  assert.ok(api.owners.filter(owner => owner.closed).every(owner => owner.closed === 1 && owner.cancelled === 1));

  api.pause = true;
  const started = new Promise<void>(resolve => { api.started = resolve; });
  const pending = ask({ repositoryRoot: beta });
  await started;
  assert.equal(api.owners.length, 6);
  assert.equal(api.live, 2);
  worker.close();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(api.live, 0);
  assert.equal(api.peak, 2);
  assert.ok(api.owners.every(owner => owner.closed === 1 && owner.cancelled === 1));
  await assert.rejects(ask({}), { name: 'AbortError' });
  assert.deepEqual(await ask({ repositoryRoot: alpha }), { state: 'unavailable', cause: 'internal', retryable: false });
  assert.equal(api.owners.length, 6);
});

test('a selected repository reuses the engine the registered reader retained for the same checkout', async t => {
  const { registered, api, ask } = await fixture(t);
  assert.equal(impact(await ask({})).reused, false);
  assert.equal(impact(await ask({ repositoryRoot: registered })).reused, true);
  assert.equal(api.owners.length, 1);
});
