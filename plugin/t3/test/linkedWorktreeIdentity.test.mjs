import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { constants, unlinkSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import * as Effect from 'effect/Effect';
import { captureHook } from '../src/core/providerHook.ts';
import { checkoutIdentity } from '../src/core/standaloneIdentity.ts';
import { conversationHistory } from '../src/standaloneHistory.ts';

// A linked worktree's gitfile decides which repository owns it. Rewriting it
// leaves the checkout directory itself unchanged.

const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' });
const read = root => Effect.runPromise(checkoutIdentity(root));
const refusal = root => Effect.runPromise(Effect.flip(checkoutIdentity(root)));

async function scratch(t) {
  const directory = await mkdtemp(join(tmpdir(), 'linked-identity-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function repository(t) {
  const root = join(await scratch(t), 'checkout');
  await mkdir(root);
  git(root, 'init', '-q');
  return root;
}

const commit = cwd => git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'one');

// A linked worktree, plus the gitfile of another repository's linked worktree
// that `git worktree repair` could write in its place.
async function linkedWorktree(t) {
  const main = await repository(t);
  commit(main);
  const linked = join(await scratch(t), 'linked');
  git(main, 'worktree', 'add', '-q', linked);
  const other = await repository(t);
  commit(other);
  const otherLinked = join(await scratch(t), 'other-linked');
  git(other, 'worktree', 'add', '-q', otherLinked);
  const head = join(git(linked, 'rev-parse', '--absolute-git-dir').trim(), 'HEAD');
  return { linked, head, pointer: await readFile(join(linked, '.git')), repointed: await readFile(join(otherLinked, '.git')) };
}

// Replaces HEAD with a FIFO once installed. `blocked` returns when Git has
// followed the gitfile and waits on HEAD. `serve` answers that read and every
// later open until `pending` settles, then restores HEAD.
async function holdHead(head) {
  const content = await readFile(head);
  let installed;
  const ready = new Promise(resolve => { installed = resolve; });
  let writer;
  return {
    install: () => {
      unlinkSync(head);
      execFileSync('mkfifo', [head]);
      installed();
    },
    blocked: async () => {
      await ready;
      for (;;) {
        try {
          writer = await open(head, constants.O_WRONLY | constants.O_NONBLOCK);
          return;
        } catch (error) {
          if (error.code !== 'ENXIO') throw error;
        }
        await setTimeout(5);
      }
    },
    serve: async pending => {
      let settled = false;
      pending.then(() => { settled = true; }, () => { settled = true; });
      await writer.write(content);
      await writer.close();
      while (!settled) {
        try {
          const next = await open(head, constants.O_WRONLY | constants.O_NONBLOCK);
          await next.write(content);
          await next.close();
        } catch (error) {
          if (error.code !== 'ENXIO') throw error;
        }
        await setTimeout(5);
      }
      await unlink(head);
      await writeFile(head, content);
    },
  };
}

test('a stable linked worktree read through the held lookup keeps its identity across branch changes', async t => {
  const { linked, head } = await linkedWorktree(t);
  const first = await read(linked);
  const held = await holdHead(head);
  held.install();
  const pending = read(linked);
  await held.blocked();
  await held.serve(pending);
  assert.deepEqual(await pending, first);
  git(linked, 'checkout', '-q', '-b', 'moved-branch');
  commit(linked);
  assert.deepEqual(await read(linked), first, 'HEAD and branch changes do not change ownership');
});

test('a linked worktree repointed while Git reads it is refused', async t => {
  const { linked, head, repointed } = await linkedWorktree(t);
  const held = await holdHead(head);
  held.install();
  const pending = refusal(linked);
  await held.blocked();
  await writeFile(join(linked, '.git'), repointed);
  await held.serve(pending);
  const error = await pending;
  assert.equal(error._tag, 'FeatureProjectStorageError');
  assert.equal(error.reason, 'unavailable');
  assert.equal(error.diagnostic.checkoutPath, linked);
});

test('a linked worktree repointed during the final read of a delivery cannot advance its ledger', async t => {
  const { linked, head, pointer, repointed } = await linkedWorktree(t);
  const cwd = await realpath(linked);
  const history = join(await realpath(await scratch(t)), 'history.sqlite');
  const session = { provider: 'codex', sessionId: 'linked-session' };
  const owner = checkoutIdentity(linked).pipe(Effect.map(found => found.checkoutId));
  const ledger = operation => Effect.runPromise(Effect.scoped(conversationHistory(history, { ...session, operation }, owner)));
  const deliver = (turn, text) => Effect.runPromise(Effect.scoped(captureHook(linked, history, 'codex', Buffer.from(JSON.stringify({
    session_id: session.sessionId, turn_id: turn, cwd, hook_event_name: 'Stop', last_assistant_message: text,
  })))));
  assert.equal((await ledger('capture-grant')).cursor, 0);

  // A settled delivery counts its identity reads. The last one guards the commit.
  const reads = [];
  let held;
  let final = Infinity;
  const original = childProcess.execFile;
  childProcess.execFile = (file, args, options, callback) => {
    if (args.includes('--git-common-dir') && reads.push(args) === final) held?.install();
    return original(file, args, options, callback);
  };
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.execFile = original;
    syncBuiltinESMExports();
  });
  assert.equal((await deliver('settled', 'First answer.')).cursor, 1);
  final = reads.length;
  assert.ok(final >= 2, 'a delivery reads its identity at admission and again before commit');

  for (const [turn, text, cursor] of [['message', 'Linked answer.', 1], ['withheld', 'kept [redacted] out', 2]]) {
    reads.length = 0;
    held = await holdHead(head);
    const pending = deliver(turn, text);
    await held.blocked();
    await writeFile(join(linked, '.git'), repointed);
    await held.serve(pending);
    held = undefined;
    const error = await pending.then(receipt => assert.fail('a repointed checkout committed ' + JSON.stringify(receipt)),
      error => error);
    assert.equal(error.reason, 'unavailable', turn);
    assert.equal(reads.length, final, 'the held read was the final identity read of the delivery');

    await writeFile(join(linked, '.git'), pointer);
    assert.equal((await ledger('capture-status')).cursor, cursor, 'the original ledger did not advance');
    assert.equal((await deliver(turn, text)).cursor, cursor + 1, 'the retried delivery is current, not stale');
  }
});
