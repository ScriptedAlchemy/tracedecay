import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { RunId } from '@t3tools/contracts';
import type { FeatureEvidence } from '@t3tools/plugin-api/feature-evidence';
import { test, type TestContext } from '@rstest/core';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import { rstestArgs } from '../rstestProcess.ts';
import type { hostedSummaryHistoryDefinition } from '../../src/lcm/hostedDefinition.ts';
import { currentFixtureHost } from '../fixtureHost.mjs';
import { generationWorker } from '../generationFixture.mjs';
import { reviewFixture } from '../reviewFixture.mjs';
import { installStandalone, runCli } from '../standaloneFixture.mjs';
import { exchange, modelSelection } from '../summaryExchange.mjs';

const repo = resolve(import.meta.dirname, '../../../..');
const provider = 'codex';
const sessionId = 'c73a0016-5046-4e3c-8230-3b96ca953b89';
const sharedText = 'The overlap marker is cobalt.';
const resumedText = 'The external continuation marker is vermilion.';
const transcriptText = 'The transcript-only marker is indigo.';

function disposable(t: TestContext, prefix: string) {
  const path = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.onTestFinished(() => rmSync(path, { force: true, recursive: true }));
  return path;
}

function providerEnv(directory: string) {
  return { HOME: directory, USERPROFILE: directory, XDG_CONFIG_HOME: directory,
    CODEX_HOME: join(directory, '.codex'), CLAUDE_CONFIG_DIR: join(directory, '.claude') };
}

function seedHomes(home: ReturnType<typeof providerEnv>, cwd: string) {
  const rows = {
    [join(home.CODEX_HOME, 'sessions', '2026', '01', '01', 'rollout-' + sessionId + '.jsonl')]: [
      { type: 'session_meta', payload: { id: sessionId, cwd, originator: 'T3 Code' } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: transcriptText }] } },
    ],
    [join(home.CLAUDE_CONFIG_DIR, 'projects', 'fixture', sessionId + '.jsonl')]: [
      { type: 'assistant', sessionId, cwd, entrypoint: 't3-code', message: { role: 'assistant', content: [{ type: 'text', text: transcriptText }] } },
    ],
  };
  for (const [file, entries] of Object.entries(rows)) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, entries.map(row => JSON.stringify(row) + '\n').join(''));
  }
  return Object.keys(rows)[0]!;
}

const guardSource = String.raw`
import childProcess from 'node:child_process';
import fs from 'node:fs';
import promises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { basename, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const roots = JSON.parse(process.env.TD_PROVIDER_HOME_ROOTS);
function refuse(operation) {
  fs.appendFileSync(process.env.TD_PROVIDER_HOME_AUDIT, operation + '\n');
  throw new Error(operation);
}
for (const api of [fs, promises]) {
  for (const name of Object.keys(api)) {
    if (!/^(open|read|opendir|stat|lstat|realpath|exists|access|glob|watch)/.test(name) || typeof api[name] !== 'function') continue;
    const original = api[name];
    api[name] = function (path, ...args) {
      const raw = path instanceof URL && path.protocol === 'file:' ? fileURLToPath(path) : path;
      const candidate = typeof raw === 'string' || Buffer.isBuffer(raw) ? resolve(String(raw)) : undefined;
      if (candidate && roots.some(root => candidate === root || candidate.startsWith(root + sep))) {
        refuse('Unexpected provider home access: ' + name + ' ' + candidate);
      }
      return original.call(this, path, ...args);
    };
  }
}
for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']) {
  const original = childProcess[name];
  childProcess[name] = function (file, ...args) {
    if (!['spawn', 'spawnSync', 'execFile', 'execFileSync'].includes(name) || !/^git(?:\.exe)?$/i.test(basename(String(file)))) {
      refuse('Unexpected child process: ' + name + ' ' + file);
    }
    return original.call(this, file, ...args);
  };
}
const listen = net.Server.prototype.listen;
const connect = net.Socket.prototype.connect;
let manifestPort;
net.Server.prototype.listen = function (port, host, ...args) {
  if (port !== 0 || host !== '127.0.0.1' || manifestPort !== undefined) refuse('Unexpected listener');
  this.once('listening', () => { manifestPort = this.address().port; });
  return listen.call(this, port, host, ...args);
};
net.Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (options?.host !== '127.0.0.1' || Number(options.port) !== manifestPort) refuse('Unexpected connection');
  return connect.apply(this, args);
};
syncBuiltinESMExports();
`;
const denyProviderHomes = 'data:text/javascript;base64,' + Buffer.from(guardSource).toString('base64');

function guardedEnv(scratch: string, hostedHome: ReturnType<typeof providerEnv>, standaloneHome: ReturnType<typeof providerEnv>) {
  return {
    TD_PROVIDER_HOME_ROOTS: JSON.stringify([...new Set([
      hostedHome.CODEX_HOME, hostedHome.CLAUDE_CONFIG_DIR, standaloneHome.CODEX_HOME, standaloneHome.CLAUDE_CONFIG_DIR,
    ])]),
    TD_PROVIDER_HOME_AUDIT: join(scratch, 'provider-reads.log'),
    NODE_OPTIONS: '--import=' + denyProviderHomes,
  };
}

if (process.env.TD_PROVIDER_HOME_CHILD) {
  test('T3 persists and recalls hosted evidence through its own stores', async t => {
    const scratch = process.env.TD_PROVIDER_HOME_CHILD;
    assert.ok(scratch);
    const projectId = 'provider-home';
    const host = await currentFixtureHost(t, projectId, scratch);
    const scope = { environmentId: host.environmentId, projectId, threadId: 'hosted' };
    const fork = { ...scope, threadId: 'fork' };
    let generated = 0;
    const drain = await generationWorker(modelSelection.instanceId, ({ prompt }: { prompt: string }) => Effect.sync(() => {
      generated++;
      const sources: { text: string; key: string }[] = JSON.parse(prompt.split('\n')[1]!);
      assert.deepEqual(sources.map(({ text }) => text), ['Where was the marker?', sharedText]);
      return { statements: [{ text: sharedText, sourceKeys: [sources[1]!.key] }] };
    }));
    const { client } = reviewFixture(host, scope);
    await host.run(host.createProject, host.infrastructure);
    await host.run(Effect.gen(function* () {
      const sink = yield* host.Sink.EventSinkV2;
      const at = yield* DateTime.now;
      const nativeRef = { driver: provider, nativeId: sessionId, strength: 'strong' } as const;
      const providerRow = (id: string, owner: string, providerInstanceId: string, nativeThreadRef: typeof nativeRef | null) => ({
        id, driver: provider, providerInstanceId, providerSessionId: 'session-' + id, appThreadId: owner,
        ownerNodeId: null, nativeThreadRef, nativeConversationHeadRef: null, status: 'idle',
        firstRunOrdinal: 1, lastRunOrdinal: 1, handoffIds: [], forkedFrom: null, createdAt: at, updatedAt: at,
      });
      const original = providerRow('original', scope.threadId, modelSelection.instanceId, nativeRef);
      const writeProvider = (id: string, row: ReturnType<typeof providerRow>) => sink.write({ events: [{ id, type: 'provider-thread.updated',
        threadId: row.appThreadId, occurredAt: at, payload: row }] });
      yield* sink.write({ events: [host.threadCreated(scope), host.threadCreated(fork, {
        lineage: { parentThreadId: scope.threadId, relationshipToParent: 'fork', rootThreadId: scope.threadId },
      })] });
      yield* writeProvider('original-provider', original);
      yield* writeProvider('fork-provider', providerRow('forked', fork.threadId, 'other-instance', null));
      const evidence = yield* host.Evidence.FeatureEvidenceHost;
      const bound = (owner: typeof scope): FeatureEvidence['Service'] => evidence.bind({ scope: owner, version: '3', isCurrent: Effect.succeed(true) });
      const providers = (owner: typeof scope) => Effect.gen(function* () {
        const source = bound(owner);
        const { revision } = yield* source.readWorkspace;
        const page = yield* source.query({ kind: 'provider-thread', revision, limit: 10 });
        return yield* Effect.forEach(page.items, ({ id }) => source.readRecord({ kind: 'provider-thread', id,
          revision, offset: 0, limit: 2000 }).pipe(Effect.map(({ json }): ReturnType<typeof providerRow> => JSON.parse(json))));
      });
      assert.deepEqual((yield* providers(scope)).map(({ nativeThreadRef, providerInstanceId }) =>
        [nativeThreadRef, providerInstanceId]), [[nativeRef, modelSelection.instanceId]]);
      assert.deepEqual((yield* providers(fork)).map(({ nativeThreadRef }) => nativeThreadRef), [null]);
      const foreign = yield* Effect.flip(bound({ ...scope, environmentId: 'foreign' }).readWorkspace);
      assert.equal(foreign.reason, 'invalid-scope');
      const { read, write } = yield* client;
      const summaryHistory = (input: typeof hostedSummaryHistoryDefinition.input.Type):
        Effect.Effect<typeof hostedSummaryHistoryDefinition.output.Type> => read('thread-summary-history', input);
      const search = (query: string) => summaryHistory({ query });
      assert.deepEqual(yield* search('cobalt'), { state: 'disabled' });
      yield* write('enable', 'summary', 'configure', { enabled: true, modelSelection });
      const turn = exchange(scope.threadId, 1, yield* DateTime.now, {
        input: { text: 'Where was the marker?' }, replies: [{ text: sharedText }],
      });
      yield* sink.write({ events: [turn.started] });
      yield* sink.write({ events: turn.terminal });
      assert.equal(yield* drain, 1);
      using db = new DatabaseSync(join(scratch, 'host.sqlite'), { readOnly: true });
      const commits = db.prepare(`SELECT COUNT(*) AS count FROM plugin_project_commits WHERE collection_id = 'summaries'`);
      const messages = db.prepare(`SELECT COUNT(*) AS count FROM orchestration_v2_projection_messages WHERE thread_id = ?`);
      const publications = db.prepare(`SELECT COUNT(*) AS count FROM plugin_project_records
        WHERE collection_id = 'summaries' AND json_extract(value_json, '$.status') = 'published'`).get()?.count;
      const summaryWrites = commits.get()?.count;
      assert.equal(publications, 1);
      assert.ok(typeof summaryWrites === 'number' && summaryWrites > 0);
      assert.equal(messages.get(scope.threadId)?.count, 2);
      yield* sink.write({ events: [turn.duplicate] });
      assert.equal(yield* drain, 0);
      assert.equal(generated, 1);
      assert.equal(commits.get()?.count, summaryWrites);
      assert.equal(messages.get(scope.threadId)?.count, 2);
      const result = yield* search('cobalt');
      assert.equal(result.state, 'matches');
      assert.deepEqual(result.summaries.map(({ runId }) => runId), ['run-1']);
      console.log(JSON.stringify({ hostedMessages: messages.get(scope.threadId)?.count, hostedSummaryOffers: generated,
        hostedSummaryWrites: summaryWrites, hostedSearchHits: result.summaries.length }));
      const reopened = yield* summaryHistory({ runId: RunId.make('run-1') });
      assert.equal(reopened.state, 'ready');
      assert.deepEqual(reopened.excerpts.map(({ text }) => text), [sharedText]);
      for (const query of ['indigo', 'vermilion']) {
        const absent = yield* search(query);
        assert.ok('summaries' in absent);
        assert.deepEqual(absent.summaries, []);
      }

      yield* writeProvider('transferred-provider', { ...original, appThreadId: fork.threadId });
      assert.deepEqual(yield* providers(scope), []);
      assert.deepEqual((yield* providers(fork)).map(({ id, nativeThreadRef }) => [id, nativeThreadRef]),
        [['forked', null], ['original', nativeRef]]);
      yield* write('revoke', 'summary', 'configure', { enabled: false });
      assert.deepEqual(yield* search('cobalt'), { state: 'disabled' });
      const thread = yield* (yield* host.Projection.ProjectionStoreV2).getThread(scope.threadId);
      yield* sink.write({ events: [{ id: 'delete-hosted', type: 'thread.deleted', threadId: scope.threadId,
        occurredAt: at, payload: { ...thread, deletedAt: at } }] });
      const deleted = bound(scope);
      const workspace = yield* deleted.readWorkspace;
      assert.equal(workspace.threadDeleted, true);
      assert.equal((yield* Effect.flip(deleted.query({ kind: 'message', revision: workspace.revision, limit: 10 }))).reason,
        'invalid-scope');
    }));
  });
} else {
  for (const shared of [true, false]) {
    test('T3 and standalone capture with ' + (shared ? 'a shared provider home' : 'separate provider homes'), {
      timeout: 120_000,
    }, async t => {
      assert.ok(process.env.T3_ROOT, 'T3_ROOT must point to the pinned T3 checkout');
      const scratch = disposable(t, 'td-provider-home-');
      const hostedHome = providerEnv(join(scratch, 'hosted-home'));
      const standaloneHome = shared ? hostedHome : providerEnv(join(scratch, 'external-provider-home'));
      const root = join(scratch, 'repo');
      const worktree = join(scratch, 'linked');
      const history = join(scratch, 'standalone.sqlite');
      const hostedTranscript = seedHomes(hostedHome, root);
      const transcript = shared ? hostedTranscript : seedHomes(standaloneHome, root);
      const install = await installStandalone(scratch, { withAddon: false });
      const guard = guardedEnv(scratch, hostedHome, standaloneHome);
      for (const [script, refusal] of [
        ['require("node:fs").readdirSync(process.env.CODEX_HOME)', /Unexpected provider home access: readdirSync/],
        ['require("node:net").connect("no-daemon.sock")', /Unexpected connection/],
      ] as const) {
        const control = spawnSync(process.execPath, ['-e', script], {
          env: { ...hostedHome, ...guard, TD_PROVIDER_HOME_AUDIT: join(scratch, 'guard-control.log') }, encoding: 'utf8',
        });
        assert.ifError(control.error);
        assert.notEqual(control.status, 0);
        assert.match(control.stderr, refusal);
      }
      const git = (...args: string[]) => execFileSync('git', args, { env: install.env, cwd: scratch });
      git('init', '-q', '-b', 'main', '--template=', root);
      git('-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'start');
      git('-C', root, 'worktree', 'add', '-qb', 'linked', worktree);
      Object.assign(install.env, standaloneHome, guard);
      const run = (checkout: string, option: string[], input: object, status = 0) => runCli(install, scratch, 'provider-home',
        [checkout, '--history', history, ...option], { input: JSON.stringify(input), status });
      const conversation = (operation: string, fields?: object, status?: number, checkout = root) => run(checkout, ['--conversation'],
        { provider, sessionId, operation, ...fields }, status);
      const catalog = JSON.parse(readFileSync(join(repo, 'tests/fixtures/packaged_host_events/codex.json'), 'utf8'));
      const stop = catalog.events.find(({ identity }: { identity: string }) => identity === 'stop').request;
      let offers = 0;
      const observe = (turn: string | undefined, text: string | null, status?: number, checkout = root, id = sessionId) => {
        offers++;
        return run(checkout, ['--hook', provider], {
          ...stop, session_id: id, turn_id: turn, cwd: checkout, transcript_path: transcript, last_assistant_message: text,
        }, status);
      };
      const recall = (query: string): { hits: { id: string }[]; gaps: { runId: string; gap: string }[] } => conversation('recall', { target: 'messages', query });
      // Rstest's coordinator opens a build server. Preload the guard in the test worker.
      const hosted = () => spawnSync(process.execPath, [...rstestArgs(import.meta.filename), '--pool', 'forks',
        '--pool.execArgv=--import=' + denyProviderHomes, '--disableConsoleIntercept'], {
        cwd: scratch, encoding: 'utf8', timeout: 90_000,
        env: { ...install.env, ...hostedHome, NODE_OPTIONS: undefined, T3_ROOT: process.env.T3_ROOT, TD_BUILD_DIST: process.env.TD_BUILD_DIST ?? join(repo, 'plugin/t3/dist'),
          TD_TEST_CASE: 'hosted', TD_PROVIDER_HOME_CHILD: scratch },
      });

      assert.deepEqual(observe('hosted', sharedText, 1), { state: 'unavailable' });
      assert.throws(() => readFileSync(history), { code: 'ENOENT' });
      conversation('capture-grant', { sessionId: 'unrelated' });
      assert.deepEqual(observe('hosted', sharedText, 1), { state: 'denied' });
      const grant = conversation('capture-grant');
      assert.equal(grant.cursor, 0);
      const saved = observe('external', resumedText);
      assert.equal(saved.cursor, 1);
      assert.deepEqual(observe('external', resumedText, 1), { state: 'stale' });
      assert.deepEqual(observe('foreign-worktree', resumedText, 1, worktree), { state: 'denied' });
      assert.deepEqual(observe('foreign-fork', resumedText, 1, root, 'another-native-session'), { state: 'denied' });
      assert.deepEqual(recall('vermilion').hits.map(({ id }) => id), [saved.runId]);
      assert.deepEqual(recall('cobalt').hits, []);
      assert.deepEqual(recall('indigo').hits, []);
      const standaloneOnlyOffers = offers;
      console.log(JSON.stringify({ source: 'standalone-only', providerWalks: 0, providerBytes: 0,
        offers, writes: saved.cursor, searchHits: recall('vermilion').hits.length }));

      const beforeHosted = readFileSync(history);
      const started = hosted();
      assert.ifError(started.error);
      assert.equal(started.status, 0, started.stdout + started.stderr);
      const hostedCounts = started.stdout.match(/^(\{"hostedMessages".+\})$/m);
      assert.ok(hostedCounts, 'Hosted counts were missing');
      console.log(JSON.stringify({ source: 'hosted', providerWalks: 0, providerBytes: 0, ...JSON.parse(hostedCounts[1]!) }));
      assert.deepEqual(readFileSync(history), beforeHosted);
      assert.equal(conversation('capture-status').cursor, 1);
      assert.deepEqual(recall('cobalt').hits, []);
      assert.deepEqual(recall('vermilion').hits.map(({ id }) => id), [saved.runId]);

      const overlapping = observe('hosted', sharedText);
      assert.equal(overlapping.cursor, 2);
      assert.deepEqual(observe('hosted', sharedText, 1), { state: 'stale' });
      const overlapHits = recall('cobalt').hits;
      assert.deepEqual(overlapHits.map(({ id }) => id), [overlapping.runId]);
      console.log(JSON.stringify({ source: 'standalone-with-hosted-records', providerWalks: 0, providerBytes: 0,
        offers: offers - standaloneOnlyOffers, writes: overlapping.cursor - saved.cursor, searchHits: overlapHits.length }));

      const firstMissingId = observe(undefined, resumedText);
      const secondMissingId = observe(undefined, resumedText);
      assert.equal(firstMissingId.cursor, 3);
      assert.equal(secondMissingId.cursor, 4);
      const resumedIds = [saved, firstMissingId, secondMissingId].map(({ runId }) => runId);
      assert.deepEqual(new Set(recall('vermilion').hits.map(({ id }) => id)), new Set(resumedIds));
      const gap = observe('missing-message', null);
      assert.equal(gap.cursor, 5);
      assert.equal(gap.gap, 'source-unavailable');
      assert.deepEqual(recall('indigo').gaps.map(({ runId, gap }) => [runId, gap]), [[gap.runId, 'source-unavailable']]);
      {
        using db = new DatabaseSync(history, { readOnly: true });
        const rows = db.prepare('SELECT runId FROM tracedecay_exchanges ORDER BY sequence').all();
        assert.deepEqual(rows.map(({ runId }) => runId), [saved.runId, overlapping.runId,
          firstMissingId.runId, secondMissingId.runId, gap.runId]);
      }
      conversation('capture-revoke');
      assert.deepEqual(observe('revoked', resumedText, 1), { state: 'denied' });
      assert.deepEqual(conversation('capture-status'), { state: 'disabled', cursor: 5 });
      assert.deepEqual(new Set(recall('vermilion').hits.map(({ id }) => id)), new Set(resumedIds));
      assert.deepEqual(conversation('erase'), { erased: 5 });
      assert.deepEqual(conversation('recall', { target: 'messages', query: 'vermilion' }, 1), { state: 'unavailable' });
      assert.deepEqual(observe('erased', resumedText, 1), { state: 'denied' });
      assert.throws(() => readFileSync(guard.TD_PROVIDER_HOME_AUDIT), { code: 'ENOENT' });
    });
  }
}
