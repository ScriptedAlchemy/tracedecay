import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, rs, type TestContext } from '@rstest/core';
import * as Schema from 'effect/Schema';
import { createReader } from '../../engine.ts';
import { Survey } from '../../src/core/survey.ts';

const impact = Schema.decodeUnknownSync(Schema.Struct({
  state: Schema.String, reused: Schema.optionalKey(Schema.Boolean),
}));

const require = createRequire(import.meta.url);
const input = { path: 'lib.rs', symbol: 'target' };

// Observe owner lifecycle through the existing addon boundary. Repository
// identity, capture, verification, worktree selection and cache policy are real.
async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'tracedecay-retention-'));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, 'main');
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: directory,
    // Use the reader's system Git for setup too. Otherwise a PATH override can
    // leave its first launch to the time-bounded checkout identity check.
    env: { SystemRoot: process.env.SystemRoot, GIT_NO_LAZY_FETCH: '1', GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' },
  });
  git('init', '-q', root);
  await writeFile(join(root, input.path), 'pub fn target() {}\n');
  git('-C', root, 'add', input.path);
  git('-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  const adapter = join(directory, 'addon.cjs');
  await writeFile(adapter, `
    exports.owners = [];
    exports.catalog = () => ({ revision: 'fixture', languages: [
      { name: 'typescript', extensions: ['ts'] }, { name: 'rust', extensions: ['rs'] },
    ] });
    exports.CodeEngine = class {
      constructor() {
        this.indexed = 0;
        this.cancelled = 0;
        this.closed = 0;
        exports.owners.push(this);
      }
      declarationNames() { throw new Error('This fixture uses impact'); }
      selectProjectCodeV1() { throw new Error('This fixture uses impact'); }
      async index() {
        if (this.closed) throw new Error('Closed owner was reused');
        if (exports.pause) {
          exports.pause = false;
          await new Promise((resolve, reject) => {
            this.reject = reject;
            exports.started();
          });
        }
        this.indexed++;
        return { coverage: { notRead: [] } };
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
      close() { this.closed++; }
    };
  `);
  const api: { owners: { indexed: number; closed: number; cancelled: number }[]; pause?: boolean; started?: () => void } = require(adapter);
  const reader = createReader({ workspaceRoot: root, projectId: 'fixture' }, adapter);
  t.onTestFinished(() => reader.close());
  await reader.ready;
  function linked(name: string) {
    const path = join(directory, name);
    git('-C', root, 'worktree', 'add', '-q', '--detach', path);
    return path;
  }
  return { directory, root, git, api, reader, linked };
}

test('worktree aliases share an owner and eviction closes the least recently used checkout', async t => {
  const { directory, api, reader, linked } = await fixture(t);
  const second = linked('second');
  const third = linked('third');
  const first = impact(await reader.query(null, input));
  assert.equal(first.state, 'ready');
  assert.equal(first.reused, false);
  assert.equal(impact(await reader.query(second, input)).reused, false);
  const [mainOwner, secondOwner] = api.owners;
  assert.ok(mainOwner && secondOwner);
  const alias = join(directory, 'alias');
  await symlink(second, alias, 'dir');
  assert.equal(impact(await reader.query(alias, input)).reused, true);
  assert.equal(secondOwner.indexed, 1);
  assert.equal(api.owners.length, 2);
  assert.equal(impact(await reader.query(null, input)).reused, true);
  assert.equal(impact(await reader.query(third, input)).reused, false);
  assert.equal(secondOwner.closed, 1);
  assert.equal(secondOwner.cancelled, 1);
  assert.equal(mainOwner.closed, 0);
  assert.equal(impact(await reader.query(null, input)).reused, true);
  const thirdOwner = api.owners.at(-1);
  assert.ok(thirdOwner);
  assert.equal(impact(await reader.query(second, input)).reused, false);
  assert.equal(thirdOwner.closed, 1);
  assert.equal(api.owners.filter(owner => !owner.closed).length, 2);
  await reader.close();
  await reader.close();
  assert.ok(api.owners.every(owner => owner.closed === 1 && owner.cancelled === 1));
});

test('removing a retained worktree releases it and leaves its peer warm', async t => {
  const { git, api, reader, linked } = await fixture(t);
  const second = linked('second');
  await reader.query(null, input);
  await reader.query(second, input);
  const [mainOwner, secondOwner] = api.owners;
  assert.ok(mainOwner && secondOwner);
  git('-C', second, 'worktree', 'remove', second);
  assert.equal(impact(await reader.query(second, input)).state, 'unavailable');
  assert.equal(secondOwner.closed, 1);
  assert.equal(impact(await reader.query(null, input)).reused, true);
  assert.equal(mainOwner.closed, 0);
});

test('a replacement Git directory denies only that linked checkout', async t => {
  const { directory, git, api, reader, linked } = await fixture(t);
  const second = linked('second');
  await reader.query(null, input);
  await reader.query(second, input);
  const [mainOwner, secondOwner] = api.owners;
  assert.ok(mainOwner && secondOwner);
  const foreign = join(directory, 'foreign');
  git('init', '-q', foreign);
  await rename(join(second, '.git'), join(directory, 'previous-git-link'));
  await rename(join(foreign, '.git'), join(second, '.git'));
  assert.equal(impact(await reader.query(second, input)).state, 'unavailable');
  assert.equal(secondOwner.closed, 1);
  assert.equal(impact(await reader.query(null, input)).reused, true);
  assert.equal(mainOwner.closed, 0);
});

test('replacing the registered repository releases all retained worktrees', async t => {
  const { directory, root, git, api, reader, linked } = await fixture(t);
  const second = linked('second');
  await reader.query(null, input);
  await reader.query(second, input);
  const foreign = join(directory, 'foreign');
  git('init', '-q', foreign);
  await writeFile(join(foreign, input.path), 'pub fn foreign() {}\n');
  await rename(root, join(directory, 'previous-main'));
  await rename(foreign, root);
  assert.equal(impact(await reader.query(null, input)).state, 'unavailable');
  assert.equal(impact(await reader.query(second, input)).state, 'unavailable');
  assert.ok(api.owners.every(owner => owner.closed === 1));
});

test('reader close cancels active indexing and releases every retained owner', async t => {
  const { root, api, reader, linked } = await fixture(t);
  const second = linked('second');
  await reader.query(null, input);
  await reader.query(second, input);
  await writeFile(join(root, input.path), 'pub fn target() {}\npub fn changed() {}\n');
  api.pause = true;
  const started = new Promise<void>(resolve => { api.started = resolve; });
  const pending = reader.query(null, input);
  await started;
  assert.equal(impact(await reader.query(second, input)).state, 'unavailable');
  reader.close();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.ok(api.owners.every(owner => owner.closed === 1 && owner.cancelled === 1));
  await assert.rejects(reader.query(null, input), { name: 'AbortError' });
});

test('closing during the last source read prevents a temporary places index', async t => {
  const { root, api, reader } = await fixture(t);
  const environmentId = 'fixture';
  const { checkoutId, head } = Schema.decodeUnknownSync(Survey)(await reader.query(null, {
    survey: { environmentId, directory: '', offset: 0, branches: false },
  }));
  const original = fs.open;
  const file = await fs.realpath(join(root, input.path));
  const open = rs.spyOn(fs, 'open').mockImplementation(async (path, ...args) => {
    const handle = await original(path, ...args);
    if (path === file) reader.close();
    return handle;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(reader.query(null, {
      worldPlaces: { environmentId, checkoutId, head, path: input.path },
    }), { name: 'AbortError' });
    assert.equal(api.owners.length, 0);
  } finally {
    open.mockRestore();
    syncBuiltinESMExports();
  }
});
