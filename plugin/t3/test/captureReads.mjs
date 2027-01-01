// Counts the child processes each hook delivery starts and the bytes it reads from each file, with strace on Linux:
//   node plugin/t3/test/captureReads.mjs
// It takes a few seconds, uses temporary checkouts only and prints one JSON line per delivery.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as Effect from 'effect/Effect';
import { jsonDigest } from '../src/core/digest.ts';
import { checkoutIdentity } from '../src/core/standaloneIdentity.ts';
import { conversationHistory } from '../src/standaloneHistory.ts';

const cli = resolve(import.meta.dirname, '../standalone.ts');
const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', NODE_NO_WARNINGS: '1' };
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, env });
const session = { provider: 'codex', sessionId: 'measured' };
const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-capture-reads-')));
let traces = 0;

async function deliver(root, history, input) {
  const log = join(scratch, 'trace-' + traces++);
  const child = spawn('strace', ['-f', '-y', '-qq', '-s', '0', '-e', 'trace=execve,read,pread64,readv,preadv', '-o', log,
    process.execPath, cli, root, '--history', history, '--hook', session.provider], { env: { ...env, HOME: scratch } });
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.resume();
  child.stdin.end(input);
  await once(child, 'close');
  const receipt = JSON.parse(stdout);
  const bytes = new Map();
  let children = -1; // The hook itself is the first program.
  // A call that another thread interrupts is split over two lines. The first names the file, the second the size.
  const open = new Map();
  for (const line of readFileSync(log, 'utf8').split('\n')) {
    const pid = line.split(' ', 1)[0];
    if (/ execve\(/.test(line) && !/= -1 /.test(line)) children++;
    const file = / (?:read|pread64|readv|preadv)\(\d+<([^>]*)>/.exec(line)?.[1];
    if (file && line.endsWith('<unfinished ...>')) open.set(pid, file);
    const size = /\) += (\d+)$/.exec(line)?.[1];
    const from = file ?? (/<\.\.\. (?:read|pread64|readv|preadv) resumed>/.test(line) ? open.get(pid) : undefined);
    if (from && size) bytes.set(from, (bytes.get(from) ?? 0) + Number(size));
  }
  return { state: receipt.state ?? 'saved', children, read: file => bytes.get(file) ?? 0 };
}

try {
  const main = join(scratch, 'main'), linked = join(scratch, 'linked'), nested = join(main, 'nested');
  git(scratch, 'init', '-q', '--template=', main);
  const source = join(main, 'source.txt');
  writeFileSync(source, 'x'.repeat(1 << 20));
  git(main, 'add', 'source.txt');
  git(main, 'commit', '-q', '-m', 'one');
  git(main, 'worktree', 'add', '-q', linked);
  await mkdir(nested);
  git(nested, 'init', '-q', '--template=');
  // Codex names its transcript in each event. Capture must not open it.
  const transcript = join(scratch, 'transcript.jsonl');
  writeFileSync(transcript, '{}\n'.repeat(100_000));

  await Promise.all([[main, 0], [linked, 0], [nested, 0], [main, 100], [main, 1_000], [main, 10_000]].map(async ([root, saved]) => {
    const history = join(scratch, basename(root) + '-' + saved + '.sqlite');
    const { checkoutId } = await Effect.runPromise(checkoutIdentity(root));
    await Effect.runPromise(Effect.scoped(conversationHistory(history, { ...session, operation: 'capture-grant' }, Effect.succeed(checkoutId))));
    const scope = jsonDigest([checkoutId, session.provider, session.sessionId]);
    const db = new DatabaseSync(history);
    db.exec('BEGIN');
    const insert = db.prepare('INSERT INTO tracedecay_exchanges(scope, runId, revision, record) VALUES (?,?,?,?)');
    for (let i = 0; i < saved; i++) {
      const body = { previous: null, messages: [{ id: 'prompt', role: 'user', text: 'Synthetic ' + 'text '.repeat(200) + i }], summary: null };
      insert.run(scope, 'seed-' + i, jsonDigest([scope, 'seed-' + i, body]), JSON.stringify(body));
    }
    db.exec('COMMIT');
    db.close();
    const frame = (turn, reply) => JSON.stringify({ session_id: session.sessionId, cwd: root, hook_event_name: 'Stop',
      turn_id: turn, transcript_path: transcript, last_assistant_message: reply });
    const steps = [
      ['new', frame('one', 'Reply one.'), 'saved'],
      ['settled again', frame('one', 'Reply one.'), 'stale'],
      ['damaged', frame('two', null), 'evidence-gap'],
      ['damaged again', frame('two', null), 'stale'],
      ['corrected', frame('two', 'Reply two.'), 'saved'],
      ['cut short', frame('three', 'Reply three.').slice(0, -1), 'incomplete-input'],
      ['malformed', frame('three', 'Reply three.') + '}', 'invalid-input'],
    ];
    for (const [step, input, state] of steps) {
      if (root === main && saved === 0) {
        appendFileSync(source, 'changed\n');
        appendFileSync(transcript, '{}\n');
      }
      const result = await deliver(root, history, input);
      assert.equal(result.state, state, step);
      console.log(JSON.stringify({ directory: basename(root), savedRuns: saved, step, state, children: result.children,
        historyBytes: result.read(history), historySize: statSync(history).size, gitfileBytes: result.read(join(root, '.git')),
        changedSourceBytes: result.read(source), transcriptBytes: result.read(transcript) }));
    }
  }));
} finally {
  await rm(scratch, { recursive: true, force: true });
}
