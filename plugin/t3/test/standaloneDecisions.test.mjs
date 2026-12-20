import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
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
