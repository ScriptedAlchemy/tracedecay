import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from '@rstest/core';
import * as DateTime from 'effect/DateTime';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import { selectDecisionContext } from '../../src/recall/context.ts';

const path = 'src/lib.rs';
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const run = Effect.runPromise;

test('recall and Scout select cited decisions from the requested Git worktree', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-context-policy-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const main = join(root, 'main');
  const linked = join(root, 'linked');
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args], {
    cwd: root,
    env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  git('init', '-q', '--template=', main);
  await mkdir(join(main, 'src'));
  await writeFile(join(main, path), 'pub fn from_main() {}\n');
  git('-C', main, 'add', path);
  git('-C', main, 'commit', '-qm', 'Fixture project');
  git('-C', main, 'worktree', 'add', '-q', '--detach', linked, 'HEAD');
  await writeFile(join(linked, path), 'pub fn from_linked() {}\n');
  const checkout = { worktree: digest(linked), evidenceRevision: 'evidence-2' };
  const activeDigest = digest(await readFile(join(linked, path)));
  const older = {
    path, worktree: checkout.worktree, revision: 1, note: 'Older linked decision', digest: activeDigest,
    threadId: 'author', authoredAt: '2026-12-12T21:00:00Z',
  };
  const latest = { ...older, revision: 2, note: 'Current linked decision' };
  const foreign = {
    ...latest, worktree: digest(main), revision: 3, note: 'Main decision',
    digest: digest(await readFile(join(main, path))),
  };
  const edit = { id: 'edit', path, completedAt: DateTime.makeUnsafe(Date.now() - 1_000), checkout };
  const sources = {
    readScoutEdit: Effect.succeed(edit),
    readDecisions: (file: string) => {
      assert.equal(file, path);
      return Effect.succeed({ revision: 3, items: [older, foreign, latest] });
    },
  };
  assert.deepEqual(await run(selectDecisionContext({ checkout, intent: { kind: 'recall', path } }, sources)), {
    state: 'selected', checkout, projectRevision: 3, decisions: [latest, older],
  });
  assert.deepEqual(await run(selectDecisionContext({
    checkout, intent: { kind: 'scout', requestedAt: DateTime.makeUnsafe(Date.now()) },
  }, sources)), {
    state: 'selected', checkout, projectRevision: 3, decisions: [latest], edit,
  });
});

test('Scout distinguishes stale edits from missing and expired observations', async () => {
  const checkout = { worktree: 'current-worktree', evidenceRevision: 'r2' };
  const requestedAt = DateTime.makeUnsafe(Date.now() - 1_000);
  const edit = { id: 'edit', path, completedAt: requestedAt, checkout };
  const request = { checkout, intent: { kind: 'scout', requestedAt } } as const;
  for (const [observation, state] of [
    [{ ...edit, checkout: { ...checkout, evidenceRevision: 'r1' } }, 'stale'],
    [{ ...edit, checkout: { ...checkout, worktree: 'other-worktree' } }, 'stale'],
    [{ ...edit, completedAt: DateTime.makeUnsafe(Date.now() - 31 * 60 * 1000) }, 'none'],
    [{ ...edit, completedAt: DateTime.makeUnsafe(Date.now()) }, 'none'],
    [undefined, 'none'],
  ] as const) {
    assert.deepEqual(await run(selectDecisionContext(request, {
      readScoutEdit: Effect.succeed(observation),
      readDecisions: () => assert.fail('Scout read a decision for an unproven edit'),
    })), { state });
  }
});

test('explicit recall reports unavailable and stale decision snapshots', async () => {
  const checkout = { worktree: 'worktree', evidenceRevision: 'r2' };
  const request = { checkout, intent: { kind: 'recall', path } } as const;
  const decision = { path, worktree: checkout.worktree, revision: 2 };
  for (const [page, state] of [
    [Effect.fail({ state: 'unavailable' } as const), 'unavailable'],
    [Effect.fail({ state: 'stale' } as const), 'stale'],
    [Effect.succeed({ revision: 1, items: [decision] }), 'unavailable'],
    [Effect.succeed({ revision: 2, items: [{ ...decision, worktree: 'other' }] }), 'none'],
  ] as const) {
    assert.deepEqual(await run(selectDecisionContext(request, {
      readScoutEdit: Effect.die('explicit recall read edit evidence'),
      readDecisions: () => page,
    })), { state });
  }
});

test('interrupting recall releases the decision read', async () => {
  const checkout = { worktree: 'worktree', evidenceRevision: 'r2' };
  const opened = await run(Deferred.make());
  const released = await run(Deferred.make());
  const fiber = Effect.runFork(selectDecisionContext({ checkout, intent: { kind: 'recall', path } }, {
    readScoutEdit: Effect.die('explicit recall read edit evidence'),
    readDecisions: () => Effect.acquireUseRelease(
      Effect.void,
      () => Deferred.succeed(opened, undefined).pipe(Effect.andThen(Effect.never)),
      () => Deferred.succeed(released, undefined),
    ),
  }));
  await run(Deferred.await(opened));
  await run(Fiber.interrupt(fiber));
  assert.equal(await run(Deferred.isDone(released)), true);
});
