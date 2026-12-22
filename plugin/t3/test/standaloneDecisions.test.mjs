import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { standaloneDecisions } from '../standalone.mjs';
import { engineResourceDirectory, nativeAddon } from './engineResources.mjs';
import { installStandalone, runCli } from './standaloneFixture.mjs';

const native = { skip: !engineResourceDirectory() && !existsSync(nativeAddon) };
const gitEnv = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const source = 'pub fn target() {}\npub fn caller() { target(); }\n';

async function repository(scratch, name) {
  const root = join(scratch, name);
  await mkdir(root);
  const git = (...args) => execFileSync('git', args, { cwd: root, env: gitEnv });
  git('init', '-q', '--template=');
  await writeFile(join(root, 'lib.rs'), source);
  git('add', 'lib.rs');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  return { root, git };
}

async function fixture(t, { withAddon = true } = {}) {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-decisions-')));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const installed = await installStandalone(scratch, { withAddon });
  const history = join(scratch, 'history.sqlite');
  const cli = (label, args, status = 0) => runCli(installed, scratch, label, args, { status });
  const decisions = (label, root, request, status = 0) =>
    cli(label, [root, '--history', history, '--decisions', JSON.stringify(request)], status);
  const remember = (label, root, note) => cli(label, [root, 'lib.rs', '--history', history, '--remember', note]);
  return { scratch, installed, history, cli, decisions, remember };
}

const notes = (result) => result.decisions.map(({ note, source }) => [note, source]);

test('worktrees share saved decisions while citations, context and feedback follow each checkout', native, async t => {
  const { scratch, decisions, remember } = await fixture(t);
  const { root, git } = await repository(scratch, 'main');
  const linked = join(scratch, 'linked');
  git('worktree', 'add', '--quiet', '--detach', linked);

  assert.equal(remember('main-remember', root, 'Keep target public for callers').projectRevision, 1);
  assert.equal(remember('linked-remember', linked, 'Rename target only in the linked checkout').projectRevision, 2);

  const recall = { operation: 'recall', query: 'target' };
  const fromMain = decisions('main-recall', root, recall);
  assert.equal(fromMain.projectRevision, 2);
  assert.equal(fromMain.coverage, 'complete');
  assert.deepEqual(notes(fromMain).sort(), [
    ['Keep target public for callers', 'matching'],
    ['Rename target only in the linked checkout', 'other-worktree'],
  ]);
  assert.deepEqual(notes(decisions('linked-recall', linked, { ...recall, query: 'linked checkout rename' })),
    [['Rename target only in the linked checkout', 'matching']]);
  assert.deepEqual(decisions('unmatched-recall', root, { ...recall, query: 'unrelated' }).decisions, []);

  const context = { operation: 'context', path: 'lib.rs' };
  assert.deepEqual(notes(decisions('main-context', root, context)), [['Keep target public for callers', 'matching']]);
  assert.deepEqual(notes(decisions('linked-context', linked, context)),
    [['Rename target only in the linked checkout', 'matching']]);

  const feedback = { operation: 'feedback', path: 'lib.rs', revision: 1, verdict: 'unhelpful', feedbackRevision: 0 };
  assert.deepEqual(decisions('linked-judges-main', linked, feedback, 1), { state: 'stale' });
  assert.deepEqual(decisions('feedback', root, feedback),
    { path: 'lib.rs', revision: 1, verdict: 'unhelpful', feedbackRevision: 1 });
  assert.deepEqual(decisions('stale-feedback', root, { ...feedback, verdict: 'helpful' }, 1), { state: 'conflict' });
  const judged = decisions('judged-context', root, context).decisions[0];
  assert.deepEqual([judged.verdict, judged.feedbackRevision, judged.review], ['unhelpful', 1, true]);
  assert.deepEqual(decisions('helpful', root, { ...feedback, verdict: 'helpful', feedbackRevision: 1 }).feedbackRevision, 2);
  assert.equal(decisions('reviewed-context', root, context).decisions[0].review, false);

  await writeFile(join(root, 'lib.rs'), 'pub fn target() {}\n');
  assert.deepEqual(notes(decisions('changed-context', root, context)), [['Keep target public for callers', 'changed']]);
  assert.deepEqual(decisions('changed-feedback', root, { ...feedback, feedbackRevision: 2 }, 1), { state: 'stale' });
  assert.deepEqual(notes(decisions('linked-unchanged', linked, context)),
    [['Rename target only in the linked checkout', 'matching']]);
});

test('a retraction erases the note and its feedback in later processes without reusing its revision', native, async t => {
  const { scratch, installed, history, decisions, remember } = await fixture(t);
  const { root } = await repository(scratch, 'main');
  const note = 'Erase this sentence from history';
  remember('remember', root, note);
  remember('keep', root, 'Keep target public');
  decisions('feedback', root, { operation: 'feedback', path: 'lib.rs', revision: 1, verdict: 'irrelevant', feedbackRevision: 0 });

  const retract = { operation: 'retract', path: 'lib.rs', revision: 1 };
  assert.deepEqual(decisions('wrong-path', root, { ...retract, path: 'other.rs' }, 1), { state: 'conflict' });
  const receipt = { path: 'lib.rs', revision: 1, retracted: true };
  assert.deepEqual(decisions('retract', root, retract), receipt);
  assert.deepEqual(decisions('retract-again', root, retract), receipt);
  assert.equal((await readFile(history)).includes(Buffer.from(note)), false);
  const db = new DatabaseSync(history, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT count(*) AS rows FROM tracedecay_decision_feedback').get().rows, 0);
  } finally {
    db.close();
  }

  // Each invocation is a new process with a new native index. Use a fresh home as well.
  const rebuilt = { ...installed, env: { ...installed.env, HOME: join(scratch, 'rebuilt-home') } };
  await mkdir(rebuilt.env.HOME);
  const impact = runCli(rebuilt, scratch, 'impact-after-retract', [root, 'lib.rs', '--history', history]);
  assert.deepEqual(impact.decisions.map(item => item.note), ['Keep target public']);
  assert.equal(impact.projectRevision, 2);
  assert.deepEqual(notes(decisions('recall-after-retract', root, { operation: 'recall', query: 'erase sentence target' })),
    [['Keep target public', 'matching']]);
  assert.deepEqual(decisions('feedback-after-retract', root,
    { operation: 'feedback', path: 'lib.rs', revision: 1, verdict: 'helpful', feedbackRevision: 1 }, 1), { state: 'conflict' });
  assert.equal(remember('after', root, 'A new decision').decisions[0].revision, 3);
});

// Holds one native call of the save process until the test sends a message,
// so other processes can use the same history while the save is pending. A
// save analyzes the checkout twice: once before it reads the decision sequence
// and once after. The first `index` call belongs to the first analysis and the
// second `impact` call to the second. Every native call also records whether
// this history's writer lock was held at that moment.
function observeSave(history, log, hold) {
  const { appendFileSync, existsSync } = require('node:fs');
  const Module = require('node:module');
  const { DatabaseSync } = require('node:sqlite');
  const locked = () => {
    if (!existsSync(history)) return false;
    const db = new DatabaseSync(history);
    try {
      db.exec('BEGIN IMMEDIATE');
      db.exec('ROLLBACK');
      return false;
    } catch (error) {
      if ((error.errcode & 0xff) === 5) return true;
      throw error;
    } finally {
      db.close();
    }
  };
  const load = Module._extensions['.node'];
  let seen = 0;
  Module._extensions['.node'] = function (module, filename) {
    load(module, filename);
    const methods = module.exports.CodeEngine?.prototype;
    if (!methods) return;
    for (const name of Object.getOwnPropertyNames(methods)) {
      const native = methods[name];
      if (name === 'constructor' || typeof native !== 'function') continue;
      methods[name] = function (...args) {
        appendFileSync(log, JSON.stringify({ name, locked: locked() }) + '\n');
        const work = native.apply(this, args);
        if (name !== hold.name || ++seen !== hold.nth) return work;
        process.send('paused');
        return new Promise(resolve => process.once('message', () => {
          process.channel.unref();
          resolve(work);
        }));
      };
    }
  };
}

async function pendingSave(t, { scratch, installed, history }, root, note, hold) {
  const preload = join(scratch, 'observe-save.cjs');
  const log = join(scratch, 'native-calls.ndjson');
  await writeFile(preload, `(${observeSave})(${JSON.stringify(history)}, ${JSON.stringify(log)}, ${JSON.stringify(hold)});`);
  await writeFile(log, '');
  const child = spawn(process.execPath, ['--require', preload, installed.cli, root, 'lib.rs',
    '--history', history, '--remember', note], { cwd: scratch, env: installed.env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  t.after(() => child.kill('SIGKILL'));
  const exited = once(child, 'exit');
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const [event] = await Promise.race([once(child, 'message'), exited]);
  assert.equal(event, 'paused', stderr);
  return async status => {
    child.send('release');
    assert.deepEqual(await exited, [status, null], stderr);
    const calls = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.ok(calls.some(call => call.name === 'index'), 'the save never indexed the checkout');
    assert.equal(calls.filter(call => call.name === 'impact').length, 2, 'the save did not analyze the checkout twice');
    assert.deepEqual(calls.filter(call => call.locked), [], 'a native call ran while the history writer was locked');
    return JSON.parse(stdout);
  };
}

const firstAnalysis = { name: 'index', nth: 1 };
const secondAnalysis = { name: 'impact', nth: 2 };

const savedDecisions = file => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare('SELECT revision, json_extract(record, \'$.note\') AS note FROM tracedecay_decisions ORDER BY revision')
      .all().map(row => [row.revision, row.note]);
  } finally {
    db.close();
  }
};

test('a pending save leaves the history writable for captures and feedback, and keeps every record', native, async t => {
  const context = await fixture(t);
  const { scratch, installed, history, decisions, remember } = context;
  const { root } = await repository(scratch, 'main');
  remember('first', root, 'Keep target public for callers');
  const session = { provider: 'local', sessionId: 'pending-save' };
  const conversation = (label, request) => runCli(installed, scratch, label,
    [root, '--history', history, '--conversation'], { input: JSON.stringify(request) });
  const consent = conversation('grant', { ...session, operation: 'capture-grant' });
  const note = 'Rename target only after callers move';
  const finish = await pendingSave(t, context, root, note, firstAnalysis);

  // While the checkout is indexed, other writers of this history must be
  // accepted rather than refused with `conflict`.
  const messages = [{ id: 'request', role: 'user', text: 'Can target be renamed yet?' }];
  const captured = conversation('record', { ...session, runId: 'during-save', operation: 'record', revision: null,
    messages, consentRevision: consent.consentRevision, cursor: consent.cursor });
  assert.deepEqual(decisions('feedback', root,
    { operation: 'feedback', path: 'lib.rs', revision: 1, verdict: 'helpful', feedbackRevision: 0 }).feedbackRevision, 1);

  const saved = await finish(0);
  assert.equal(saved.projectRevision, 2);
  assert.deepEqual(notes(saved), [[note, 'matching'], ['Keep target public for callers', 'matching']]);
  const current = decisions('context', root, { operation: 'context', path: 'lib.rs' }).decisions;
  assert.deepEqual(current.map(item => [item.revision, item.verdict ?? null]).sort(), [[1, 'helpful'], [2, null]]);
  const recalled = conversation('recall', { ...session, operation: 'recall', query: 'renamed', target: 'messages' });
  assert.equal(recalled.hits[0].revision, captured.revision);
});

test('a pending save that reads the sequence after another save appends after it', native, async t => {
  const context = await fixture(t);
  const { scratch, history, remember } = context;
  const { root } = await repository(scratch, 'main');
  remember('first', root, 'Keep target public for callers');

  const finish = await pendingSave(t, context, root, 'Slow decision', firstAnalysis);
  assert.equal(remember('meanwhile', root, 'Faster decision').projectRevision, 2);
  const saved = await finish(0);
  assert.equal(saved.projectRevision, 3);
  assert.deepEqual(notes(saved), [['Slow decision', 'matching'], ['Faster decision', 'matching'],
    ['Keep target public for callers', 'matching']]);
  assert.deepEqual(savedDecisions(history),
    [[1, 'Keep target public for callers'], [2, 'Faster decision'], [3, 'Slow decision']]);
});

test('a pending save refuses a decision saved after it read the sequence, and a replaced history, without writing', native, async t => {
  const context = await fixture(t);
  const { scratch, history, remember } = context;
  const { root } = await repository(scratch, 'main');
  remember('first', root, 'Keep target public for callers');

  const raced = await pendingSave(t, context, root, 'Slow decision', secondAnalysis);
  assert.equal(remember('meanwhile', root, 'Faster decision').projectRevision, 2);
  assert.deepEqual(await raced(1), { state: 'conflict' });
  assert.deepEqual(savedDecisions(history), [[1, 'Keep target public for callers'], [2, 'Faster decision']]);

  const replaced = await pendingSave(t, context, root, 'Decision for the original file', secondAnalysis);
  const original = join(scratch, 'original.sqlite');
  await rename(history, original);
  await copyFile(original, history);
  assert.deepEqual(await replaced(1), { state: 'stale' });
  for (const file of [original, history])
    assert.deepEqual(savedDecisions(file), [[1, 'Keep target public for callers'], [2, 'Faster decision']]);
});

test('repositories sharing one history file keep separate decisions and revisions', native, async t => {
  const { scratch, decisions, remember } = await fixture(t);
  const first = await repository(scratch, 'first');
  const second = await repository(scratch, 'second');
  remember('first', first.root, 'First repository target');
  const recall = { operation: 'recall', query: 'repository target' };
  assert.deepEqual(decisions('second-empty', second.root, recall), { projectRevision: 0, coverage: 'complete', decisions: [] });
  for (const request of [
    { operation: 'retract', path: 'lib.rs', revision: 1 },
    { operation: 'feedback', path: 'lib.rs', revision: 1, verdict: 'helpful', feedbackRevision: 0 },
  ]) assert.deepEqual(decisions('second-' + request.operation, second.root, request, 1), { state: 'conflict' });
  assert.equal(remember('second', second.root, 'Second repository target').projectRevision, 1);
  assert.deepEqual(notes(decisions('first-recall', first.root, recall)), [['First repository target', 'matching']]);
  assert.deepEqual(notes(decisions('second-recall', second.root, recall)), [['Second repository target', 'matching']]);
});

test('decision requests refuse native profiles, foreign stores and malformed input without writing', async t => {
  const { scratch, decisions, history } = await fixture(t, { withAddon: false });
  const { root } = await repository(scratch, 'main');
  const recall = { operation: 'recall', query: 'target' };
  assert.deepEqual(decisions('missing', root, recall), { projectRevision: 0, coverage: 'complete', decisions: [] });
  assert.deepEqual(decisions('missing-feedback', root,
    { operation: 'feedback', path: 'lib.rs', revision: 1, verdict: null, feedbackRevision: 0 }, 1), { state: 'unavailable' });
  assert.equal(existsSync(history), false);
  for (const request of [
    { ...recall, query: '' }, { ...recall, extra: true }, { operation: 'context', path: '../lib.rs' },
    { operation: 'retract', path: 'lib.rs', revision: 0 },
  ]) assert.deepEqual(decisions('invalid', root, request, 1), { state: 'invalid-input' });

  const profile = join(scratch, 'memory.db');
  const refused = await standaloneDecisions({ root, history: profile, request: recall }).catch(error => error);
  assert.equal(refused.reason, 'incompatible');
  assert.equal(refused.diagnostic.format, 'native-profile');
  assert.equal(existsSync(profile), false);

  await writeFile(history, '', { mode: 0o600 });
  const foreign = new DatabaseSync(history);
  foreign.exec('CREATE TABLE facts (id INTEGER PRIMARY KEY, body TEXT)');
  foreign.close();
  const before = await readFile(history);
  for (const request of [recall, { operation: 'retract', path: 'lib.rs', revision: 1 }])
    assert.equal((await standaloneDecisions({ root, history, request }).catch(error => error)).reason, 'incompatible');
  assert.deepEqual(await readFile(history), before);
});

test('a credential in a decision note reaches no stored byte, output or error, and the author is told', native, async t => {
  const { scratch, installed, history, decisions, remember } = await fixture(t);
  const { root } = await repository(scratch, 'main');
  const ordinary = 'Ordinary note for commit be164d8dd9d787904fb15568328dea1041f90b04.';
  const setup = remember('setup', root, ordinary);
  assert.equal(setup.decisions[0].note, ordinary);
  assert.equal('credentialsRedacted' in setup, false);
  // A private history refuses a WAL. This includes any journal beside it.
  const stored = async () => Buffer.concat(await Promise.all((await readdir(scratch))
    .filter(name => name.startsWith('history.sqlite')).map(name => readFile(join(scratch, name)))));
  const save = note => spawnSync(process.execPath, [installed.cli, root, 'lib.rs', '--history', history, '--remember', note],
    { encoding: 'utf8', cwd: scratch, env: installed.env });
  const secrets = ['482913', '730264', 'hunter-2', 'sk-' + 'proj4Zt9QmX2vLb7RwKc8NdYpHs3JfGa6Te1'];
  const texts = ['Use password=482913 here.', 'Use password=730264 here.',
    'Connect to postgres://app:hunter-2@db.example.test/main.', 'Try ' + secrets[3]];
  const saved = [];
  for (const text of texts) {
    const { status, stdout, stderr } = save(text);
    assert.equal(status, 0, stderr);
    assert.match(stderr, /redacted note was saved/);
    const result = JSON.parse(stdout);
    assert.equal(result.credentialsRedacted, true);
    assert.match(result.decisions[0].note, /\[TraceDecay redacted: /);
    saved.push(result.decisions[0]);
    for (const secret of secrets) assert.ok(!(stdout + stderr).includes(secret));
  }
  const { revision: _a, authoredAt: _b, ...first } = saved[0];
  const { revision: _c, authoredAt: _d, ...second } = saved[1];
  assert.deepEqual(first, second, 'two different secrets leave the same record');

  const { createClient } = await import(pathToFileURL(installed.cli));
  const client = await createClient({ root, history });
  const { analysis: { path, digest, worktree }, projectRevision } = await client.fileImpact({ path: 'lib.rs' });
  const input = { path, digest, worktree, projectRevision, note: 'Use password=482913 here.' };
  const viaClient = await client.remember(input);
  assert.equal(viaClient.credentialsRedacted, true);
  await assert.rejects(client.remember(input), { reason: 'conflict' }, 'a repeated request never saves twice');
  const plain = await client.remember({ ...input, projectRevision: projectRevision + 1,
    note: 'Keep 123e4567-e89b-12d3-a456-426614174000.\nconst token = getToken();' });
  assert.equal('credentialsRedacted' in plain, false);
  assert.equal(plain.decisions[0].note, 'Keep 123e4567-e89b-12d3-a456-426614174000.\nconst token = getToken();');

  // Markers can make a note too long to save. The refusal does not quote it.
  const long = save('token=abcdef '.repeat(59));
  assert.equal(long.status, 1);
  assert.deepEqual(JSON.parse(long.stdout), { state: 'invalid-input' });
  assert.equal(long.stderr, '');
  const read = JSON.stringify([viaClient, plain, decisions('recall', root, { operation: 'recall', query: 'password postgres' })]);
  const bytes = await stored();
  for (const secret of [...secrets, 'abcdef ']) {
    assert.ok(!read.includes(secret));
    assert.ok(!bytes.includes(secret));
  }
});
