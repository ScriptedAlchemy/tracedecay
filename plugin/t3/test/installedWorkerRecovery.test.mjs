import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { enableCompileCache, flushCompileCache } from 'node:module';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import * as Context from 'effect/Context';
import * as DateTime from 'effect/DateTime';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import { decisionCurationDomain, decisionFeedbackCollection, recordDecisionFeedback } from '../src/curation/definition.ts';
import { readDecisions } from '../src/decisionSearchDefinition.ts';
import { decisionDomain, decisions, remember, retract } from '../src/impact.ts';
import { hostedSummaryStorage } from '../src/lcm/hosted.ts';
import { configureHostedSummary, hostedSummaryDomain, hostedSummaryHistoryDefinition } from '../src/lcm/hostedDefinition.ts';
import { openPanel } from './openPanel.mjs';
import { fixtureHost, serverImports } from './fixtureHost.mjs';
import { generationWorker } from './generationFixture.mjs';
import { installedTest } from './installedRestart.mjs';
import { answer, exchange, modelSelection, question } from './summaryExchange.mjs';

const test = installedTest(import.meta.filename);
const store = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE;
const pluginId = 'tracedecay/workspace';
const [a, b, c] = ['project-a', 'project-b', 'project-c'];
const projectIds = [a, b, c];
const moved = 'moved';
const stable = 'stable';
const adoptee = 'adoptee';
const summarized = 'summarized';
const statement = 'The decision stays in a persistent store.';
const path = 'src/library.ts';
const note = 'Keep this independent decision through worker recovery.';
const erasedNote = 'Erase this independent decision before worker recovery.';
const changed = ['changed-owner', 'changed-message'];
const scope = (host, projectId, threadId) => ({ environmentId: host.environmentId, projectId, threadId });
const git = (cwd, ...args) => execFileSync('git', args, {
  cwd, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
});

async function installedRelease() {
  const { environment } = JSON.parse(await readFile(join(store, 'selection.json'), 'utf8'));
  return JSON.parse(environment.T3CODE_FEATURE_PLUGINS).plugins.find(row => row.release.pluginId === pluginId).release;
}

function readRecords(root, projectId, collection = 'execution') {
  const db = new DatabaseSync(join(root, 'host.sqlite'), { readOnly: true });
  try {
    return Object.fromEntries(db.prepare(`
      SELECT record_key, value_json FROM plugin_project_records
      WHERE plugin_id = ? AND project_id = ? AND collection_id = ? ORDER BY record_key
    `).all(pluginId, projectId, collection).map(row => [row.record_key, JSON.parse(row.value_json)]));
  } finally {
    db.close();
  }
}

// Rows and collection revisions that no index or feed recovery may touch.
function readDurable(root, projectId) {
  const db = new DatabaseSync(join(root, 'host.sqlite'), { readOnly: true });
  const all = statement => db.prepare(statement).all(pluginId, projectId).map(row => ({ ...row }));
  try {
    return {
      collections: all(`SELECT collection_id, revision, schema_version FROM plugin_project_collections
        WHERE plugin_id = ? AND project_id = ? AND collection_id IN ('decision-feedback', 'decisions', 'summaries') ORDER BY collection_id`),
      records: all(`SELECT collection_id, record_key, schema_version, value_json FROM plugin_project_records
        WHERE plugin_id = ? AND project_id = ? AND collection_id IN ('decision-feedback', 'decisions', 'summaries')
        ORDER BY collection_id, record_key`),
    };
  } finally {
    db.close();
  }
}

// Every ordinary and shadow table, so a copy outside the decision collection also counts.
function containsErasedNote(root) {
  // FTS5 tombstone IDs exceed Number.MAX_SAFE_INTEGER after a message deletion.
  const db = new DatabaseSync(join(root, 'host.sqlite'), { readOnly: true, readBigInts: true });
  try {
    const tables = db.prepare("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type IN ('table', 'shadow')").all();
    for (const { name } of tables) {
      const rows = db.prepare(`SELECT * FROM main."${name.replaceAll('"', '""')}"`).iterate();
      for (const row of rows) {
        for (const value of Object.values(row)) {
          if (typeof value === 'string' && value.includes(erasedNote)) return true;
          if (value instanceof Uint8Array && Buffer.from(value).includes(erasedNote)) return true;
        }
      }
    }
    return false;
  } finally {
    db.close();
  }
}

// The cleared vote and the source tombstone outlive the decision. Its text must not.
function verifyErasure(root) {
  assert.ok(!containsErasedNote(root), 'the retracted note must stay erased from host storage');
  assert.deepEqual(Object.values(readRecords(root, b, decisions.localId)).map(row => row.note), [note]);
  assert.deepEqual(Object.values(readRecords(root, b, decisionFeedbackCollection.localId))
    .map(row => [row.decisionRevision, row.feedbackRevision, row.verdict]), [[2, 2, null]]);
  const db = new DatabaseSync(join(root, 'host.sqlite'), { readOnly: true });
  try {
    assert.deepEqual(db.prepare('SELECT DISTINCT source_id FROM plugin_context_source_tombstones WHERE project_id = ?')
      .all(b).map(row => row.source_id), ['decisions/2']);
  } finally {
    db.close();
  }
}

// Save a second decision, vote on it, clear the vote, then retract it. A later process
// repeats the same commands and must get the original receipts without writing again.
const eraseDecision = (host, runtime, release, root, { digest, worktree }, replayed) => Effect.gen(function* () {
  const domain = yield* host.Domain.DomainCommit;
  const vote = { path, digest, worktree, decisionRevision: 2 };
  const commands = [
    [decisionDomain, remember, { path, digest, worktree, note: erasedNote, projectRevision: 1 }, { decisionRevision: 2 }],
    ...['unhelpful', null].map((verdict, feedbackRevision) => [decisionCurationDomain, recordDecisionFeedback,
      { ...vote, feedbackRevision, verdict }, { decisionRevision: 2, feedbackRevision: feedbackRevision + 1, verdict }]),
    [decisionDomain, retract, { path, revision: 2, projectRevision: 2 }, { projectRevision: 3 }],
  ];
  for (const [index, [{ localId: domainId }, command, input, value]] of commands.entries()) {
    if (!replayed && command === retract)
      assert.ok(containsErasedNote(root), 'the note must be observable before its retraction');
    const receipt = yield* domain.execute({
      pluginId, releaseId: release.releaseId, hostApiVersion: release.hostApiVersion, scope: scope(host, b, adoptee),
      generation: runtime.catalog[0].generation, domainId, commandName: command.localId, commandVersion: command.version,
      commandId: 'recovery-erasure-' + index, requestId: (replayed ? 'erasure-retry-' : 'erasure-') + index, input,
    }, host.principal);
    assert.deepEqual([receipt.replayed, receipt.value], [replayed, value], command.localId);
  }
});

// Two ordered citations, committed through T3's own project storage and receipts.
const saveSummary = host => Effect.gen(function* () {
  const owner = scope(host, b, adoptee);
  const digest = character => character.repeat(64);
  const citation = (role, ordinal) => ({
    key: digest(String(ordinal)), itemId: role + '-item', runId: 'summary-run', nodeId: null, ordinal,
    digest: digest('d'), start: 0, end: 10, messageId: role + '-message', role,
    provenance: role === 'user' ? 'web' : 'provider',
  });
  const sources = [citation('user', 1), citation('assistant', 2)];
  const value = {
    status: 'published', policyVersion: 2, scope: owner, checkout: digest('a'), interval: digest('b'),
    revision: digest('c'), runId: 'summary-run', ordinal: 1, modelSelection: { instanceId: 'fixture', model: 'simulated' },
    sources, coverage: { omittedMessages: 0, clippedMessages: 0, excludedMessages: 0, otherItems: 0 }, verbatim: true,
    statements: [{ text: 'Recovery keeps this summary.', sourceKeys: sources.map(source => source.key) }],
  };
  const storage = (yield* host.Storage.FeatureProjectStorageStore).bind({
    pluginId, environmentId: host.environmentId, isCurrent: () => true, collections: [hostedSummaryStorage],
  });
  yield* storage.compileWrites([{
    collectionId: 'summaries', mutationId: 'recovery-summary', expectedRevision: 0,
    changes: [{ type: 'put', key: 'run/recovery', value }],
  }], { scope: owner, commandId: 'recovery-summary', isCurrent: () => true,
    source: { type: 'command', domainId: 'summary', sessionId: 'fixture' } });
});

function verifyPublication(root, snapshot) {
  const db = new DatabaseSync(join(root, 'host.sqlite'), { readOnly: true });
  try {
    const { value_json, mutation_id } = db.prepare(`
      SELECT r.value_json, c.mutation_id FROM plugin_project_records r
      JOIN plugin_project_commits c USING (plugin_id, collection_id, project_id)
      WHERE r.plugin_id = ? AND r.project_id = ? AND r.collection_id = 'execution'
        AND r.record_key = 'checkpoint' ORDER BY c.revision DESC LIMIT 1
    `).get(pluginId, b);
    const checkpoint = JSON.parse(value_json);
    assert.equal(checkpoint.cursor, snapshot.cursor);
    assert.ok(checkpoint.cache);
    assert.ok(mutation_id.startsWith(snapshot.workerGeneration + '.'));
  } finally {
    db.close();
  }
}

function fixtureMetadata(root, statement, ...args) {
  const db = new DatabaseSync(join(root, 'host.sqlite'));
  try {
    db.prepare(statement).run(...args);
  } finally {
    db.close();
  }
}

function monitorWorker({ awaitChange, checkpointHeld, pages = [] }) {
  return (infrastructure, { FeatureProjectWorkers }) => Layer.effectContext(
    Effect.gen(function* () {
      const context = yield* Layer.build(infrastructure);
      const workers = Context.get(context, FeatureProjectWorkers);
      return Context.add(context, FeatureProjectWorkers, {
        ...workers,
        register: input => workers.register({
          ...input,
          evidence: {
            ...input.evidence,
            bindProject: binding => {
              const evidence = input.evidence.bindProject(binding);
              return {
                ...evidence,
                readChanges: query => evidence.readChanges(query).pipe(Effect.tap(page => Effect.sync(() => {
                  pages.push({
                    projectId: binding.projectId, completeness: page.completeness, size: page.items.length,
                    removal: page.items.find(item => item.threadId === moved && item.membership === 'removed')?.sequence ?? null,
                  });
                }))),
                awaitChange: cursor => awaitChange(binding.projectId, cursor, evidence.awaitChange(cursor), context),
              };
            },
          },
          projectStorage: {
            ...input.projectStorage,
            writer: {
              commit: (collection, request) => Effect.gen(function* () {
                const checkpoint = request.changes.find(change => change.key === 'checkpoint');
                if (checkpointHeld && collection === 'execution' && checkpoint?.value.cursor &&
                    JSON.parse(checkpoint.value.cursor).projectId === b) {
                  yield* Deferred.succeed(checkpointHeld, checkpoint.value.cursor);
                  return yield* Effect.never;
                }
                return yield* input.projectStorage.writer.commit(collection, request);
              }),
            },
          },
        }),
      });
    }));
}

const invoker = (host, runtime, release, prefix) => {
  let sequence = 0;
  return (operationId, requestScope, input) => runtime.invoke({
    pluginId, releaseId: release.releaseId, hostApiVersion: release.hostApiVersion,
    generation: runtime.catalog[0].generation, operationId, operationVersion: '1',
    requestId: prefix + '-' + ++sequence, scope: requestScope, input, deadlineMs: 30_000,
  }, host.principal).pipe(Effect.map(result => result.value));
};
// Expansion rereads every cited message from T3 and checks it against the saved digests.
const expandSummary = (host, invoke) => invoke(hostedSummaryHistoryDefinition.localId, scope(host, b, summarized),
  { runId: exchange(summarized, 1, DateTime.makeUnsafe(0)).started.runId });
const report = value => Effect.promise(() => new Promise((resolve, reject) =>
  process.send(value, error => error ? reject(error) : resolve())));

// The installed plugin publishes this summary itself. Only the model's answer is simulated.
// Project workers stay off, so the seed process still makes the first feed checkpoint.
async function publishSummary(root) {
  const release = await installedRelease();
  const host = await fixtureHost(undefined, b, release, root, (infrastructure, { FeatureProjectWorkers }) =>
    Layer.effectContext(Effect.map(Layer.build(infrastructure), context =>
      Context.add(context, FeatureProjectWorkers, { register: () => Effect.void, statuses: () => [] }))));
  const drain = await generationWorker(modelSelection.instanceId, ({ prompt }) => Effect.sync(() => ({
    statements: [{ text: statement, sourceKeys: JSON.parse(prompt.split('\n')[1]).map(source => source.key) }],
  })));
  await host.run(Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime;
    assert.equal(runtime.catalog[0]?.available, true);
    yield* (yield* host.Domain.DomainCommit).execute({
      pluginId, releaseId: release.releaseId, hostApiVersion: release.hostApiVersion, scope: scope(host, b, summarized),
      generation: runtime.catalog[0].generation, domainId: hostedSummaryDomain.localId,
      commandName: configureHostedSummary.localId, commandVersion: configureHostedSummary.version,
      commandId: 'recovery-opt-in', requestId: 'recovery-opt-in', input: { enabled: true, modelSelection },
    }, host.principal);
    const startedAt = yield* DateTime.now;
    const turn = exchange(summarized, 1, startedAt);
    const sink = yield* host.Sink.EventSinkV2;
    yield* sink.write({ events: [turn.started] });
    yield* sink.write({ events: turn.terminal });
    assert.equal(yield* drain, 1);
    yield* report({ startedAt: DateTime.formatIso(startedAt),
      expanded: yield* expandSummary(host, invoker(host, runtime, release, 'publish')) });
  }));
}

async function child(root, mode) {
  if (mode === 'publish') return publishSummary(root);
  const { OrchestrationEventStore } = await serverImports().load('persistence/OrchestrationEventStore');
  const release = await installedRelease();
  const channels = await Effect.runPromise(Effect.forEach(projectIds, () => Deferred.make()));
  const ready = new Map(projectIds.map((id, index) => [id, channels[index]]));
  const held = await Effect.runPromise(Deferred.make());
  const pages = [];
  const host = await fixtureHost(undefined, b, release, root, monitorWorker({
    pages,
    checkpointHeld: mode === 'interrupt' ? held : undefined,
    awaitChange: (projectId, cursor, wait, context) => Effect.gen(function* () {
      // A page with removals can still carry the old prune floor. T3 rejects that
      // wait, so only the worker's next, rebuilt checkpoint is ready to inspect.
      const floor = yield* Context.get(context, OrchestrationEventStore).prunedThroughSequence;
      if (JSON.parse(cursor).prunedThrough === floor) yield* Deferred.succeed(ready.get(projectId), cursor);
      return yield* wait;
    }),
  }));
  await host.run(Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime;
    const workers = yield* host.Workers.FeatureProjectWorkers;
    assert.equal(runtime.catalog[0]?.available, true);
    const invoke = invoker(host, runtime, release, mode);

    yield* host.keepReading(...projectIds);
    yield* Deferred.await(ready.get(a));
    yield* Deferred.await(ready.get(c));
    const cursor = mode === 'interrupt'
      ? yield* Deferred.await(held)
      : (yield* Effect.forEach(channels, channel => Deferred.await(channel)))[1];
    // Query the project whose checkpoint is held. Another project's helper could
    // publish independently and would not exercise this worker's recovery.
    const owner = scope(host, b, adoptee);
    const result = yield* invoke('code-query', owner, { operation: 'symbols', filePath: path });
    assert.ok(result.index.generation > 0, JSON.stringify(result.index));
    const impact = yield* invoke('impact', owner, { path });
    if (mode === 'seed') {
      yield* (yield* host.Domain.DomainCommit).execute({
        pluginId, releaseId: release.releaseId, hostApiVersion: release.hostApiVersion, scope: owner,
        generation: runtime.catalog[0].generation, domainId: 'knowledge', commandName: 'remember',
        commandVersion: remember.version, commandId: 'recovery-remember', requestId: 'recovery-save',
        input: { path, note, digest: impact.analysis.digest, worktree: impact.analysis.worktree, projectRevision: 0 },
      }, host.principal);
      yield* eraseDecision(host, runtime, release, root, impact.analysis, false);
    } else {
      assert.deepEqual(impact.decisions.map(item => item.note), [note]);
    }
    if (mode === 'recover' || mode === 'clean') {
      const [vote] = Object.values(readRecords(root, b, decisionFeedbackCollection.localId));
      yield* eraseDecision(host, runtime, release, root, vote, true);
      // Both notes match these words, so only the retraction keeps the second out.
      for (const [input, notes] of [
        [{ path, query: 'independent decision worker recovery' }, [note]], [{ path, revision: 2 }, []],
      ]) {
        const found = yield* invoke(readDecisions.localId, owner, input);
        assert.equal(found.state, 'ready');
        assert.equal(found.projectRevision, 3);
        assert.deepEqual(found.decisions.map(item => item.note), notes);
      }
    }
    if (mode === 'seed') verifyErasure(root);
    const expanded = yield* expandSummary(host, invoke);
    const status = workers.statuses().find(entry => entry.projectId === b);
    assert.equal(status?.status, 'running');
    const squad = mode === 'interrupt' ? undefined : (yield* host.readRoster()).outcome;
    if (mode !== 'interrupt') assert.equal(squad.status, 'complete');
    yield* report({
      lastReplayGap: squad?.lastReplayGap,
      cursor, workerGeneration: status.generation, nativeGeneration: result.index.generation,
      checkout: result.checkoutPath, symbols: result.nodes.map(node => node.name), pages, expanded,
    });
    if (mode === 'interrupt') yield* Effect.never;
  }));
}

async function checkRecoveryPanel(t, host, release, interval) {
  const remote = dirname(join(store, '..', 'public', release.artifacts.web.entry));
  const page = await openPanel(t, { remote });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  let request = 0;
  let readRosterPage;
  await page.exposeFunction('readRosterPage', (input, scope) => readRosterPage(input, scope));
  // Reopen the same profile. Only the installed worker supplies the roster and coverage.
  await host.run(Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime;
    const execute = Effect.runPromiseWith(yield* Effect.context());
    yield* Effect.promise(async () => {
      readRosterPage = (input, scope) => {
        assert.deepEqual(scope, { type: 'project', environmentId: host.environmentId, projectId: b });
        return execute(runtime.invoke({
          pluginId, releaseId: release.releaseId, hostApiVersion: release.hostApiVersion,
          generation: runtime.catalog[0].generation, scope, operationId: 'squad', operationVersion: '1',
          requestId: 'recovery-panel-' + ++request, input, deadlineMs: 30_000,
        }, host.principal).pipe(Effect.map(result => ({ ok: true, value: result.value }))));
      };
      try {
        await page.evaluate(scope => window.mount({
          commandAvailability: () => ({ available: false }),
          invoke: (_identity, operation, input, options) => operation.localId === 'squad'
            ? window.readRosterPage(input, options.scope)
            : { ok: false, code: 'unavailable', retryable: false },
        }, { scope, actions: {} }), scope(host, b, adoptee));
        const observations = page.locator('.td-squad-coverage');
        await observations.locator('summary').click();
        await observations.getByRole('definition').first().waitFor();
        const notice = observations.getByText(/without replaying events/);
        if (interval) {
          await notice.waitFor({ state: 'visible' });
          assert.equal(await notice.innerText(),
            `The last recovery rebuilt current state without replaying events ${interval}. Some earlier activity may be missing.`);
        } else {
          assert.equal(await notice.count(), 0);
        }
        assert.deepEqual(errors, []);
        t.diagnostic(interval ? 'Installed panel reports missing events ' + interval : 'Clean panel has no replay gap');
      } finally {
        await page.reload();
        readRosterPage = undefined;
      }
    });
  }));
}

async function runChild(root, mode, signal, onInterrupt) {
  const worker = fork(fileURLToPath(import.meta.url), [root, mode], {
    execArgv: [], stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: { ...process.env, TMPDIR: join(root, 'worker-temp'), NODE_COMPILE_CACHE: join(root, 'compile-cache') },
  });
  const exited = once(worker, 'exit');
  try {
    const [result] = await Promise.race([
      once(worker, 'message', { signal }),
      exited.then(([code, killedBy]) => assert.fail('Worker exited before ' + mode + ': ' + (code ?? killedBy))),
    ]);
    if (onInterrupt) {
      onInterrupt(result);
      assert.equal(worker.kill('SIGKILL'), true);
    }
    assert.deepEqual(await exited, onInterrupt ? [null, 'SIGKILL'] : [0, null]);
    return result;
  } finally {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL');
    await exited;
  }
}

if (process.send) {
  await child(process.argv[2], process.argv[3]);
  process.disconnect();
} else {
  test('installed workers catch a write between reading and waiting, then unload idle peers', {
    skip: (!store || !process.env.T3_ROOT) && 'Requires an installed TraceDecay distribution and T3_ROOT.',
    timeout: 45_000,
  }, async (t, { root }) => {
    const [peerWaiting, beforeWait, resume, caughtUp] = await Effect.runPromise(
      Effect.all([Deferred.make(), Deferred.make(), Deferred.make(), Deferred.make()]),
    );
    const waits = [];
    const settled = [];
    const monitor = monitorWorker({
      awaitChange: (projectId, cursor, wait) => Effect.gen(function* () {
        waits.push(projectId);
        if (projectId === b && (yield* Deferred.succeed(beforeWait, cursor))) {
          // The checkpoint is durable. Commit before subscribing so the
          // cursor must catch the write even if the notification was missed.
          yield* Deferred.await(resume);
          return yield* wait;
        }
        const pending = yield* wait.pipe(
          Effect.onExit(exit => Effect.sync(() => settled.push({ projectId, exit }))),
          Effect.forkChild({ startImmediately: true }),
        );
        assert.equal(pending.pollUnsafe(), undefined);
        yield* Deferred.succeed(projectId === a ? peerWaiting : caughtUp, cursor);
        return yield* Fiber.join(pending);
      }),
    });
    const host = await fixtureHost(t, b, await installedRelease(), root, monitor);
    const { TemporaryDirectory, workerStagingRootName } = await serverImports().load('plugins/FeatureWorkerStaging');
    const stage = join(root, workerStagingRootName);
    await host.run(Effect.gen(function* () {
      for (const projectId of [a, b]) yield* host.createProjectAt(projectId, host.workspaceRoot);
    }), host.infrastructure);
    await host.run(Effect.gen(function* () {
      yield* host.keepReading(a, b);
      const initial = yield* Deferred.await(beforeWait);
      const peer = yield* Deferred.await(peerWaiting);
      assert.equal(readRecords(root, b).checkpoint.cursor, initial);
      const sink = yield* host.Sink.EventSinkV2;
      yield* sink.write({ events: [host.threadCreated(scope(host, b, 'arrived-before-wait'))] });
      yield* Deferred.succeed(resume, undefined);
      const next = yield* Deferred.await(caughtUp);
      assert.notEqual(next, initial);
      const records = readRecords(root, b);
      assert.equal(records.checkpoint.cursor, next);
      assert.ok(records['thread/arrived-before-wait']);
      assert.equal(readRecords(root, a).checkpoint.cursor, peer);
      assert.deepEqual(settled, []);
      assert.equal((yield* Effect.promise(() => readdir(stage))).length, 1);
    }), Layer.provide(host.selected, Layer.succeed(TemporaryDirectory, root)));
    assert.deepEqual(waits.sort(), [a, b, b]);
    // Closing the binding races scope interruption. Both paths must settle
    // the outstanding read, and neither may report another change.
    assert.deepEqual(settled.map(row => row.projectId).sort(), [a, b]);
    for (const { exit } of settled) {
      assert.equal(exit._tag, 'Failure');
      assert.ok(exit.cause.reasons.length);
      for (const reason of exit.cause.reasons) {
        if (reason._tag === 'Interrupt') continue;
        assert.equal(reason._tag, 'Fail');
        assert.equal(reason.error._tag, 'FeatureEvidenceError');
        assert.equal(reason.error.reason, 'stale');
      }
    }
    assert.deepEqual(await readdir(stage), []);
  });

  test('a background worker follows a provider switch and keeps message bodies out of receipts', {
    skip: (!store || !process.env.T3_ROOT) && 'Requires an installed TraceDecay distribution and T3_ROOT.',
    timeout: 45_000,
  }, async (t, { root }) => {
    const [started, updated] = await Effect.runPromise(Effect.all([Deferred.make(), Deferred.make()]));
    const monitor = monitorWorker({
      awaitChange: (projectId, cursor, wait) => Effect.gen(function* () {
        if (projectId === b && !(yield* Deferred.succeed(started, cursor)))
          yield* Deferred.succeed(updated, cursor);
        return yield* wait;
      }),
    });
    const host = await fixtureHost(t, b, await installedRelease(), root, monitor);
    const recipient = scope(host, b, 'recipient');
    const thread = host.threadCreated(recipient);
    const now = thread.occurredAt;
    const message = (id, senderThreadId, text, eventId = id) => ({
      id: eventId, type: 'message.updated', threadId: recipient.threadId, occurredAt: now,
      payload: {
        id, senderThreadId, threadId: recipient.threadId, text, role: 'user', createdBy: 'agent',
        creationSource: 'mcp', attachments: [], runId: null, nodeId: null, streaming: false, createdAt: now, updatedAt: now,
      },
    });
    await host.run(Effect.gen(function* () {
      yield* host.createProject;
      yield* host.createProjectAt(a, join(root, 'elsewhere'));
      yield* (yield* host.Sink.EventSinkV2).write({ events: [
        thread, host.threadCreated(scope(host, b, 'peer')), host.threadCreated(scope(host, a, 'foreign-sender')),
        message('local', 'peer', 'original private text'),
      ] });
    }), host.infrastructure);
    await host.run(Effect.gen(function* () {
      const evidence = (yield* host.Evidence.FeatureEvidenceHost).bind({
        scope: recipient, version: '3', isCurrent: Effect.succeed(true),
      });
      const read = revision => evidence.readRecord({ kind: 'message', id: 'local', revision, offset: 0, limit: 4000 });
      yield* host.keepReading(b);
      const before = yield* Deferred.await(started);
      const { revision } = yield* evidence.query({ kind: 'message', limit: 10 });
      assert.equal(JSON.parse((yield* read(revision)).json).text, 'original private text');
      const initial = readRecords(root, b);
      assert.equal(initial['thread/recipient'].actors[0].provider, 'codex');
      assert.doesNotMatch(JSON.stringify(initial), /original private text/);

      yield* (yield* host.Sink.EventSinkV2).write({ events: [
        { ...thread, id: 'switch', type: 'thread.provider-switched',
          payload: { ...thread.payload, providerInstanceId: 'claude', modelSelection: { instanceId: 'claude', model: 'sonnet' } } },
        message('local', 'peer', '[redacted]', 'redact'),
        message('outside', 'foreign-sender', 'external private text'),
      ] });
      const cursor = yield* Deferred.await(updated);
      assert.notEqual(cursor, before);
      const records = readRecords(root, b);
      assert.equal(records.checkpoint.cursor, cursor);
      assert.doesNotMatch(JSON.stringify(records), /private text|\[redacted\]/);
      for (const receipt of records['thread/recipient'].deliveries)
        assert.deepEqual(Object.keys(receipt).sort(), ['at', 'messageId', 'recipientThreadId', 'senderThreadId']);
      const { outcome } = yield* host.readRoster();
      assert.equal(outcome.status, 'complete');
      const row = outcome.threads.find(item => item.threadId === recipient.threadId);
      assert.equal(row.actors[0].provider, 'claude');
      assert.deepEqual(row.deliveries.map(item => [item.messageId, item.senderThreadId]), [['local', 'peer']]);
      assert.match(row.gaps.join(' '), /Message receipts outside the project/);
      assert.doesNotMatch(JSON.stringify(outcome), /foreign-sender|private text|\[redacted\]/);
      assert.equal((yield* read(revision).pipe(Effect.flip)).reason, 'stale');
      const current = yield* evidence.query({ kind: 'message', limit: 10 });
      assert.equal(JSON.parse((yield* read(current.revision)).json).text, '[redacted]');
    }));
  });

  test('installed worker recovers from process loss after a partial evidence publication', {
    skip: (!store || !process.env.T3_ROOT) && 'Requires an installed TraceDecay distribution and T3_ROOT.',
    phases: 2, timeout: 120_000,
  }, async (t, { root, previous }) => {
    // Share compiled host code across fresh processes, never live modules or plugin state.
    enableCompileCache(join(root, 'compile-cache'));
    const release = await installedRelease();
    const host = await fixtureHost(t, b, release, root);
    const { load } = serverImports();
    const events = await load('persistence/OrchestrationEventStore');
    const maintenance = await load('orchestration-v2/ProjectionMaintenance');
    const { workerStagingRootName } = await load('plugins/FeatureWorkerStaging');
    const stage = join(root, 'worker-temp', workerStagingRootName);
    const { plugins } = JSON.parse(await readFile(join(store, 'lock.json'), 'utf8'));
    const inventory = plugins.find(entry => entry.pluginId === pluginId).inventorySha256;
    const writer = program => host.run(program, host.infrastructure);
    const write = events => Effect.flatMap(host.Sink.EventSinkV2, sink => sink.write({ events }));
    const thread = (project, id, metadata) => host.threadCreated(scope(host, project, id), metadata);
    const prune = () => writer(Effect.gen(function* () {
      const service = yield* maintenance.ProjectionMaintenanceV2;
      yield* service.pruneEventStore();
      return yield* (yield* events.OrchestrationEventStore).prunedThroughSequence;
    }).pipe(Effect.provide(maintenance.layerFromEventStore)));
    flushCompileCache();
    if (previous) return verifyRebuild(previous);
    await mkdir(join(root, 'worker-temp'));
    const move = (id, project, eventId, metadata) => ({
      ...thread(project, id, metadata), id: eventId, type: 'thread.metadata-updated',
    });
    const event = (id, type, threadId, payload) => ({
      id, type, threadId, payload, occurredAt: thread(a, threadId).occurredAt,
    });
    const message = (key, id, text) => {
      const now = thread(a, id).occurredAt;
      return event(key, 'message.updated', id, {
        id: id + '-message', threadId: id, runId: null, nodeId: null, createdBy: 'user',
        creationSource: 'web', role: 'user', text, attachments: [], streaming: false, createdAt: now, updatedAt: now,
      });
    };
    const provider = id => {
      const now = thread(a, id).occurredAt;
      return {
        id: 'provider-owner', driver: 'codex', providerInstanceId: 'codex', providerSessionId: null,
        appThreadId: id, ownerNodeId: null, nativeThreadRef: null, nativeConversationHeadRef: null, status: 'idle',
        firstRunOrdinal: null, lastRunOrdinal: null, handoffIds: [], forkedFrom: null,
        pendingBackgroundTasks: [{ taskId: 'offline-command', kind: 'command', awaited: true }],
        createdAt: now, updatedAt: now,
      };
    };
    const request = status => {
      const now = thread(a, changed[0]).occurredAt;
      return {
        id: 'offline-request', nodeId: 'fixture-node', providerTurnId: null, nativeRequestRef: null,
        kind: 'user_input', status, responseCapability: { type: 'not_resumable', reason: 'fixture' },
        createdAt: now, resolvedAt: status === 'pending' ? null : now,
      };
    };
    const workspace = host.workspaceRoot;
    git(workspace, 'init', '-qb', 'main', '--template=');
    await writeFile(join(workspace, path), 'export function beforeRecovery() {}\n');
    git(workspace, 'add', path);
    git(workspace, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
    const linked = join(root, 'linked');
    git(workspace, 'worktree', 'add', '-qb', 'linked', linked);
    await writer(Effect.gen(function* () {
      for (const projectId of projectIds) yield* host.createProjectAt(projectId, workspace);
      yield* write([
        thread(a, moved), thread(a, stable), ...changed.map(id => thread(b, id)), thread(b, adoptee), thread(b, summarized),
        message('original-text', changed[1], 'Before stopping.'),
        event('provider-initial', 'provider-thread.updated', changed[0], provider(changed[0])),
        event('request-pending', 'runtime-request.updated', changed[0], request('pending')),
        move(moved, b, 'moved-into-b'), message('message-in-b', moved, 'Present at the prune boundary.'),
      ]);
      yield* saveSummary(host);
    }));

    const { startedAt, expanded } = await runChild(root, 'publish', t.signal);
    assert.equal(expanded.state, 'ready');
    assert.equal(expanded.truncated, false);
    const keys = expanded.summary.sources.map(source => source.key);
    assert.deepEqual(expanded.summary.statements, [{ text: statement, sourceKeys: keys }]);
    assert.deepEqual(expanded.excerpts, [{ key: keys[0], text: question }, { key: keys[1], text: answer }]);
    const seed = await runChild(root, 'seed', t.signal);
    assert.deepEqual(seed.expanded, expanded);
    const saved = readRecords(root, b);
    const durable = readDurable(root, b);
    assert.deepEqual(durable.collections.map(row => row.collection_id), ['decision-feedback', 'decisions', 'summaries']);
    assert.deepEqual([...new Set(durable.records.map(row => row.collection_id))], ['decision-feedback', 'decisions', 'summaries']);
    verifyPublication(root, seed);
    assert.deepEqual(seed.symbols, ['beforeRecovery']);
    assert.ok(saved['thread/' + moved]);
    const oldOwner = 'thread/' + changed[0];
    const newOwner = 'thread/' + adoptee;
    const edited = 'thread/' + changed[1];
    const background = row => row.operations.filter(op => op.kind === 'command').map(op => op.id);
    const command = JSON.stringify(['background', 'provider-owner', 'offline-command']);
    assert.deepEqual(background(saved[oldOwner]), [command]);
    assert.deepEqual(background(saved[newOwner]), []);
    assert.deepEqual(saved[oldOwner].requests.map(req => req.owner.requestId), ['offline-request']);
    assert.deepEqual(await readdir(stage), []);
    const boundary = JSON.parse(seed.cursor).afterSequence;
    await prune();
    fixtureMetadata(root, "UPDATE orchestration_v2_projection_metadata SET updated_at = '2000-01-01T00:00:00Z' WHERE projection_name = ?", events.EVENT_LOG_PRUNE_MARK);
    assert.equal(await prune(), boundary);

    await writeFile(join(linked, path), 'export function afterRecovery() {}\n');
    // Cross the 63-change commit boundary with real removals. These threads
    // exist only while offline, so each cold restart rebuilds just the live roster.
    const temporary = Array.from({ length: 62 }, (_, i) => thread(b, 'temporary-' + i));
    await writer(write([
      ...Array.from({ length: 107 }, (_, i) => message('unrelated-' + i, stable, 'Unrelated page ' + i)),
      move(moved, c, 'moved-into-c'),
      ...changed.map(id => message('edited-' + id, id, 'Edited offline.')),
      ...temporary.flatMap(created => [created, {
        ...created, id: 'deleted-' + created.threadId, type: 'thread.deleted',
        payload: { ...created.payload, deletedAt: created.occurredAt },
      }]),
      event('provider-transferred', 'provider-thread.updated', changed[0], provider(adoptee)),
      event('request-resolved', 'runtime-request.updated', changed[0], request('resolved')),
      move(adoptee, b, 'checkout-changed', { worktreePath: linked, branch: 'linked' }),
    ]));
    const interrupted = await runChild(root, 'interrupt', t.signal, published => {
      assert.deepEqual(published.symbols, ['afterRecovery']);
      assert.equal(published.checkout, linked);
      assert.notEqual(published.workerGeneration, seed.workerGeneration);
      assert.ok(published.pages.some(page => page.projectId === b && page.completeness === 'more' && page.size === 0));
      assert.ok(published.pages.some(page => page.projectId === b && page.removal !== null));
      assert.ok(published.pages.every(page => page.projectId !== a || page.removal === null));
      const partial = readRecords(root, b);
      assert.equal(partial.checkpoint.cursor, null);
      assert.equal(partial.checkpoint.watermark, boundary);
      assert.equal(partial['thread/' + moved], undefined);
      assert.notEqual(partial[edited].revision, saved[edited].revision);
      assert.deepEqual(background(partial[newOwner]), []);
      assert.deepEqual(readDurable(root, b), durable);
      assert.deepEqual(published.expanded, expanded);
    });
    // The kill lost the native generation and the held checkpoint, never the records people made.
    assert.equal(readRecords(root, b).checkpoint.cursor, null);
    assert.deepEqual(readDurable(root, b), durable);
    verifyErasure(root);

    const abandoned = await readdir(stage);
    assert.equal(abandoned.length, 1);
    const watermark = JSON.parse(interrupted.cursor).afterSequence;
    fixtureMetadata(root, `INSERT OR REPLACE INTO orchestration_v2_projection_metadata
      (projection_name, schema_version, last_sequence, updated_at)
      VALUES ('execution-evidence-covered-after', 1, ?, '2026-12-01T00:00:00Z')`, watermark);
    const recovered = await runChild(root, 'recover', t.signal);
    verifyPublication(root, recovered);
    assert.notEqual(recovered.workerGeneration, interrupted.workerGeneration);
    assert.deepEqual(readDurable(root, b), durable);
    verifyErasure(root);
    assert.deepEqual(recovered.expanded, expanded, 'the plugin expands the same cited summary after the kill');
    assert.deepEqual(recovered.symbols, interrupted.symbols);
    assert.equal(recovered.checkout, linked);
    assert.equal(JSON.parse(recovered.cursor).coveredAfter, watermark);
    assert.deepEqual(recovered.lastReplayGap, { afterSequence: boundary, throughSequence: watermark });
    const remaining = await readdir(stage);
    assert.deepEqual(remaining, []);
    assert.equal(recovered.pages.find(page => page.projectId === b)?.completeness, 'resync-required');
    const roster = projectIds.map(projectId => {
      const { checkpoint, ...rows } = readRecords(root, projectId);
      assert.ok(checkpoint.cursor);
      return rows;
    });
    assert.equal(roster[0]['thread/' + moved], undefined);
    assert.equal(roster[1]['thread/' + moved], undefined);
    assert.ok(roster[2]['thread/' + moved]);
    for (const { threadId } of temporary) assert.equal(roster[1]['thread/' + threadId], undefined);
    t.diagnostic(JSON.stringify({ release: release.releaseId, inventory, boundary, watermark,
      seed, interrupted, recovered, abandonedStages: abandoned.length, remainingStages: remaining.length }));

    assert.deepEqual(background(roster[1][oldOwner]), []);
    assert.deepEqual(background(roster[1][newOwner]), [command]);
    assert.deepEqual(roster[1][oldOwner].requests, []);
    assert.notEqual(roster[1][edited].revision, saved[edited].revision);

    await checkRecoveryPanel(t, host, release, `${boundary + 1}–${watermark}`);

    return {
      startedAt, expanded, boundary, watermark, roster, durable, symbols: recovered.symbols, movedRow: saved['thread/' + moved],
      checkpoint: saved.checkpoint, cursor: seed.cursor,
      removal: interrupted.pages.find(page => page.projectId === b && page.removal !== null).removal,
    };

    async function verifyRebuild({ startedAt, expanded, boundary, watermark, roster, durable, symbols, movedRow, checkpoint, cursor, removal }) {
      // Rebuild only the derived execution records. Leaving old rows here could
      // hide a missed update or removal when comparing the two projections.
      fixtureMetadata(root, "DELETE FROM plugin_project_records WHERE plugin_id = ? AND collection_id = 'execution'", pluginId);
      for (const projectId of projectIds) assert.deepEqual(readRecords(root, projectId), {});
      const clean = await runChild(root, 'clean', t.signal);
      assert.equal(clean.lastReplayGap, undefined);
      assert.deepEqual(clean.symbols, symbols);
      assert.deepEqual(clean.expanded, expanded);
      // The rebuild kept every durable row, and T3's receipt absorbs a retry of the original save.
      assert.deepEqual(readDurable(root, b), durable);
      await writer(saveSummary(host));
      assert.deepEqual(readDurable(root, b), durable);
      verifyErasure(root);
      for (const [index, projectId] of projectIds.entries()) {
        const { checkpoint, ...rows } = readRecords(root, projectId);
        assert.ok(checkpoint.cursor);
        assert.deepEqual(rows, roster[index]);
      }

      await checkRecoveryPanel(t, host, release, null);

      // Persist the row and advanced cursor that the legacy pruner and reader could leave behind.
      const legacy = { ...checkpoint, cursor: JSON.stringify({
        ...JSON.parse(cursor), metadataVersion: '2', coveredAfter: boundary, prunedThrough: undefined,
        afterSequence: removal,
      }) };
      fixtureMetadata(root, "DELETE FROM orchestration_events WHERE event_id = 'moved-into-b'");
      fixtureMetadata(root, "UPDATE orchestration_v2_projection_metadata SET last_sequence = ? WHERE projection_name = 'execution-evidence-covered-after'", boundary);
      fixtureMetadata(root, `INSERT INTO plugin_project_records
        (plugin_id, collection_id, project_id, record_key, schema_version, value_json)
        VALUES (?, 'execution', ?, ?, 1, ?),
               (?, 'execution', ?, 'checkpoint', 1, ?)
        ON CONFLICT (plugin_id, collection_id, project_id, record_key) DO UPDATE SET value_json = excluded.value_json`,
        pluginId, b, 'thread/' + moved, JSON.stringify(movedRow), pluginId, b, JSON.stringify(legacy));
      assert.ok(readRecords(root, b)['thread/' + moved]);
      const repaired = await runChild(root, 'legacy', t.signal);
      assert.equal(repaired.pages.find(page => page.projectId === b)?.completeness, 'resync-required');
      const { checkpoint: repairedCheckpoint, ...repairedRows } = readRecords(root, b);
      assert.equal(repairedCheckpoint.cursor, repaired.cursor);
      const withoutRevision = rows => Object.fromEntries(Object.entries(rows)
        .map(([key, { revision, ...record }]) => [key, record]));
      assert.deepEqual(withoutRevision(repairedRows), withoutRevision(roster[1]));
      t.diagnostic(JSON.stringify({ legacy: JSON.parse(legacy.cursor), repaired }));

      const agePruneMark = () => fixtureMetadata(root,
        "UPDATE orchestration_v2_projection_metadata SET updated_at = '2000-01-01T00:00:00Z' WHERE projection_name = ?",
        events.EVENT_LOG_PRUNE_MARK);
      agePruneMark();
      assert.equal(await prune(), boundary);
      agePruneMark();
      assert.equal(await prune(), watermark);
      const tombstone = thread(c, moved);
      await writer(write([{
        ...tombstone, id: 'deleted-in-c', type: 'thread.deleted',
        payload: { ...tombstone.payload, deletedAt: tombstone.occurredAt },
      }, exchange(summarized, 1, DateTime.makeUnsafe(startedAt)).edited]));
      const deleted = await runChild(root, 'deleted', t.signal);
      assert.ok(deleted.pages.some(page => page.projectId === c && page.removal !== null));
      assert.equal(JSON.parse(deleted.cursor).prunedThrough, watermark);
      assert.deepEqual(deleted.expanded, { state: 'stale' }, 'an edited citation retires the saved summary');
      for (const project of projectIds) assert.equal(readRecords(root, project)['thread/' + moved], undefined);
    }
  });
}
