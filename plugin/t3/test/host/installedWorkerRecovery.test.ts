import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { enableCompileCache, flushCompileCache } from 'node:module';
import { dirname, join } from 'node:path';
import type { TestContext } from '@rstest/core';
import type { PluginOperationError, PluginOperationResult } from '@t3tools/contracts';
import { decodeFeaturePluginSelection, type FeaturePluginRelease } from '@t3tools/plugin-api/feature-release';
import type { FeatureProjectEvidenceChanges, FeatureProjectEvidenceChangesQuery, FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import type { FeatureProjectStorageWriter } from '@t3tools/plugin-api/feature-project-storage';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import * as Exit from 'effect/Exit';
import * as Schema from 'effect/Schema';
import * as Context from 'effect/Context';
import * as DateTime from 'effect/DateTime';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import { decisionCurationDomain, decisionFeedbackCollection, recordDecisionFeedback } from '../../src/curation/definition.ts';
import { readDecisions } from '../../src/decisionSearchDefinition.ts';
import { Decision, readImpact, decisionDomain, decisions, remember, retract } from '../../src/impact.ts';
import { readProjectSummary } from '../../src/lcm/projectDefinition.ts';
import { projectSummaryStorage } from '../../src/lcm/projectSummaries.ts';
import { openPanel } from '../openPanel.mjs';
import { fixtureHost, serverImports, useTemporaryWorkerStages } from '../fixtureHost.mjs';
import { drainGeneration, providerLayer } from '../generationFixture.mjs';
import { installedTest } from '../installedRestart.mjs';
import { model, offeredModel, scripted, setSummaries } from '../projectSummaryFixture.mjs';
import { answer, exchange, question } from '../summaryExchange.mjs';
import { ThreadSummary } from '../../src/schema.ts';
import { ProjectCodeQueryResult } from '../../src/core/projectCode.ts';

const test = installedTest(import.meta.filename);
const store = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE;
const pluginId = 'tracedecay/workspace';
const [a, b, c] = ['project-a', 'project-b', 'project-c'] as const;
const projectIds = [a, b, c] as const;
const moved = 'moved';
const stable = 'stable';
const adoptee = 'adoptee';
const summarized = 'summarized';
const statement = 'The decision stays in a persistent store.';
const path = 'src/library.ts';
const note = 'Keep this independent decision through worker recovery.';
const erasedNote = 'Erase this independent decision before worker recovery.';
const changed = ['changed-owner', 'changed-message'] as const;
type Host = Awaited<ReturnType<typeof fixtureHost>>;
type Scope = { environmentId: string; projectId: string; threadId: string };
type Runtime = {
  catalog: readonly { generation: string }[];
  invoke(input: object, principal: unknown): Effect.Effect<PluginOperationResult, PluginOperationError>;
};
type Infrastructure = Layer.Layer<unknown, unknown, unknown>;
const RecordValue = Schema.Record(Schema.String, Schema.Unknown);
const Cursor = Schema.Struct({
  projectId: Schema.String, afterSequence: Schema.Number, coveredAfter: Schema.optionalKey(Schema.Number),
  prunedThrough: Schema.optionalKey(Schema.Number),
});
const Checkpoint = Schema.Struct({
  cursor: Schema.NullOr(Schema.String), watermark: Schema.optionalKey(Schema.Number), cache: Schema.optionalKey(Schema.Unknown),
});
const PageObservation = Schema.Struct({
  projectId: Schema.String, completeness: Schema.String, size: Schema.Number, removal: Schema.NullOr(Schema.Number),
});
const RebuildObservation = Schema.Struct({
  startedAt: Schema.String, expanded: readProjectSummary.output, boundary: Schema.Number,
  watermark: Schema.Number, roster: Schema.Array(Schema.Record(Schema.String, RecordValue)), durable: Schema.Unknown,
  symbols: Schema.Array(Schema.String), movedRow: RecordValue, checkpoint: Checkpoint, cursor: Schema.String,
  removal: Schema.Number,
});
const WorkerObservation = Schema.Struct({
  lastReplayGap: Schema.optionalKey(Schema.Unknown),
  cursor: Schema.String, workerGeneration: Schema.String, nativeGeneration: Schema.Number, checkout: Schema.String,
  symbols: Schema.Array(Schema.String), pages: Schema.Array(PageObservation), expanded: readProjectSummary.output,
});
const SummaryObservation = Schema.Struct({ startedAt: Schema.String, expanded: readProjectSummary.output });
type WorkerObservation = typeof WorkerObservation.Type;
type Mode = 'publish' | 'seed' | 'recover' | 'interrupt' | 'clean' | 'legacy' | 'deleted';

function requireValue<T>(value: T | null | undefined): T {
  assert.ok(value !== undefined && value !== null);
  return value;
}

function checked<S extends Schema.Constraint>(schema: S, value: unknown): S['Type'] {
  assert.ok(Schema.is(schema)(value));
  return value;
}

function json(value: unknown): unknown {
  assert.ok(typeof value === 'string');
  return JSON.parse(value);
}

/** T3's revision of a thread whose last event, or the floor above it, is `sequence`. */
const revisionAt = (sequence: number) => 'core:2:' + sequence;
const scope = (host: Host, projectId: string, threadId: string) => ({ environmentId: host.environmentId, projectId, threadId });
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {
  cwd, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
});

async function installedRelease() {
  assert.ok(store);
  const { environment } = checked(Schema.Struct({
    environment: Schema.Struct({ T3CODE_FEATURE_PLUGINS: Schema.String }),
  }), json(await readFile(join(store, 'selection.json'), 'utf8')));
  const selection = decodeFeaturePluginSelection(json(environment.T3CODE_FEATURE_PLUGINS));
  return requireValue(selection.plugins.find(row => row.release.pluginId === pluginId)).release;
}

function readRecords(root: string, projectId: string, collection = 'execution'): Record<string, typeof RecordValue.Type> {
  const db = new DatabaseSync(join(root, 'host.sqlite'), { readOnly: true });
  try {
    return Object.fromEntries(db.prepare(`
      SELECT record_key, value_json FROM plugin_project_records
      WHERE plugin_id = ? AND project_id = ? AND collection_id = ? ORDER BY record_key
    `).all(pluginId, projectId, collection).map(row => {
      assert.ok(typeof row.record_key === 'string');
      return [row.record_key, checked(RecordValue, json(row.value_json))];
    }));
  } finally {
    db.close();
  }
}

// Rows and collection revisions that no index or feed recovery may touch.
function readDurable(root: string, projectId: string) {
  const db = new DatabaseSync(join(root, 'host.sqlite'), { readOnly: true });
  const all = (statement: string) => db.prepare(statement).all(pluginId, projectId).map(row => ({ ...row }));
  try {
    return {
      collections: all(`SELECT collection_id, revision, schema_version FROM plugin_project_collections
        WHERE plugin_id = ? AND project_id = ? AND collection_id IN ('decision-feedback', 'decisions', 'project-summaries') ORDER BY collection_id`),
      records: all(`SELECT collection_id, record_key, schema_version, value_json FROM plugin_project_records
        WHERE plugin_id = ? AND project_id = ? AND collection_id IN ('decision-feedback', 'decisions', 'project-summaries')
        ORDER BY collection_id, record_key`),
    };
  } finally {
    db.close();
  }
}

// Every ordinary and shadow table, so a copy outside the decision collection also counts.
function containsErasedNote(root: string) {
  // FTS5 tombstone IDs exceed Number.MAX_SAFE_INTEGER after a message deletion.
  const db = new DatabaseSync(join(root, 'host.sqlite'), { readOnly: true, readBigInts: true });
  try {
    const tables = db.prepare("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type IN ('table', 'shadow')").all();
    for (const { name } of tables) {
      assert.ok(typeof name === 'string');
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
function verifyErasure(root: string) {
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
const eraseDecision = (host: Host, runtime: Runtime, release: FeaturePluginRelease, root: string,
  { digest, worktree }: Pick<typeof Decision.Type, 'digest' | 'worktree'>, replayed: boolean) => Effect.gen(function* () {
  const domain = yield* host.Domain.DomainCommit;
  const vote = { path, digest, worktree, decisionRevision: 2 };
  const commands = [
    [decisionDomain, remember, { path, digest, worktree, note: erasedNote, projectRevision: 1 }, { decisionRevision: 2 }],
    ...['unhelpful', null].map((verdict, feedbackRevision) => [decisionCurationDomain, recordDecisionFeedback,
      { ...vote, feedbackRevision, verdict }, { decisionRevision: 2, feedbackRevision: feedbackRevision + 1, verdict }] as const),
    [decisionDomain, retract, { path, revision: 2, projectRevision: 2 }, { projectRevision: 3 }],
  ] as const;
  for (const [index, [{ localId: domainId }, command, input, value]] of commands.entries()) {
    if (!replayed && command === retract)
      assert.ok(containsErasedNote(root), 'the note must be observable before its retraction');
    const receipt = yield* domain.execute({
      pluginId, releaseId: release.releaseId, hostApiVersion: release.hostApiVersion, scope: scope(host, b, adoptee),
      generation: requireValue(runtime.catalog[0]).generation, domainId, commandName: command.localId, commandVersion: command.version,
      commandId: 'recovery-erasure-' + index, requestId: (replayed ? 'erasure-retry-' : 'erasure-') + index, input,
    }, host.principal);
    assert.deepEqual([receipt.replayed, receipt.value], [replayed, value], command.localId);
  }
});

// Two ordered citations, committed through T3's own project storage and receipts.
const saveSummary = (host: Host) => Effect.gen(function* () {
  const owner = scope(host, b, adoptee);
  const digest = (character: string) => character.repeat(64);
  const citation = (role: string, ordinal: number) => ({
    key: digest(String(ordinal)), itemId: role + '-item', runId: 'summary-run', nodeId: null, ordinal,
    digest: digest('d'), end: 10, messageId: role + '-message', role,
  });
  const sources = [citation('user', 1), citation('assistant', 2)];
  const value = {
    status: 'published', threadId: owner.threadId, runId: 'summary-run', ordinal: 1, completedAt: '2026-12-01T00:00:00.000Z',
    optIn: 1, modelSelection: { ...model, revision: 'fixture' }, sources,
    statements: [{ text: 'Recovery keeps this summary.', sourceKeys: sources.map(source => source.key) }],
  };
  const storage = (yield* host.Storage.FeatureProjectStorageStore).bind({
    pluginId, environmentId: host.environmentId, isCurrent: () => true, collections: [projectSummaryStorage],
  });
  yield* storage.compileWrites([{
    collectionId: 'project-summaries', mutationId: 'recovery-summary', expectedRevision: 0,
    changes: [{ type: 'put', key: 'summary/' + digest('e'), value }],
  }], { scope: owner, commandId: 'recovery-summary', isCurrent: () => true,
    source: { type: 'command', domainId: 'project-summaries', sessionId: 'fixture' } });
});

function verifyPublication(root: string, snapshot: Pick<WorkerObservation, 'cursor' | 'workerGeneration'>) {
  const db = new DatabaseSync(join(root, 'host.sqlite'), { readOnly: true });
  try {
    const row = db.prepare(`
      SELECT r.value_json, c.mutation_id FROM plugin_project_records r
      JOIN plugin_project_commits c USING (plugin_id, collection_id, project_id)
      WHERE r.plugin_id = ? AND r.project_id = ? AND r.collection_id = 'execution'
        AND r.record_key = 'checkpoint' ORDER BY c.revision DESC LIMIT 1
    `).get(pluginId, b);
    assert.ok(row && typeof row.mutation_id === 'string');
    const { mutation_id } = row;
    const checkpoint = checked(Checkpoint, json(row.value_json));
    assert.equal(checkpoint.cursor, snapshot.cursor);
    assert.ok(checkpoint.cache);
    assert.ok(mutation_id.startsWith(snapshot.workerGeneration + '.'));
  } finally {
    db.close();
  }
}

function fixtureMetadata(root: string, statement: string, ...args: SQLInputValue[]) {
  const db = new DatabaseSync(join(root, 'host.sqlite'));
  try {
    db.prepare(statement).run(...args);
  } finally {
    db.close();
  }
}

type Wait = Effect.Effect<void, unknown, unknown>;
type WorkerEvidence = {
  readChanges(query: FeatureProjectEvidenceChangesQuery): Effect.Effect<FeatureProjectEvidenceChanges, FeatureEvidenceError>;
  awaitChange(cursor: string): Wait;
};
type WorkerRegistry = {
  register(input: {
    evidence?: { bindProject(binding: { projectId: string }): WorkerEvidence };
    projectStorage?: { writer: FeatureProjectStorageWriter['Service'] };
  }): Effect.Effect<unknown, unknown, unknown>;
};

function monitorWorker({ awaitChange, checkpointHeld, pages = [] }: {
  awaitChange: (projectId: string, cursor: string, wait: Wait, context: Context.Context<unknown>) => Wait;
  checkpointHeld?: Deferred.Deferred<string> | undefined;
  pages?: (typeof PageObservation.Type)[];
}) {
  return (infrastructure: Infrastructure, services?: { FeatureProjectWorkers: Context.Key<unknown, unknown> }) => Layer.effectContext(
    Effect.gen(function* () {
      const context = yield* Layer.build(infrastructure);
      assert.ok(services);
      const { FeatureProjectWorkers } = services;
      const registry = Context.get(context, FeatureProjectWorkers);
      assert.ok(registry && typeof registry === 'object' && 'register' in registry && typeof registry.register === 'function');
      const workers = registry as WorkerRegistry;
      const wrapped: WorkerRegistry = {
        ...workers,
        register: input => {
          assert.ok(input.evidence && input.projectStorage);
          const { evidence: bindings, projectStorage } = input;
          return workers.register({
            ...input,
            evidence: {
              ...bindings,
              bindProject: binding => {
                const evidence = bindings.bindProject(binding);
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
              ...projectStorage,
              writer: {
                commit: (collection, request) => Effect.gen(function* () {
                  const checkpoint = request.changes.find(change => 'key' in change && change.key === 'checkpoint');
                  if (checkpointHeld && collection === 'execution' && checkpoint?.type === 'put') {
                    const { cursor } = checked(Checkpoint, checkpoint.value);
                    if (cursor && checked(Cursor, json(cursor)).projectId === b) {
                      yield* Deferred.succeed(checkpointHeld, cursor);
                      return yield* Effect.never;
                    }
                  }
                  return yield* projectStorage.writer.commit(collection, request);
                }),
              },
            },
          });
        },
      };
      return Context.add(context, FeatureProjectWorkers, wrapped);
    }));
}

const invoker = (host: Host, runtime: Runtime, release: FeaturePluginRelease, prefix: string) => {
  let sequence = 0;
  return (operationId: string, requestScope: Scope, input: object) => runtime.invoke({
    pluginId, releaseId: release.releaseId, hostApiVersion: release.hostApiVersion,
    generation: requireValue(runtime.catalog[0]).generation, operationId, operationVersion: '1',
    requestId: prefix + '-' + ++sequence, scope: requestScope, input, deadlineMs: 30_000,
  }, host.principal).pipe(Effect.map(result => result.value));
};
// Expansion rereads every cited message from T3 and checks it against the saved digests.
const expandSummary = (host: Host, invoke: ReturnType<typeof invoker>) => invoke(readProjectSummary.localId, scope(host, b, summarized),
  { threadId: summarized, runId: exchange(summarized, 1, DateTime.makeUnsafe(0)).started.runId, source: 1 });
const report = (value: object) => Effect.promise(() => new Promise<void>((resolve, reject) => {
  assert.ok(process.send);
  process.send(value, error => error ? reject(error) : resolve());
}));

// The installed plugin publishes this summary itself. Only the model's answer is simulated.
// Project workers stay off, so the seed process still makes the first feed checkpoint.
async function publishSummary(root: string) {
  const release = await installedRelease();
  const host = await fixtureHost(undefined, b, release, root, (infrastructure: Infrastructure,
    services?: { FeatureProjectWorkers: Context.Key<unknown, unknown> }) => {
    assert.ok(services);
    return Layer.effectContext(Effect.map(Layer.build(infrastructure), context =>
      Context.add(context, services.FeatureProjectWorkers, { register: () => Effect.void, statuses: () => [] })));
  });
  const providers = await providerLayer(host.infrastructure, model, scripted(statement));
  const drain = await drainGeneration(Layer.empty);
  await host.run(Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime;
    assert.equal(runtime.catalog[0]?.available, true);
    yield* setSummaries(host, b, { enabled: true, modelSelection: yield* offeredModel(host, b) });
    const startedAt = yield* DateTime.now;
    const turn = exchange(summarized, 1, startedAt);
    const sink = yield* host.Sink.EventSinkV2;
    yield* sink.write({ events: [turn.started] });
    yield* sink.write({ events: turn.terminal });
    assert.equal(yield* drain, 2);
    yield* report({ startedAt: DateTime.formatIso(startedAt),
      expanded: yield* expandSummary(host, invoker(host, runtime, release, 'publish')) });
  }), host.Domain.layer.pipe(Layer.provideMerge(host.selected), Layer.provideMerge(providers)));
}

async function child(root: string, mode: Mode) {
  if (mode === 'publish') return publishSummary(root);
  const { OrchestrationEventStore } = await serverImports().load('persistence/OrchestrationEventStore');
  const release = await installedRelease();
  const channels = await Effect.runPromise(Effect.forEach(projectIds, () => Deferred.make<string>()));
  const ready = new Map<string, Deferred.Deferred<string>>(projectIds.map((id, index) => [id, requireValue(channels[index])]));
  const held = await Effect.runPromise(Deferred.make<string>());
  const pages: (typeof PageObservation.Type)[] = [];
  const host = await fixtureHost(undefined, b, release, root, monitorWorker({
    pages,
    checkpointHeld: mode === 'interrupt' ? held : undefined,
    awaitChange: (projectId, cursor, wait, context) => Effect.gen(function* () {
      // A page with removals can still carry the old prune floor. T3 rejects that
      // wait, so only the worker's next, rebuilt checkpoint is ready to inspect.
      const events = Context.get(context, OrchestrationEventStore);
      assert.ok(events && typeof events === 'object' && 'prunedThroughSequence' in events
        && Effect.isEffect(events.prunedThroughSequence));
      const floor: unknown = yield* events.prunedThroughSequence;
      assert.ok(typeof floor === 'number');
      if (checked(Cursor, json(cursor)).prunedThrough === floor)
        yield* Deferred.succeed(requireValue(ready.get(projectId)), cursor);
      return yield* wait;
    }),
  }));
  await host.run(Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime;
    const workers = yield* host.Workers.FeatureProjectWorkers;
    assert.equal(runtime.catalog[0]?.available, true);
    const invoke = invoker(host, runtime, release, mode);

    yield* host.keepReading(...projectIds);
    yield* Deferred.await(requireValue(ready.get(a)));
    yield* Deferred.await(requireValue(ready.get(c)));
    const cursor = mode === 'interrupt'
      ? yield* Deferred.await(held)
      : (yield* Effect.forEach(channels, channel => Deferred.await(channel)))[1];
    // Query the project whose checkpoint is held. Another project's helper could
    // publish independently and would not exercise this worker's recovery.
    const owner = scope(host, b, adoptee);
    const result = checked(ProjectCodeQueryResult, yield* invoke('code-query', owner, { operation: 'symbols', filePath: path }));
    assert.ok(result.index.generation > 0, JSON.stringify(result.index));
    const impact = checked(readImpact.output, yield* invoke('impact', owner, { path }));
    if (mode === 'seed') {
      assert.ok(impact.analysis.state === 'ready');
      yield* (yield* host.Domain.DomainCommit).execute({
        pluginId, releaseId: release.releaseId, hostApiVersion: release.hostApiVersion, scope: owner,
        generation: requireValue(runtime.catalog[0]).generation, domainId: 'knowledge', commandName: 'remember',
        commandVersion: remember.version, commandId: 'recovery-remember', requestId: 'recovery-save',
        input: { path, note, digest: impact.analysis.digest, worktree: impact.analysis.worktree, projectRevision: 0 },
      }, host.principal);
      yield* eraseDecision(host, runtime, release, root, impact.analysis, false);
    } else {
      assert.deepEqual(impact.decisions.map(item => item.note), [note]);
    }
    if (mode === 'recover' || mode === 'clean') {
      const [vote] = Object.values(readRecords(root, b, decisionFeedbackCollection.localId));
      yield* eraseDecision(host, runtime, release, root, checked(Schema.Struct({ digest: Schema.String, worktree: Schema.String }), vote), true);
      // Both notes match these words, so only the retraction keeps the second out.
      for (const [input, notes] of [
        [{ path, query: 'independent decision worker recovery' }, [note]], [{ path, revision: 2 }, []],
      ] as const) {
        const found = checked(readDecisions.output, yield* invoke(readDecisions.localId, owner, input));
        assert.equal(found.state, 'ready');
        assert.ok('decisions' in found);
        assert.equal(found.projectRevision, 3);
        assert.deepEqual(found.decisions.map(item => item.note), notes);
      }
    }
    if (mode === 'seed') verifyErasure(root);
    const expanded = yield* expandSummary(host, invoke);
    const statuses = checked(Schema.Array(Schema.Struct({
      projectId: Schema.String, status: Schema.String, generation: Schema.String,
    })), workers.statuses());
    const status = statuses.find(entry => entry.projectId === b);
    assert.equal(status?.status, 'running');
    const squad = mode === 'interrupt' ? undefined : (yield* host.readRoster()).outcome;
    if (mode !== 'interrupt') assert.equal(squad?.status, 'complete');
    yield* report({
      lastReplayGap: squad && 'lastReplayGap' in squad ? squad.lastReplayGap : undefined,
      cursor, workerGeneration: status.generation, nativeGeneration: result.index.generation,
      checkout: result.checkoutPath, symbols: result.nodes.map(node => node.name), pages, expanded,
    });
    if (mode === 'interrupt') yield* Effect.never;
  }));
}

declare const window: Window & {
  mount(client: {
    commandAvailability(): { available: boolean };
    invoke(identity: unknown, operation: { localId: string }, input: unknown, options: { scope: unknown }): unknown;
  }, props: { scope: Scope; actions: object }): Promise<void>;
  readRosterPage(input: unknown, scope: unknown): Promise<unknown>;
};

async function checkRecoveryPanel(t: TestContext, host: Host, release: FeaturePluginRelease, interval: string | null) {
  assert.ok(store);
  const remote = dirname(join(store, '..', 'public', requireValue(release.artifacts.web).entry));
  const page = await openPanel(t, { remote });
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  let request = 0;
  let readRosterPage: ((input: unknown, scope: unknown) => Promise<unknown>) | undefined;
  await page.exposeFunction('readRosterPage', (input: unknown, scope: unknown) => requireValue(readRosterPage)(input, scope));
  // Reopen the same profile. Only the installed worker supplies the roster and coverage.
  await host.run(Effect.gen(function* () {
    const runtime: Runtime = yield* host.Runtime.FeatureRuntime;
    const execute = Effect.runPromiseWith(yield* Effect.context());
    yield* Effect.promise(async () => {
      readRosterPage = (input, scope) => {
        assert.deepEqual(scope, { type: 'project', environmentId: host.environmentId, projectId: b });
        return execute(runtime.invoke({
          pluginId, releaseId: release.releaseId, hostApiVersion: release.hostApiVersion,
          generation: requireValue(runtime.catalog[0]).generation, scope, operationId: 'roster', operationVersion: '1',
          requestId: 'recovery-panel-' + ++request, input, deadlineMs: 30_000,
        }, host.principal).pipe(Effect.map(result => ({ ok: true, value: result.value }))));
      };
      try {
        await page.evaluate((scope: Scope) => window.mount({
          commandAvailability: () => ({ available: false }),
          invoke: (_identity, operation, input, options) => operation.localId === 'roster'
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
        console.log(interval ? 'Installed panel reports missing events ' + interval : 'Clean panel has no replay gap');
      } finally {
        await page.reload();
        readRosterPage = undefined;
      }
    });
  }));
}

function runChild(root: string, mode: 'publish', signal: AbortSignal): Promise<typeof SummaryObservation.Type>;
function runChild(root: string, mode: Exclude<Mode, 'publish'>, signal: AbortSignal,
  onInterrupt?: (observation: WorkerObservation) => void): Promise<WorkerObservation>;
async function runChild(root: string, mode: Mode, signal: AbortSignal, onInterrupt?: (observation: WorkerObservation) => void) {
  const worker = fork(import.meta.filename, [root, mode], {
    execArgv: [], stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: {
      ...process.env,
      TD_WORKER_RECOVERY_CHILD: '1',
      TMPDIR: join(root, 'worker-temp'),
      NODE_COMPILE_CACHE: join(root, 'compile-cache'),
    },
  });
  const exited = once(worker, 'exit');
  try {
    const [result] = await Promise.race([
      once(worker, 'message', { signal }),
      exited.then(([code, killedBy]) => assert.fail('Worker exited before ' + mode + ': ' + (code ?? killedBy))),
    ]);
    if (onInterrupt) {
      onInterrupt(checked(WorkerObservation, result));
      assert.equal(worker.kill('SIGKILL'), true);
    }
    assert.deepEqual(await exited, onInterrupt ? [null, 'SIGKILL'] : [0, null]);
    return mode === 'publish' ? checked(SummaryObservation, result) : checked(WorkerObservation, result);
  } finally {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL');
    await exited;
  }
}

// Rstest workers also have IPC, so only the dedicated recovery process runs the child entry point.
if (process.env.TD_WORKER_RECOVERY_CHILD === '1') {
  const [, , root, mode] = process.argv;
  assert.ok(root && mode);
  assert.ok(mode === 'publish' || mode === 'seed' || mode === 'recover' || mode === 'interrupt'
    || mode === 'clean' || mode === 'legacy' || mode === 'deleted');
  await child(root, mode);
  assert.ok(process.disconnect);
  process.disconnect();
} else {
  test('installed workers catch a write between reading and waiting, then unload idle peers', {
    skip: (!store || !process.env.T3_ROOT) && 'Requires an installed TraceDecay distribution and T3_ROOT.',
    timeout: 45_000,
  }, async (t, { root }) => {
    const [peerWaiting, beforeWait, resume, caughtUp] = await Effect.runPromise(
      Effect.all([Deferred.make<string>(), Deferred.make<string>(), Deferred.make<void>(), Deferred.make<string>()]),
    );
    const waits: string[] = [];
    const settled: { projectId: string; exit: Exit.Exit<void, unknown> }[] = [];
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
    await useTemporaryWorkerStages(host.cacheRoot);
    const { TemporaryDirectory, workerStagingRootName } = await serverImports().load('plugins/FeatureWorkerStaging');
    const stage = join(root, workerStagingRootName);
    await host.run(Effect.gen(function* () {
      for (const projectId of [a, b]) yield* host.createProjectAt(projectId, host.workspaceRoot);
    }), host.infrastructure);
    await host.run(Effect.gen(function* () {
      yield* host.keepReading(a, b);
      const initial = yield* Deferred.await(beforeWait);
      const peer = yield* Deferred.await(peerWaiting);
      assert.equal(checked(Checkpoint, readRecords(root, b).checkpoint).cursor, initial);
      const sink = yield* host.Sink.EventSinkV2;
      yield* sink.write({ events: [host.threadCreated(scope(host, b, 'arrived-before-wait'))] });
      yield* Deferred.succeed(resume, undefined);
      const next = yield* Deferred.await(caughtUp);
      assert.notEqual(next, initial);
      const records = readRecords(root, b);
      assert.equal(checked(Checkpoint, records.checkpoint).cursor, next);
      assert.ok(records['thread/arrived-before-wait']);
      assert.equal(checked(Checkpoint, readRecords(root, a).checkpoint).cursor, peer);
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
        const error = checked(Schema.Struct({ _tag: Schema.String, reason: Schema.String }), reason.error);
        assert.equal(error._tag, 'FeatureEvidenceError');
        assert.equal(error.reason, 'stale');
      }
    }
    assert.deepEqual(await readdir(stage), []);
  });

  test('a background worker follows a provider switch and keeps message bodies out of receipts', {
    skip: (!store || !process.env.T3_ROOT) && 'Requires an installed TraceDecay distribution and T3_ROOT.',
    timeout: 45_000,
  }, async (t, { root }) => {
    const [started, updated] = await Effect.runPromise(Effect.all([Deferred.make<string>(), Deferred.make<string>()]));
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
    const message = (id: string, senderThreadId: string, text: string, eventId = id) => ({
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
      const read = (revision: string) => evidence.readRecord({ kind: 'message', id: 'local', revision, offset: 0, limit: 4000 });
      yield* host.keepReading(b);
      const before = yield* Deferred.await(started);
      const { revision } = yield* evidence.query({ kind: 'message', limit: 10 });
      assert.equal(JSON.parse((yield* read(revision)).json).text, 'original private text');
      const initial = readRecords(root, b);
      assert.equal(checked(ThreadSummary, initial['thread/recipient']).actors[0]?.provider, 'codex');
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
      assert.equal(checked(Checkpoint, records.checkpoint).cursor, cursor);
      assert.doesNotMatch(JSON.stringify(records), /private text|\[redacted\]/);
      for (const receipt of requireValue(checked(ThreadSummary, records['thread/recipient']).deliveries))
        assert.deepEqual(Object.keys(receipt).sort(), ['at', 'messageId', 'recipientThreadId', 'senderThreadId']);
      const { outcome } = yield* host.readRoster();
      assert.equal(outcome.status, 'complete');
      const row = outcome.threads.find(item => item.threadId === recipient.threadId);
      assert.ok(row && row.deliveries);
      assert.equal(row.actors[0]?.provider, 'claude');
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
    assert.ok(store);
    const { plugins } = checked(Schema.Struct({ plugins: Schema.Array(Schema.Struct({
      pluginId: Schema.String, inventorySha256: Schema.String,
    })) }), json(await readFile(join(store, 'lock.json'), 'utf8')));
    const inventory = requireValue(plugins.find(entry => entry.pluginId === pluginId)).inventorySha256;
    const writer = <A, E, R>(program: Effect.Effect<A, E, R>): Promise<A> => host.run(program, host.infrastructure);
    const write = (events: readonly object[]) => Effect.gen(function* () {
      const sink = yield* host.Sink.EventSinkV2;
      assert.ok(sink && typeof sink.write === 'function');
      return yield* sink.write({ events });
    });
    const thread = (project: string, id: string, metadata?: object) => host.threadCreated(scope(host, project, id), metadata);
    const prune = () => writer(Effect.gen(function* () {
      const service = yield* maintenance.ProjectionMaintenanceV2;
      yield* service.pruneEventStore();
      return yield* (yield* events.OrchestrationEventStore).prunedThroughSequence;
    }).pipe(Effect.provide(maintenance.layerFromEventStore)));
    flushCompileCache();
    if (previous) return verifyRebuild(checked(RebuildObservation, previous));
    await useTemporaryWorkerStages(host.cacheRoot);
    await mkdir(join(root, 'worker-temp'));
    const move = (id: string, project: string, eventId: string, metadata?: object) => ({
      ...thread(project, id, metadata), id: eventId, type: 'thread.metadata-updated',
    });
    const event = (id: string, type: string, threadId: string, payload: object) => ({
      id, type, threadId, payload, occurredAt: thread(a, threadId).occurredAt,
    });
    const message = (key: string, id: string, text: string) => {
      const now = thread(a, id).occurredAt;
      return event(key, 'message.updated', id, {
        id: id + '-message', threadId: id, runId: null, nodeId: null, createdBy: 'user',
        creationSource: 'web', role: 'user', text, attachments: [], streaming: false, createdAt: now, updatedAt: now,
      });
    };
    const provider = (id: string) => {
      const now = thread(a, id).occurredAt;
      return {
        id: 'provider-owner', driver: 'codex', providerInstanceId: 'codex', providerSessionId: null,
        appThreadId: id, ownerNodeId: null, nativeThreadRef: null, nativeConversationHeadRef: null, status: 'idle',
        firstRunOrdinal: null, lastRunOrdinal: null, handoffIds: [], forkedFrom: null,
        pendingBackgroundTasks: [{ taskId: 'offline-command', kind: 'command', awaited: true }],
        createdAt: now, updatedAt: now,
      };
    };
    const request = (status: string) => {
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
    assert.ok(expanded.state === 'ready');
    assert.equal(expanded.next, null);
    assert.deepEqual(expanded.statements, [{ text: statement, sources: [1, 2] }]);
    assert.deepEqual(expanded.originals.map(({ text }) => text), [question, answer]);
    const seed = await runChild(root, 'seed', t.signal);
    assert.deepEqual(seed.expanded, expanded);
    const saved = readRecords(root, b);
    const durable = readDurable(root, b);
    assert.deepEqual(durable.collections.map(row => row.collection_id), ['decision-feedback', 'decisions', 'project-summaries']);
    assert.deepEqual([...new Set(durable.records.map(row => row.collection_id))], ['decision-feedback', 'decisions', 'project-summaries']);
    verifyPublication(root, seed);
    assert.deepEqual(seed.symbols, ['beforeRecovery']);
    assert.ok(saved['thread/' + moved]);
    const oldOwner = 'thread/' + changed[0];
    const newOwner = 'thread/' + adoptee;
    const edited = 'thread/' + changed[1];
    const background = (row: unknown) => checked(ThreadSummary, row).operations.filter(op => op.kind === 'command').map(op => op.id);
    const command = JSON.stringify(['background', 'provider-owner', 'offline-command']);
    assert.deepEqual(background(saved[oldOwner]), [command]);
    assert.deepEqual(background(saved[newOwner]), []);
    assert.deepEqual(checked(ThreadSummary, saved[oldOwner]).requests.map(req => req.owner.requestId), ['offline-request']);
    assert.deepEqual(await readdir(stage), []);
    const boundary = checked(Cursor, json(seed.cursor)).afterSequence;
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
      assert.equal(checked(Checkpoint, partial.checkpoint).cursor, null);
      assert.equal(checked(Checkpoint, partial.checkpoint).watermark, boundary);
      assert.equal(partial['thread/' + moved], undefined);
      assert.notEqual(checked(ThreadSummary, partial[edited]).revision, checked(ThreadSummary, saved[edited]).revision);
      assert.deepEqual(background(partial[newOwner]), []);
      assert.deepEqual(readDurable(root, b), durable);
      assert.deepEqual(published.expanded, expanded);
    });
    // The kill lost the native generation and the held checkpoint, never the records people made.
    assert.equal(checked(Checkpoint, readRecords(root, b).checkpoint).cursor, null);
    assert.deepEqual(readDurable(root, b), durable);
    verifyErasure(root);

    const beforeFloor = projectIds.map(projectId => readRecords(root, projectId));
    const abandoned = await readdir(stage);
    assert.equal(abandoned.length, 1);
    const watermark = checked(Cursor, json(interrupted.cursor)).afterSequence;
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
    assert.equal(checked(Cursor, json(recovered.cursor)).coveredAfter, watermark);
    assert.deepEqual(recovered.lastReplayGap, { afterSequence: boundary, throughSequence: watermark });
    const remaining = await readdir(stage);
    assert.deepEqual(remaining, []);
    assert.equal(recovered.pages.find(page => page.projectId === b)?.completeness, 'resync-required');
    const readRosterRows = (projectId: string) => {
      const { checkpoint, ...rows } = readRecords(root, projectId);
      assert.ok(checked(Checkpoint, checkpoint).cursor);
      return rows;
    };
    const roster = [readRosterRows(a), readRosterRows(b), readRosterRows(c)] as const;
    // The floor raises every revision that T3 reports, but it changes no thread. The two finished projects keep their
    // rows exactly as saved. The floor is past the last finished pass of the killed one, so all its threads are read again.
    for (const index of [0, 2] as const) {
      const { checkpoint, ...rows } = requireValue(beforeFloor[index]);
      assert.ok(checked(Checkpoint, checkpoint).cursor);
      assert.deepEqual(roster[index], rows);
    }
    assert.notEqual(roster[0]['thread/' + stable]?.revision, revisionAt(watermark));
    for (const [key, row] of Object.entries(roster[1])) assert.equal(row.revision, revisionAt(watermark), key);
    assert.equal(roster[0]['thread/' + moved], undefined);
    assert.equal(roster[1]['thread/' + moved], undefined);
    assert.ok(roster[2]['thread/' + moved]);
    for (const { threadId } of temporary) assert.equal(roster[1]['thread/' + threadId], undefined);
    console.log(JSON.stringify({ release: release.releaseId, inventory, boundary, watermark,
      seed, interrupted, recovered, abandonedStages: abandoned.length, remainingStages: remaining.length }));

    assert.deepEqual(background(roster[1][oldOwner]), []);
    assert.deepEqual(background(roster[1][newOwner]), [command]);
    assert.deepEqual(checked(ThreadSummary, roster[1][oldOwner]).requests, []);
    assert.notEqual(checked(ThreadSummary, roster[1][edited]).revision, checked(ThreadSummary, saved[edited]).revision);

    await checkRecoveryPanel(t, host, release, `${boundary + 1}–${watermark}`);

    return {
      startedAt, expanded, boundary, watermark, roster, durable, symbols: recovered.symbols, movedRow: saved['thread/' + moved],
      checkpoint: saved.checkpoint, cursor: seed.cursor,
      removal: requireValue(requireValue(interrupted.pages.find(page => page.projectId === b && page.removal !== null)).removal),
    };

    async function verifyRebuild({ startedAt, expanded, boundary, watermark, roster, durable, symbols, movedRow, checkpoint, cursor, removal }: typeof RebuildObservation.Type) {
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
        assert.ok(checked(Checkpoint, checkpoint).cursor);
        // A kept row has the revision of its own read. This rebuild read every thread at the floor. All else is equal.
        const expected = Object.entries(requireValue(roster[index]))
          .map(([key, row]) => [key, { ...row, revision: revisionAt(watermark) }]);
        assert.deepEqual(rows, Object.fromEntries(expected));
      }

      await checkRecoveryPanel(t, host, release, null);

      // Persist the row and advanced cursor that the legacy pruner and reader could leave behind.
      const legacy = { ...checkpoint, cursor: JSON.stringify({
        ...checked(Cursor, json(cursor)), metadataVersion: '2', coveredAfter: boundary, prunedThrough: undefined,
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
      assert.equal(checked(Checkpoint, repairedCheckpoint).cursor, repaired.cursor);
      const withoutRevision = (rows: Record<string, typeof RecordValue.Type>) => Object.fromEntries(Object.entries(rows)
        .map(([key, { revision, ...record }]) => [key, record]));
      assert.deepEqual(withoutRevision(repairedRows), withoutRevision(requireValue(roster[1])));
      console.log(JSON.stringify({ legacy: JSON.parse(legacy.cursor), repaired }));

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
      assert.equal(checked(Cursor, json(deleted.cursor)).prunedThrough, watermark);
      assert.deepEqual(deleted.expanded, { state: 'source-changed' }, 'an edited citation retires the saved summary');
      for (const project of projectIds) assert.equal(readRecords(root, project)['thread/' + moved], undefined);
    }
  });
}
