import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import * as Effect from 'effect/Effect';
import { repositoryIdentity } from '../engine.mjs';
import { checkoutIdentity } from '../src/core/standaloneIdentity.ts';

// Real disposable Git repositories for the physical identity contract:
// linked worktrees share a project, symlink aliases resolve to the same
// checkout, recreation at one path rotates the identity, and independent
// clones of one remote do not share scope.

const exec = promisify(execFile);

const gitEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
};

const identityOf = root => Effect.runPromise(checkoutIdentity(root));

async function git(cwd, ...args) {
  const { stdout } = await exec('git', args, { cwd, env: gitEnv });
  return stdout.trim();
}

const commit = (cwd, message) => git(
  cwd,
  '-c', 'user.name=Team 8 Test',
  '-c', 'user.email=team8-test@example.invalid',
  'commit', '-q', '-m', message,
);

async function scratch(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'standalone-identity-repos-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function makeRepository(parent, name) {
  const root = join(parent, name);
  await mkdir(root, { recursive: true });
  await git(root, 'init', '-q', '-b', 'main');
  await writeFile(join(root, 'README.md'), `# ${name}\n`);
  await git(root, 'add', 'README.md');
  await commit(root, `initial ${name}`);
  return realpath(root);
}

test('a linked worktree shares the project id but keeps its own checkout id', async t => {
  const parent = await scratch(t);
  const main = await makeRepository(parent, 'main');
  const linkedPath = join(parent, 'linked');
  await git(main, 'worktree', 'add', '-q', linkedPath, '-b', 'linked-work');
  const linked = await realpath(linkedPath);

  const mainIdentity = await identityOf(main);
  const linkedIdentity = await identityOf(linked);

  assert.equal(mainIdentity.root, main);
  assert.equal(linkedIdentity.root, linked);
  assert.notEqual(main, linked);

  // The shared Git common directory is the project anchor. A path-only
  // scheme would hash the two different worktree paths and split them.
  assert.equal(
    mainIdentity.commonDirectory,
    linkedIdentity.commonDirectory,
    'main and linked worktree resolve to one common Git directory',
  );
  assert.equal(
    mainIdentity.projectId,
    linkedIdentity.projectId,
    'linked worktree belongs to the same project as the main checkout',
  );
  assert.notEqual(
    mainIdentity.checkoutId,
    linkedIdentity.checkoutId,
    'each working tree has a distinct checkout identity',
  );

  // The project key must match the decision-history key in engine.mjs for
  // both the main checkout and the linked worktree.
  assert.equal(mainIdentity.projectId, await repositoryIdentity(main));
  assert.equal(linkedIdentity.projectId, await repositoryIdentity(linked));
});

test('a symlink alias yields deepEqual identity to the direct path', async t => {
  const parent = await scratch(t);
  const root = await makeRepository(parent, 'target-repo');
  const alias = join(parent, 'link-alias');
  await symlink(root, alias);

  const direct = await identityOf(root);
  const viaAlias = await identityOf(alias);

  assert.equal(viaAlias.root, await realpath(alias), 'the alias root is canonicalized');
  assert.equal(viaAlias.root, root, 'the alias resolves to the target realpath');
  assert.notEqual(viaAlias.root, alias);
  assert.deepEqual(viaAlias, direct, 'alias and direct path name one physical checkout');
});

test('deleting and re-initializing at the same path rotates both identities', async t => {
  const parent = await scratch(t);
  const root = await makeRepository(parent, 'reborn-repo');
  const before = await identityOf(root);

  await rm(root, { recursive: true, force: true });
  await mkdir(root, { recursive: true });
  await git(root, 'init', '-q', '-b', 'main');
  await writeFile(join(root, 'README.md'), 'reborn repository\n');
  await git(root, 'add', 'README.md');
  await commit(root, 'reborn initial');

  const after = await identityOf(root);

  // The path strings are unchanged; only the physical directory stamps move.
  assert.equal(after.root, before.root, 'same checkout path after recreation');
  assert.equal(after.commonDirectory, before.commonDirectory, 'same conventional common-dir path');
  assert.notEqual(
    after.projectId,
    before.projectId,
    'a recreated common directory is a new project despite the same path',
  );
  assert.notEqual(
    after.checkoutId,
    before.checkoutId,
    'a recreated checkout directory is a new checkout despite the same path',
  );
});

test('two independent clones of one local remote get distinct identities', async t => {
  const parent = await scratch(t);
  const source = await makeRepository(parent, 'source-repo');
  const remote = join(parent, 'remote.git');
  await git(parent, 'clone', '-q', '--bare', source, remote);

  const cloneAPath = join(parent, 'clone-a');
  const cloneBPath = join(parent, 'clone-b');
  await git(parent, 'clone', '-q', remote, cloneAPath);
  await git(parent, 'clone', '-q', remote, cloneBPath);
  const cloneA = await realpath(cloneAPath);
  const cloneB = await realpath(cloneBPath);

  const identityA = await identityOf(cloneA);
  const identityB = await identityOf(cloneB);
  const sourceIdentity = await identityOf(source);

  assert.equal(identityA.root, cloneA);
  assert.equal(identityB.root, cloneB);
  assert.notEqual(identityA.commonDirectory, identityB.commonDirectory);
  assert.notEqual(
    identityA.projectId,
    identityB.projectId,
    'separate clones have separate physical project identities',
  );
  assert.notEqual(
    identityA.checkoutId,
    identityB.checkoutId,
    'separate clones have separate checkout identities',
  );

  assert.notEqual(identityA.projectId, sourceIdentity.projectId);
  assert.notEqual(identityB.projectId, sourceIdentity.projectId);
  assert.notEqual(identityA.checkoutId, sourceIdentity.checkoutId);
  assert.notEqual(identityB.checkoutId, sourceIdentity.checkoutId);
  assert.equal(identityA.projectId, await repositoryIdentity(cloneA), 'clones keep the decision-history key');
  assert.equal(identityB.projectId, await repositoryIdentity(cloneB));
});
