import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { openSync, writeFileSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import * as Effect from 'effect/Effect';
import { standaloneAutomation } from '../src/standaloneAutomation.ts';
import { redactCredentials } from '../src/core/credentials.ts';
import { checkoutIdentity } from '../src/core/standaloneIdentity.ts';
import { storedCredentials } from '../src/historyCredentials.ts';
import { erasureTable, exchangeTable, importTable } from '../src/historyFile.ts';
import { hash } from '../src/lcm/standaloneConversation.ts';
import { decisionHistory } from '../src/standaloneDecisions.ts';
import { conversationHistory } from '../src/standaloneHistory.ts';
import { installStandalone } from './standaloneFixture.mjs';

// Every key is synthetic. Joining the parts keeps scanners off this file.
const key = (...parts) => parts.join('');
const secrets = {
  openai: key('sk-', 'proj4Zt9QmX2vLb7RwKc8NdYpHs3JfGa6Te1'),
  github: key('ghp_', 'R7kQ2mZx9LbV4tNc8WpYs3JfHa6Te1Gd5UoB'),
  aws: key('AKIA', 'QZ7M4XK2PLW6RTVB'),
  pin: '482913-hunter',
  slack: key('xoxb-', '483920174625-593817264059-', 'Kq7Zt2Wm9Lx4Rb8Vn3Yc6Pd1'),
};
const session = { provider: 'codex', sessionId: 'legacy' };
const other = { provider: 'codex', sessionId: 'clean' };
const program = resolve(import.meta.dirname, '../standalone.mjs');
const run = effect => Effect.runPromise(Effect.scoped(effect));
const user = text => [{ id: 'prompt', role: 'user', text }];

async function fixture(t) {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-stored-credentials-')));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const root = join(scratch, 'checkout');
  const store = join(scratch, 'store');
  const history = join(store, 'history.sqlite');
  await mkdir(store);
  execFileSync('git', ['init', '-q', '--template=', root], {
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  const { checkoutId } = await Effect.runPromise(checkoutIdentity(root));
  const request = (input, file = history) => run(conversationHistory(file, input, Effect.succeed(checkoutId)));
  const scopeOf = ({ provider, sessionId }) => hash([checkoutId, provider, sessionId]);
  const digests = [];
  // Writes a row exactly as a release without filtering stored it.
  const legacy = (db, target, runId, body) => {
    const revision = hash([scopeOf(target), runId, body]);
    if (Object.values(secrets).some(secret => JSON.stringify(body).includes(secret))) digests.push(revision);
    db.prepare('INSERT INTO tracedecay_exchanges(scope, runId, revision, record) VALUES (?,?,?,?)')
      .run(scopeOf(target), runId, revision, JSON.stringify(body));
    return revision;
  };
  // Everything in the directory, so a journal or a temporary copy counts too.
  const stored = async () => Buffer.concat(await Promise.all((await readdir(store)).map(name => readFile(join(store, name)))));
  const leaked = async () => {
    const bytes = await stored();
    return [...Object.values(secrets), ...digests].filter(value => bytes.includes(value));
  };
  const scan = (file = history) => run(storedCredentials(file, '{}'));
  const remove = (value, file = history) => run(storedCredentials(file, JSON.stringify({ operation: 'remove', scan: value })));
  const refusal = (value, file = history) => run(Effect.flip(storedCredentials(file, JSON.stringify({ operation: 'remove', scan: value }))));
  const open = work => {
    const db = new DatabaseSync(history);
    try { return work(db); } finally { db.close(); }
  };
  return { scratch, root, store, history, checkoutId, scopeOf, request, legacy, digests, stored, leaked, scan, remove, refusal, open };
}

const decision = (revision, note) => ({ path: 'src/lib.rs', worktree: 'a'.repeat(64), digest: 'b'.repeat(64), note,
  threadId: null, authoredAt: '2026-01-01T00:00:00.000Z', revision });

async function dirty(t) {
  const f = await fixture(t);
  await f.request({ ...session, operation: 'capture-grant' });
  await f.request({ ...other, operation: 'capture-grant' });
  f.open(db => {
    db.exec('PRAGMA secure_delete = OFF');
    const first = hash([f.scopeOf(session), 'keyed', { previous: null, messages: user('Use ' + secrets.openai), summary: null }]);
    f.digests.push(first);
    f.legacy(db, session, 'keyed', { previous: first, messages: user('Use ' + secrets.openai), summary: 'It quotes ' + secrets.github });
    f.legacy(db, session, 'summary-only', { previous: null, messages: user('Nothing private.'), summary: 'Key ' + secrets.aws });
    f.legacy(db, session, 'short', { previous: null, messages: user('password=' + secrets.pin), summary: null });
    f.legacy(db, session, 'gap', { previous: null, gap: 'source-withheld' });
    f.legacy(db, session, 'plain', { previous: null, messages: user('Commit be164d8dd9d787904fb15568328dea1041f90b04'), summary: 'Plain.' });
    f.legacy(db, other, 'elsewhere', { previous: null, messages: user('Also plain.'), summary: null });
    const receipt = hash(['receipt over', secrets.openai]);
    f.digests.push(receipt);
    db.exec(importTable);
    db.prepare('INSERT INTO tracedecay_history_imports VALUES (?, ?, NULL)').run(f.scopeOf(session), receipt);
    db.exec(erasureTable);
    db.prepare('INSERT INTO tracedecay_erasures VALUES (?)').run('c'.repeat(64));
    db.prepare('INSERT INTO tracedecay_exchanges(scope, runId, revision, record) VALUES (?,?,?,NULL)').run('c'.repeat(64), 'erased', 'd'.repeat(64));
    db.exec(`CREATE TABLE IF NOT EXISTS tracedecay_decisions (
      project TEXT NOT NULL, revision INTEGER NOT NULL, path TEXT NOT NULL, record TEXT NOT NULL,
      PRIMARY KEY (project, revision)
    ) STRICT`);
    const save = db.prepare('INSERT INTO tracedecay_decisions VALUES (?,?,?,?)');
    save.run('project', 1, 'src/lib.rs', JSON.stringify(decision(1, 'Rotate ' + secrets.slack)));
    save.run('project', 2, 'src/lib.rs', JSON.stringify(decision(2, 'Keep the export name.')));
    // Freed without overwriting, as an older writer or another tool could.
    for (let index = 0; index < 40; index++) f.legacy(db, other, 'freed-' + index,
      { previous: null, messages: user('x'.repeat(3_000) + ' ' + secrets.openai), summary: null });
    db.exec("DELETE FROM tracedecay_exchanges WHERE runId LIKE 'freed-%'");
  });
  return f;
}

const rowsOf = f => f.open(db => db.prepare('SELECT sequence, scope, runId, revision, record FROM tracedecay_exchanges ORDER BY sequence').all());

test('a scan reports where credentials are without printing them or touching the file', async t => {
  const f = await dirty(t);
  const before = await f.stored();
  const { mtimeNs } = await stat(f.history, { bigint: true });
  assert.deepEqual((await f.leaked()).sort(), [...Object.values(secrets), ...f.digests].filter((v, i, all) => all.indexOf(v) === i).sort(),
    'the fixture really holds every secret and digest');
  const report = await f.scan();
  assert.equal(report.state, 'found');
  assert.deepEqual(report.scanned, { exchanges: 6, decisions: 2 });
  assert.deepEqual(report.found.exchanges, { count: 2, kinds: { known_credential: 1, credential_assignment: 1 } });
  assert.equal(report.found.summaries.count, 2);
  assert.equal(report.found.decisions.count, 1);
  assert.equal(report.found.identifiers.count, 0);
  assert.deepEqual(report.runs.map(row => [row.runId, row.messages.length > 0, row.summary.length > 0]),
    [['keyed', true, true], ['summary-only', false, true], ['short', true, false]]);
  assert.deepEqual(report.decisions.map(row => [row.path, row.revision]), [['src/lib.rs', 1]]);
  assert.match(report.notScanned.join('\n'), /Backups, exported archives[^]*T3, the agent host or the model provider/);
  const printed = JSON.stringify(report);
  for (const value of [...Object.values(secrets), ...f.digests]) assert.ok(!printed.includes(value));
  assert.deepEqual(await f.stored(), before);
  assert.equal((await stat(f.history, { bigint: true })).mtimeNs, mtimeNs);
  assert.equal((await f.scan()).scan, report.scan, 'an unchanged file scans the same');
});

test('removal leaves no secret, digest or free page and keeps identity, order, citations and erasures', async t => {
  const f = await dirty(t);
  const before = rowsOf(f);
  const { ino } = await stat(f.history);
  const status = await f.request({ ...session, operation: 'capture-status' });
  const result = await f.remove((await f.scan()).scan);
  assert.equal(result.state, 'removed');
  assert.deepEqual(result.removed, { exchanges: 2, summaries: 2, decisions: 1, withheld: 0, withdrawn: 0 });
  assert.deepEqual(await f.leaked(), []);
  assert.deepEqual(await readdir(f.store), ['history.sqlite']);
  assert.equal((await stat(f.history)).ino, ino);

  const after = rowsOf(f);
  assert.deepEqual(after.map(({ sequence, scope, runId }) => [sequence, scope, runId]), before.map(({ sequence, scope, runId }) => [sequence, scope, runId]));
  const changed = after.filter((row, index) => row.revision !== before[index].revision).map(row => row.runId);
  assert.deepEqual(changed, ['keyed', 'summary-only', 'short'], 'untouched records keep their revision and their bytes');
  const page = await f.request({ ...session, operation: 'expand', runId: 'keyed', revision: after[0].revision, budget: 8000 });
  assert.equal(page.sources[0].text, redactCredentials('Use ' + secrets.openai));
  assert.equal(page.summary, redactCredentials('It quotes ' + secrets.github));
  assert.equal(page.sources[0].ref.id, 'prompt');
  await assert.rejects(f.request({ ...session, operation: 'expand', runId: 'keyed', revision: before[0].revision, budget: 8000 }), { reason: 'stale' });
  assert.deepEqual(await f.request({ ...session, operation: 'capture-status' }), status, 'consent and cursor are unchanged');

  f.open(db => {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(db.prepare('SELECT scope FROM tracedecay_erasures').all().map(row => row.scope), ['c'.repeat(64)]);
    assert.deepEqual(after.at(-1).record, null);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='tracedecay_credential_removal'").get().n, 0);
    assert.deepEqual(db.prepare('SELECT scope, kind FROM tracedecay_invalidations').all().map(row => ({ ...row })), [{ scope: f.scopeOf(session), kind: 'revoke' }]);
    const notes = db.prepare('SELECT record FROM tracedecay_decisions ORDER BY revision').all().map(row => JSON.parse(row.record));
    assert.deepEqual(notes, [decision(1, redactCredentials('Rotate ' + secrets.slack)), decision(2, 'Keep the export name.')]);
  });
  const checkout = Effect.succeed({ projectId: 'project', checkoutId: f.checkoutId, worktree: 'a'.repeat(64), root: f.root });
  assert.equal((await run(decisionHistory(f.history, { operation: 'recall', query: 'rotate' }, checkout))).decisions[0].revision, 1);

  const { archive } = await f.request({ ...session, operation: 'export' });
  assert.equal((await f.request({ ...session, operation: 'import', archive }, join(f.scratch, 'copy.sqlite'))).inserted, 5);
  const again = await f.scan();
  assert.equal(again.state, 'clean');
  const bytes = await f.stored();
  assert.equal((await f.remove(again.scan)).state, 'unchanged');
  assert.deepEqual(await f.stored(), bytes);
});

test('a file without matches stays byte-identical, including harmless lookalikes', async t => {
  const f = await fixture(t);
  await f.request({ ...session, operation: 'capture-grant' });
  f.open(db => [
    'integrity sha512-z4PhNX7vuL3xVChQ1m2AB9Yg5AULVxXcg/SpIdNs6c5H0NE8XYXysP+DGNKHfuwvY7kxvUdBeoGlODJ6+SfaPg==',
    'thread 123e4567-e89b-12d3-a456-426614174000 fixed be164d8dd9d787904fb15568328dea1041f90b04',
    'type Options = { apiKey: string; password?: string };',
    'Already [TraceDecay redacted: exact credential] here',
  ].forEach((text, index) => f.legacy(db, session, 'Stop:digest:' + hash(index), { previous: null, messages: user(text), summary: text })));
  const bytes = await f.stored();
  const report = await f.scan();
  assert.equal(report.state, 'clean');
  assert.deepEqual([report.runs, report.decisions, report.unreadable], [[], [], []]);
  assert.equal((await f.remove(report.scan)).state, 'unchanged');
  assert.deepEqual(await f.stored(), bytes);
});

test('any change after the scan, or another file, refuses the removal without writing', async t => {
  const f = await dirty(t);
  const { scan } = await f.scan();
  const copy = join(f.scratch, 'copy.sqlite');
  await copyFile(f.history, copy);
  assert.equal((await f.refusal(scan, copy)).reason, 'stale', 'the same bytes in another file need their own scan');
  assert.deepEqual(await readFile(copy), await readFile(f.history));

  const changes = [
    () => f.request({ ...other, operation: 'capture-grant' }),
    async () => {
      const { consentRevision, cursor } = await f.request({ ...other, operation: 'capture-status' });
      await f.request({ ...other, operation: 'record', runId: 'new', revision: null, consentRevision, cursor, messages: user('New.') });
    },
    () => f.request({ ...other, operation: 'erase' }),
    () => f.open(db => db.exec("UPDATE tracedecay_decisions SET record=replace(record, 'Keep', 'Drop') WHERE revision=2")),
  ];
  for (const change of changes) {
    const { scan } = await f.scan();
    await change();
    const bytes = await f.stored();
    const error = await f.refusal(scan);
    assert.equal(error.reason, 'stale');
    assert.match(error.diagnostic.recovery, /Scan again/);
    assert.deepEqual(await f.stored(), bytes);
  }
  // A commit that lands while the text is being matched, before the lock.
  const latest = await f.scan();
  const { exec } = DatabaseSync.prototype;
  let raced = false;
  const race = t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (sql === 'BEGIN IMMEDIATE' && !raced) {
      raced = true;
      f.open(db => exec.call(db, "UPDATE tracedecay_decisions SET record=replace(record, 'Drop', 'Move') WHERE revision=2"));
    }
    return exec.call(this, sql);
  });
  assert.equal((await f.refusal(latest.scan)).reason, 'stale');
  race.mock.restore();
  assert.ok(raced);
  assert.ok((await f.leaked()).includes(secrets.openai));
  assert.equal((await f.remove((await f.scan()).scan)).state, 'removed');
});

const command = (args, env) => new Promise(done => {
  const child = spawn(process.execPath, args, { env: { ...process.env, ...env } });
  let out = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { out += chunk; });
  child.on('close', (status, signal) => done({ status, signal, out }));
});

test('a crash at each write leaves a valid file and the same command finishes the job', { concurrency: true }, async t => {
  const states = new Set();
  await Promise.all(['before', 'after'].map(when => t.test(when + ' the write', async t => {
    const f = await dirty(t);
    const pristine = await readFile(f.history);
    await f.remove((await f.scan()).scan);
    const expected = rowsOf(f);
    for (let at = 1; ; at++) {
      await writeFile(f.history, pristine);
      const { scan } = await f.scan();
      const args = [program, '--history', f.history, '--stored-credentials', JSON.stringify({ operation: 'remove', scan })];
      const crash = await command(['--import', join(import.meta.dirname, 'crashAtWrite.mjs'), ...args],
        { TD_CRASH_AT: String(at), TD_CRASH_AFTER: when === 'after' ? '1' : '' });
      if (crash.signal !== 'SIGKILL') {
        assert.equal(crash.status, 0, crash.out);
        assert.ok(at > 12, 'every write was interrupted');
        return;
      }
      const seen = await f.scan();
      states.add(seen.state);
      // Until the rebuild is recorded as finished, the file says so itself.
      if ((await f.leaked()).length) assert.notEqual(seen.state, 'clean', 'write ' + at);
      const again = await command(args);
      assert.equal(JSON.parse(again.out).state, seen.state === 'clean' ? 'stale' : 'removed', 'write ' + at + again.out);
      assert.deepEqual(await f.leaked(), [], 'write ' + at);
      assert.deepEqual(rowsOf(f), expected, 'write ' + at);
      assert.equal(f.open(db => db.prepare('PRAGMA integrity_check').get().integrity_check), 'ok', 'write ' + at);
    }
  })));
  assert.deepEqual([...states].sort(), ['clean', 'found', 'removal-unfinished']);
});

test('a full disk during the rebuild is reported and a new scan can finish it', async t => {
  const f = await dirty(t);
  const { exec } = DatabaseSync.prototype;
  const full = t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (sql === 'VACUUM') throw Object.assign(new Error('database or disk is full'), { errcode: 13 });
    return exec.call(this, sql);
  });
  const error = await f.refusal((await f.scan()).scan);
  assert.equal(error.reason, 'unavailable');
  assert.match(error.diagnostic.recovery, /unused space[^]*run the same command again/);
  full.mock.restore();
  const report = await f.scan();
  assert.equal(report.state, 'removal-unfinished');
  assert.equal((await f.remove(report.scan)).state, 'removed');
  assert.deepEqual(await f.leaked(), []);
});

test('hooks that arrive while a removal holds the file, or before its rebuild, are kept', async t => {
  const f = await dirty(t);
  const live = { provider: 'codex', sessionId: 'live' };
  await f.request({ ...live, operation: 'capture-grant' });
  const receipts = [];
  const deliver = id => {
    const input = join(f.scratch, id + '.json');
    writeFileSync(input, JSON.stringify({ session_id: live.sessionId, cwd: f.root, hook_event_name: 'UserPromptSubmit',
      turn_id: id, prompt: 'Live ' + id + ' ' + secrets.openai }));
    const child = spawn(process.execPath, [program, f.root, '--history', f.history, '--hook', 'codex'],
      { stdio: [openSync(input, 'r'), 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    receipts.push(new Promise(done => child.on('close', status => done({ status, out }))));
  };
  const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const count = db => db.prepare('SELECT count(*) AS n FROM tracedecay_exchanges WHERE scope=?').get(f.scopeOf(live)).n;
  const { exec } = DatabaseSync.prototype;
  const steps = [];
  const slow = t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (sql === 'VACUUM') {
      // The records are committed and the file is unlocked. Wait for the hook.
      for (let tries = 0; f.open(count) === 0 && tries < 200; tries++) pause(25);
      steps.push(['before rebuild', f.open(count)]);
    }
    const result = exec.call(this, sql);
    if (sql === 'BEGIN IMMEDIATE' && !steps.length) {
      deliver('during');
      pause(1_500);
      steps.push(['while locked', count(this)]);
    }
    return result;
  });
  const result = await f.remove((await f.scan()).scan);
  slow.mock.restore();
  assert.equal(result.state, 'removed');
  assert.deepEqual(steps, [['while locked', 0], ['before rebuild', 1]]);
  deliver('later');
  for (const { status, out } of await Promise.all(receipts)) assert.equal(status, 0, out);
  assert.deepEqual(rowsOf(f).filter(row => row.scope === f.scopeOf(live)).map(row => row.runId),
    ['UserPromptSubmit:id:during', 'UserPromptSubmit:id:later']);
  assert.equal((await f.scan()).state, 'clean');
  assert.deepEqual(await f.leaked(), []);
});

test('an unfinished import blocks removal and what cannot be cleaned is reported', async t => {
  const f = await dirty(t);
  f.open(db => db.prepare('UPDATE tracedecay_history_imports SET remaining=?').run('e'.repeat(64)));
  const bytes = await f.stored();
  const blocked = await f.refusal((await f.scan()).scan);
  assert.equal(blocked.reason, 'conflict');
  assert.match(blocked.diagnostic.recovery, /unfinished/);
  assert.deepEqual(await f.stored(), bytes);
  f.open(db => {
    db.exec('UPDATE tracedecay_history_imports SET remaining=NULL');
    // A marker is longer than the values it replaces here, so neither fits.
    f.legacy(db, session, 'long', { previous: null, messages: user('token=abcdef\n'.repeat(1_800)), summary: null });
    db.prepare('INSERT INTO tracedecay_decisions VALUES (?,?,?,?)').run('project', 3, 'src/lib.rs', JSON.stringify(decision(3, 'token=abcdef\n'.repeat(55))));
    f.legacy(db, session, 'run ' + secrets.aws, { previous: null, messages: user('Named after a key.'), summary: null });
    db.prepare('INSERT INTO tracedecay_exchanges(scope, runId, revision, record) VALUES (?,?,?,?)')
      .run(f.scopeOf(session), 'damaged', 'f'.repeat(64), '{"messages":"' + secrets.github);
  });
  const report = await f.scan();
  const result = await f.remove(report.scan);
  assert.equal(result.state, 'incomplete');
  assert.deepEqual([result.removed.withheld, result.removed.withdrawn], [1, 1]);
  assert.deepEqual(result.remaining.unreadable.map(row => row.runId), ['damaged']);
  assert.equal(result.remaining.found.identifiers.count, 1);
  assert.equal(result.remaining.found.exchanges.count, 0);
  for (const value of [report, result]) for (const secret of Object.values(secrets)) assert.ok(!JSON.stringify(value).includes(secret));
  assert.deepEqual(JSON.parse(rowsOf(f).find(row => row.runId === 'long').record), { previous: null, gap: 'source-withheld' });
  assert.deepEqual((await f.leaked()).sort(), [secrets.aws, secrets.github].sort());
  await f.request({ ...session, operation: 'erase' });
  assert.equal((await f.scan()).unreadable.length, 0, 'erasing the session clears a damaged record');
});

test('removal discards a saved answer and never pays for another summary', async t => {
  const f = await fixture(t);
  const consent = await f.request({ ...session, operation: 'capture-grant' });
  const source = await f.request({ ...session, operation: 'record', runId: 'target', revision: null,
    consentRevision: consent.consentRevision, cursor: consent.cursor, messages: user('Summarize this.') });
  f.open(db => f.legacy(db, session, 'keyed', { previous: null, messages: user('Use ' + secrets.openai), summary: null }));
  const paths = { store: join(f.scratch, 'automation.sqlite'), config: join(f.scratch, 'automation.json'), output: join(f.scratch, 'out') };
  await writeFile(paths.config, JSON.stringify({ version: 1, settings: { enabled: true, backend: 'codex', paidGeneration: 'allowed' }, jobs: [],
    summaryConsent: [session], summaryTargets: [{ ...session, checkoutId: f.checkoutId, runId: 'target', sourceId: source.cursor,
      revision: source.revision, captureRevision: consent.consentRevision, consentRevision: 'f'.repeat(64) }] }));
  let paid = 0;
  const generators = { codex: { summary: async ({ sourceIds }, { beforeDispatch }) => {
    await beforeDispatch();
    paid++;
    return { text: 'Never sent.', billing: 'charged', sourceIds };
  } } };
  const automation = operation => standaloneAutomation({ ...paths, generators, request: operation,
    history: { file: f.history, checkout: Effect.succeed(f.checkoutId) } });
  await automation({ ...session, operation: 'observe-source', newestSourceId: source.cursor });
  // An answer saved after the provider was paid and before it was published.
  const db = new DatabaseSync(paths.store);
  db.exec(`UPDATE summary_queue SET state='claimed', claimId='claim', dispatchedAtMs=1`);
  db.prepare(`INSERT INTO summary_receipts(claimId, provider, sessionId, sourceRevision, newestSourceId, dispatchedAtMs, binding, disposition, billing, answer)
    VALUES ('claim', ?, ?, 1, ?, 1, 'binding', 'completed', 'charged', ?)`).run(session.provider, session.sessionId, source.cursor,
    JSON.stringify({ text: 'Quotes ' + secrets.openai, billing: 'charged' }));
  db.close();
  assert.equal((await f.remove((await f.scan()).scan)).state, 'removed');
  assert.ok((await readFile(paths.store)).includes(secrets.openai), 'a store that was not named is not touched');
  for (let pass = 0; pass < 3; pass++) await automation({ operation: 'tick' });
  assert.equal(paid, 0);
  assert.ok(!(await readFile(paths.store)).includes(secrets.openai));
});

test('the installed command scans by default and refuses a missing, foreign or WAL history', async t => {
  const f = await dirty(t);
  const installed = await installStandalone(f.scratch, { withAddon: false });
  const command = (history, request) => spawnSync(process.execPath,
    [installed.cli, ...(history ? ['--history', history] : []), '--stored-credentials', request], { encoding: 'utf8', cwd: f.scratch, env: installed.env });
  assert.equal(command(null, '{}').status, 2);
  for (const request of ['', '{"operation":"remove"}', '{"operation":"remove","scan":"yes"}', '{"operation":"scan","all":true}'])
    assert.equal(JSON.parse(command(f.history, request).stdout).state, 'invalid-input', request);
  assert.equal(JSON.parse(command(join(f.scratch, 'absent.sqlite'), '{}').stdout).state, 'unavailable');
  assert.ok(!(await readdir(f.scratch)).includes('absent.sqlite'));
  const wal = join(f.scratch, 'wal.sqlite');
  await writeFile(wal, await readFile(f.history), { mode: 0o600 });
  await writeFile(wal + '-wal', '');
  assert.equal(JSON.parse(command(wal, '{}').stdout).state, 'incompatible');

  const scanned = command(f.history, '{}');
  assert.equal(scanned.status, 0, scanned.stderr);
  const { scan, state } = JSON.parse(scanned.stdout);
  assert.equal(state, 'found');
  const removed = command(f.history, JSON.stringify({ operation: 'remove', scan }));
  assert.equal(removed.status, 0, removed.stdout);
  for (const secret of Object.values(secrets)) assert.ok(!(scanned.stdout + scanned.stderr + removed.stdout + removed.stderr).includes(secret));
  assert.deepEqual(await f.leaked(), []);
});

test('importing an old archive leaves no digest of its original text in the record', async t => {
  const f = await fixture(t);
  const scope = f.scopeOf(session);
  const original = { previous: null, messages: user('password=' + secrets.pin), summary: null };
  const published = { ...original, previous: hash([scope, 'run', original]), summary: 'Done.' };
  await f.request({ ...session, operation: 'import', archive: { version: 1, scope,
    entries: [{ runId: 'run', revision: hash([scope, 'run', published]), record: JSON.stringify(published) }] } });
  assert.ok(!(await f.stored()).includes(published.previous));
});
