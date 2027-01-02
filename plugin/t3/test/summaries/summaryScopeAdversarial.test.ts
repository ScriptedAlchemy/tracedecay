import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { standaloneAutomation } from '../../standalone.ts';
import { automationHostLayer, automationStoreLayer, withAutomationLease } from '../../src/automation/runtime.ts';
import { SummaryQueue, type SummaryQueueShape } from '../../src/automation/summaryQueue.ts';
import { checkoutIdentity } from '../../src/core/standaloneIdentity.ts';
import { standaloneAutomationAdapter, type StandaloneGenerator } from '../../src/standaloneAutomation.ts';
import { installStandalone, runCli } from '../standaloneFixture.mjs';

const key = { provider: 'local', sessionId: 'scope-fixture' };
const run = { ...key, runId: 'first' };
const summary = { ...key, operation: 'summary' };
const receipts = { ...key, operation: 'summary-receipts' };
const observe = { ...key, operation: 'observe-source', newestSourceId: 1 };
const erase = { ...key, operation: 'erase-source', newestSourceId: 0, erasedFromSourceId: 1 };
const tick = { operation: 'tick' };

type Request = Readonly<Record<string, unknown>> & { readonly operation: string };
type Receipts = Effect.Success<ReturnType<SummaryQueueShape['receipts']>>;
type Generators = Readonly<Record<string, StandaloneGenerator>>;

const bind = (paths: { readonly store: string; readonly output: string; readonly config: string }) => Layer.mergeAll(
  automationStoreLayer({ file: paths.store, outputRoot: paths.output }),
  automationHostLayer(standaloneAutomationAdapter(paths)),
);
type Lease = Parameters<typeof withAutomationLease>[0];

async function sendTick(options: { readonly store: string; readonly config: string; readonly output: string;
  readonly root: string; readonly history: string; readonly generators: Generators }) {
  assert.ok(standaloneAutomation);
  await standaloneAutomation({ ...options, request: tick });
}

async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'td-summary-scope-')));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const installation = await installStandalone(dir, { withAddon: false });
  const paths = { store: join(dir, 'jobs.sqlite'), config: join(dir, 'config.json'), output: join(dir, 'out') };
  const git = (...args: string[]) => execFileSync('git', args, { env: installation.env, encoding: 'utf8' }).trim();
  const repo = (name: string) => {
    const root = join(dir, name);
    git('init', '-q', '--template=', root);
    return root;
  };
  const root = repo('repo');
  const history = join(dir, 'history.sqlite');
  const conversation = (request: Request, file = history) => runCli(installation, dir, 'conversation-' + request.operation,
    [root, '--history', file, '--conversation'], { input: JSON.stringify(request) });
  const automation = (request: Request, { checkout = root, file = history, status = 0 } = {}) => runCli(
    installation, dir, 'automation-' + request.operation, [
      checkout, '--history', file, '--automation', JSON.stringify(request),
      '--automation-store', paths.store, '--automation-config', paths.config, '--automation-output', paths.output,
    ], { status },
  );
  const leased = <A, E>(work: Effect.Effect<A, E, Layer.Success<ReturnType<typeof bind>>>, options: Partial<Lease> = {}) =>
    Effect.runPromise(withAutomationLease({ owner: 'test-holder', leaseTtlMs: 60_000, ...options }, work).pipe(Effect.provide(bind(paths))));
  const ownerRows = () => {
    const db = new DatabaseSync(paths.store, { readOnly: true });
    try {
      return db.prepare('SELECT name, owner, drained FROM summary_owner').all().map(row => ({ ...row }));
    } finally {
      db.close();
    }
  };
  const filesFor = async (file: string) => (await readdir(dir)).filter(name =>
    name === basename(file) || name.startsWith(basename(file) + '-')).sort();
  return { dir, paths, git, repo, root, history, conversation, automation, leased, ownerRows, filesFor };
}

async function seedSummary(s: Awaited<ReturnType<typeof fixture>>) {
  const grant = s.conversation({ ...key, operation: 'capture-grant' });
  const source = s.conversation({
    ...run, operation: 'record', revision: null, consentRevision: grant.consentRevision, cursor: grant.cursor,
    messages: [{ id: 'question', role: 'user', text: 'Which name?' }, { id: 'answer', role: 'assistant', text: 'Scope.' }],
  });
  const { checkoutId } = await Effect.runPromise(checkoutIdentity(s.root));
  await writeFile(s.paths.config, JSON.stringify({
    version: 1, settings: { enabled: true, backend: 'fixture', paidGeneration: 'allowed' }, jobs: [], summaryConsent: [key],
    summaryTargets: [{ ...run, checkoutId, sourceId: source.cursor, revision: source.revision,
      captureRevision: grant.consentRevision, consentRevision: 'c'.repeat(64) }],
  }));
  assert.equal(s.automation({ ...observe, newestSourceId: source.cursor }).entry.state, 'pending');
  return source;
}

test('an initialized unbound store stays byte-identical on summary and receipt reads', async t => {
  const s = await fixture(t);
  s.conversation({ ...key, operation: 'capture-grant' });
  await s.leased(Effect.void);
  assert.deepEqual(s.ownerRows(), []);
  const storeBefore = await readFile(s.paths.store);
  const historyBefore = await readFile(s.history);
  const filesBefore = await s.filesFor(s.paths.store);

  assert.equal(s.automation(summary).entry, null);
  assert.deepEqual(s.automation(receipts).receipts, []);

  assert.deepEqual(s.ownerRows(), []);
  assert.deepEqual(await readFile(s.paths.store), storeBefore);
  assert.deepEqual(await s.filesFor(s.paths.store), filesBefore);
  assert.deepEqual(await readFile(s.history), historyBefore);
});

test('a summary read against a fresh store does not create database files', async t => {
  const s = await fixture(t);
  s.conversation({ ...key, operation: 'capture-grant' });
  assert.deepEqual(await s.filesFor(s.paths.store), []);

  assert.equal(s.automation(summary).entry, null);

  assert.deepEqual(await s.filesFor(s.paths.store), []);
});

test('only the bound checkout and physical history can read or change a summary', async t => {
  const s = await fixture(t);
  await seedSummary(s);
  const before = s.automation(summary).entry;
  const checkout = await Effect.runPromise(checkoutIdentity(s.root));
  const stamp = await lstat(s.history, { bigint: true });
  const identity = [stamp.dev, stamp.ino, stamp.birthtimeNs].join(':');
  const owner = createHash('sha256').update(JSON.stringify([checkout.checkoutId, identity])).digest('hex');
  assert.deepEqual(s.ownerRows(), [{ name: 'history', owner, drained: 0 }]);

  s.git('-C', s.root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'Fixture');
  const sibling = join(s.dir, 'sibling');
  s.git('-C', s.root, 'worktree', 'add', '-q', '--detach', sibling);
  const other = s.repo('other');
  const siblingIdentity = await Effect.runPromise(checkoutIdentity(sibling));
  const otherIdentity = await Effect.runPromise(checkoutIdentity(other));
  assert.equal(siblingIdentity.projectId, checkout.projectId);
  assert.notEqual(siblingIdentity.checkoutId, checkout.checkoutId);
  assert.notEqual(otherIdentity.projectId, checkout.projectId);

  const alternateHistory = join(s.dir, 'other-history.sqlite');
  s.conversation({ ...key, operation: 'capture-grant' }, alternateHistory);
  const historyBefore = await readFile(s.history);
  const alternateBefore = await readFile(alternateHistory);
  for (const [label, scope] of Object.entries({
    'linked worktree': { checkout: sibling },
    'different repository': { checkout: other },
    'different history file': { file: alternateHistory },
  })) {
    for (const request of [summary, receipts, erase, tick]) {
      assert.equal(s.automation(request, { ...scope, status: 1 }).state, 'denied', label + ' ' + request.operation);
    }
  }
  assert.deepEqual(s.automation(summary).entry, before);
  assert.deepEqual(s.ownerRows(), [{ name: 'history', owner, drained: 0 }]);
  assert.deepEqual(await readFile(s.history), historyBefore);
  assert.deepEqual(await readFile(alternateHistory), alternateBefore);
});

test('renaming a byte-identical history over the bound path between commands is denied', async t => {
  const s = await fixture(t);
  await seedSummary(s);
  const ownerBefore = s.ownerRows();
  const original = await lstat(s.history, { bigint: true });
  const bytes = await readFile(s.history);
  const replacement = join(s.dir, 'replacement.sqlite');
  await writeFile(replacement, bytes, { mode: 0o600 });
  await rename(replacement, s.history);
  const current = await lstat(s.history, { bigint: true });
  assert.notEqual(current.ino, original.ino);

  for (const request of [summary, erase]) {
    assert.equal(s.automation(request, { status: 1 }).state, 'denied');
  }
  assert.deepEqual(s.ownerRows(), ownerBefore);
  assert.deepEqual(await readFile(s.history), bytes);
});

test('replacement after dispatch leaves the answer unpublished and the replacement untouched', async t => {
  const s = await fixture(t);
  const source = await seedSummary(s);
  const ownerBefore = s.ownerRows();
  const bytes = await readFile(s.history);
  const replacement = join(s.dir, 'replacement.sqlite');
  await writeFile(replacement, bytes, { mode: 0o600 });
  let sends = 0;
  const generators: Generators = { fixture: { summary: async ({ sourceIds }, { beforeDispatch }) => {
    await beforeDispatch();
    sends++;
    await rename(replacement, s.history);
    return { sourceIds, text: 'Disposable answer', billing: 'none' };
  } } };

  await sendTick({ ...s.paths, root: s.root, history: s.history, generators });

  assert.equal(sends, 1);
  assert.deepEqual(s.ownerRows(), ownerBefore);
  assert.deepEqual(await readFile(s.history), bytes);
  assert.partialDeepStrictEqual(s.conversation({ ...run, operation: 'plan' }), { revision: source.revision, published: false });
  assert.equal(s.automation(summary, { status: 1 }).state, 'denied');
});

test('a separate CLI process cannot bind or write while the automation lease is held', async t => {
  const s = await fixture(t);
  s.conversation({ ...key, operation: 'capture-grant' });
  await s.leased(Effect.promise(async () => {
    const storeBefore = await readFile(s.paths.store);
    const historyBefore = await readFile(s.history);
    assert.deepEqual(s.ownerRows(), []);

    assert.equal(s.automation(observe, { status: 1 }).state, 'busy');
    assert.equal(s.automation(summary).entry, null);

    assert.deepEqual(s.ownerRows(), []);
    assert.deepEqual(await readFile(s.paths.store), storeBefore);
    assert.deepEqual(await readFile(s.history), historyBefore);
  }));
  assert.equal(s.automation(observe).entry.state, 'pending');
  assert.equal(s.ownerRows().length, 1);
});

test('a foreign checkout cannot recover an abandoned summary claim before it is denied', async t => {
  const s = await fixture(t);
  await seedSummary(s);
  const claims = await s.leased(SummaryQueue.use(queue => queue.claimDue(Date.now(), 1)));
  assert.equal(claims.length, 1);
  const before = s.automation(summary).entry;
  assert.equal(before.state, 'claimed');

  assert.equal(s.automation(tick, { checkout: s.repo('other'), status: 1 }).state, 'denied');

  const after = s.automation(summary).entry;
  assert.deepEqual(after, before);
});

test('a binding acquired after preflight fences takeover before abandoned claims are recovered', async t => {
  const s = await fixture(t);
  const historyOwner = 'other-checkout';
  assert.equal(await s.leased(SummaryQueue.use(queue => queue.verifyOwner(historyOwner))), null);
  await seedSummary(s);
  const [claim] = await s.leased(SummaryQueue.use(queue => queue.claimDue(Date.now(), 1)));
  await assert.rejects(s.leased(Effect.void, { historyOwner }), { reason: 'denied' });
  assert.ok(claim);
  assert.equal(s.automation(summary).entry.claimId, claim.claimId);
  assert.equal(s.automation(observe).entry.state, 'pending');
});

test('a missing history path cannot bypass a bound store on reading', async t => {
  const s = await fixture(t);
  await seedSummary(s);
  const missing = join(s.dir, 'missing.sqlite');
  const response = s.automation(summary, { file: missing, status: 1 });
  assert.ok(['denied', 'unavailable'].includes(response.state), JSON.stringify(response));
  assert.deepEqual(await s.filesFor(missing), []);
});

test('a missing history path cannot bypass a bound store on mutation', async t => {
  const s = await fixture(t);
  await seedSummary(s);
  const before = s.automation(summary).entry;
  const missing = join(s.dir, 'missing.sqlite');
  const response = s.automation(erase, { file: missing, status: 1 });
  assert.ok(['denied', 'unavailable'].includes(response.state), JSON.stringify(response));
  assert.deepEqual(s.automation(summary).entry, before);
  assert.deepEqual(await s.filesFor(missing), []);
});

test('missing and existing native-profile paths preserve the typed refusal and file bytes', async t => {
  const s = await fixture(t);
  await s.leased(Effect.void);
  const native = join(s.dir, 'sessions.db');
  const expectNativeRefusal = (request: Request) => assert.partialDeepStrictEqual(s.automation(request, { file: native, status: 1 }), {
    state: 'incompatible', diagnostic: { format: 'native-profile' },
  });
  for (const request of [summary, observe, tick]) expectNativeRefusal(request);
  assert.deepEqual(await s.filesFor(native), []);

  const db = new DatabaseSync(native);
  try {
    db.exec("CREATE TABLE sessions (note TEXT); INSERT INTO sessions VALUES ('disposable native data')");
  } finally {
    db.close();
  }
  await chmod(native, 0o600);
  const before = await readFile(native);
  for (const request of [summary, observe, tick]) expectNativeRefusal(request);
  assert.deepEqual(await readFile(native), before);
  assert.deepEqual(await s.filesFor(native), ['sessions.db']);
  assert.deepEqual(s.ownerRows(), []);
});

for (const replace of ['checkout', 'common directory']) test(
  `a replaced ${replace} between preparation and admission prevents dispatch`, async t => {
    const s = await fixture(t);
    const source = await seedSummary(s);
    const original = replace === 'checkout' ? s.root : join(s.root, '.git');
    const moved = join(s.dir, 'moved');
    let prepared = false;
    let sent = false;
    const generators: Generators = { fixture: { summary: async ({ sourceIds }, { beforeDispatch }) => {
      await rename(original, moved);
      s.git('init', '-q', '--template=', s.root);
      prepared = true;
      try {
        await beforeDispatch();
        sent = true;
        return { sourceIds, text: 'Not authorized', billing: 'none' };
      } finally {
        await rename(original, join(s.dir, 'replacement'));
        await rename(moved, original);
      }
    } } };
    await sendTick({ ...s.paths, root: s.root, history: s.history, generators });
    assert.equal(prepared, true);
    assert.equal(sent, false);
    assert.deepEqual(s.automation(receipts).receipts, []);
    assert.partialDeepStrictEqual(s.conversation({ ...run, operation: 'plan' }), { revision: source.revision, published: false });
  },
);

test('a retargeted checkout alias after dispatch prevents publication in the original checkout', async t => {
  const s = await fixture(t);
  const source = await seedSummary(s);
  const alias = join(s.dir, 'alias');
  const other = s.repo('other');
  await symlink(s.root, alias, 'junction');
  let sends = 0;
  const generators: Generators = { fixture: { summary: async ({ sourceIds }, { beforeDispatch }) => {
    await beforeDispatch();
    sends++;
    await rm(alias);
    await symlink(other, alias, 'junction');
    return { sourceIds, text: 'No longer authorized', billing: 'charged' };
  } } };
  await sendTick({ ...s.paths, root: alias, history: s.history, generators });
  assert.equal(sends, 1);
  assert.partialDeepStrictEqual(s.conversation({ ...run, operation: 'plan' }), { revision: source.revision, published: false });
  const { receipts: rows }: { receipts: Receipts } = s.automation(receipts);
  assert.deepEqual(rows.map(row => row.disposition), ['completed']);
});
