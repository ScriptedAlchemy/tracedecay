import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import { pathToFileURL } from 'node:url';

import { ConversationSummary, conversationSummarySourceKey, type ConversationSummarySourceRef } from '@t3tools/contracts';
import { FeatureProjectStorage, FeatureProjectStorageWriter } from '@t3tools/plugin-api/feature-project-storage';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { MinimumLogLevel } from 'effect/References';
import * as Schema from 'effect/Schema';
import * as SecureRandom from 'effect/crypto/SecureRandom';
import * as SqlClient from 'effect/sql/SqlClient';
import type * as Context from 'effect/Context';
import type { HostLayer, Knowledge, PriorModules, Program, Thread } from './hostTypes.ts';
import type { Snapshot, Table } from './adoption/schema.ts';

type LayerModule = { layer: HostLayer };
type Project = { environmentId: string; projectId: string };
type ToolSource = {
  kind: 'turn_item'; threadId: string; itemId: string; digest: string;
  range: { start: number; end: number; total: number };
};
type MessageSource = ReturnType<typeof sourceOf>;
type TextReference = { text?: string } & Record<string, unknown>;
type ChildSource = { kind: 'summary'; threadId: string; summaryId: string };
type Source = MessageSource | ToolSource | ChildSource;
type Tree = {
  leafPosition(at: string, source: MessageSource | ToolSource): string;
  condensedPosition(position: string, depth: number): string;
};
type StorageBinding = {
  reader: typeof FeatureProjectStorage.Service;
  writer: typeof FeatureProjectStorageWriter.Service;
};
type StorageTask = { projectId: string; taskId: string; commandId: string; isCurrent: Program<boolean> };
type PriorStorage = LayerModule & {
  ProjectStorageTask: Context.Key<unknown, StorageTask>;
  FeatureProjectStorageStore: Context.Key<unknown, { bind(input: object): StorageBinding }>;
};
type ForkRows = Pick<Snapshot, Table>;
type CountRows = Record<Table, number>;
type Conversion = {
  json: string;
  review: { counts: unknown; fork: unknown; digest: string };
  mutationReceipts: { commandId: string; factId: string; requestDigest: string }[];
  loss: { omittedRows: unknown; scrubbedContentDigests: number };
};
type CleanPayload = {
  facts: { id: string }[];
  summaries: { id: string; position: unknown; sources: unknown; citations?: unknown }[];
  fork: {
    facts: { factId: string; supersedes: string | null; supersededBy: string | null; verdict: { value: string } | null }[];
    history: { factId: string; revision: number; event: string; helpful: boolean | null;
      content: string | null; sources: unknown[]; contentDigest: string | null }[];
  };
};

async function loadModule<T>(path: string): Promise<T> {
  const module: unknown = await import(/* webpackIgnore: true */ pathToFileURL(path).href);
  return module as T;
}

function configuredPath(name: 'T3_ROOT' | 'TD_ADOPTION_CURRENT') {
  const value = process.env[name];
  assert.ok(value, `Missing ${name}`);
  return value;
}


const environmentId = 'adoption-fixture-environment';
const pluginId = 'tracedecay/workspace';
const alpha = { projectId: 'adoption-alpha', threadId: 'adoption-alpha-thread' };
const beta = { projectId: 'adoption-beta', threadId: 'adoption-beta-thread' };
const createdAt = '2026-12-10T11:00:00.000Z';
const modelSelection = { instanceId: 'codex', model: 'gpt-5' };
const factId = 'decision-prior';
const replacementId = 'decision-replacement';
const forgottenId = 'decision-forgotten';
const reviewedId = 'decision-reviewed';
const betaFactId = 'decision-beta';
const originalFactText = 'Deployment needs two reviews.';
const editedFactText = 'Deployment needs three reviews.';
const replacementText = 'Deployment requires four reviews.';
const forgottenText = 'ERASED-FACT fixture text.';
const retainedReason = 'Keep the temporary exception available to review.';
const rawMessageText = 'RAW-MESSAGE fixture 🧪 with exact UTF-16 ranges.';
const deliveryText = 'DELIVERY-EXCERPT visible only to T3.';
const summaryText = 'SUMMARY-PROSE visible only to T3.';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const message = (scope: Thread, messageId: string, text: string, minute = 0) => ({
  scope, messageId, text, at: `2026-12-10T11:0${minute}:00.000Z`,
});
const retainedMessage = message(alpha, 'message-z', rawMessageText);
const changedMessage = message(alpha, 'message-a', 'CHANGED-SOURCE before redaction.', 1);
const laterMessages = [message(alpha, 'message-c', 'Later checkpoint.', 2),
  message(alpha, 'message-b', 'Final checkpoint.', 3)];
const otherMessage = message(beta, 'message-beta', 'OTHER-PROJECT raw evidence.');
const sourceKey = (source: Source) => conversationSummarySourceKey(source as ConversationSummarySourceRef);
const sourceOf = ({ scope, messageId, text }: ReturnType<typeof message>) => ({
  kind: 'message' as const, threadId: scope.threadId, messageId, digest: hash(text),
});
const retainedSource = sourceOf(retainedMessage);
const changedSource = sourceOf(changedMessage);

const main = { ...alpha, threadId: 'adoption-main-thread' };
const toolAt = DateTime.makeUnsafe('2026-12-10T11:04:00.000Z');
const commandItem = { id: 'synthetic-tool', threadId: alpha.threadId, runId: null, nodeId: null,
  ordinal: 0, type: 'command_execution', status: 'completed', input: 'printf fixture',
  output: 'SYNTHETIC-TOOL-OUTPUT 🧪', exitCode: 0, providerThreadId: null, providerTurnId: null,
  nativeItemRef: null, parentItemId: null, title: null, startedAt: toolAt, completedAt: toolAt, updatedAt: toolAt };

async function worktrees(root: string) {
  const primary = join(root, alpha.projectId);
  const linked = join(root, 'topic');
  const other = join(root, beta.projectId);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {
    cwd, encoding: 'utf8',
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
  const commit = async (cwd: string, text: string) => {
    await writeFile(join(cwd, 'policy.txt'), text);
    git(cwd, 'add', 'policy.txt');
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  };
  for (const path of [primary, other]) git(root, 'init', '-q', '-b', 'main', path);
  await commit(primary, originalFactText);
  git(primary, 'worktree', 'add', '-q', '-b', 'topic', linked);
  await commit(primary, replacementText);
  await commit(other, replacementText);
  const digest = (path: string) => hash(git(path, 'show', 'HEAD:policy.txt'));
  assert.notEqual(digest(primary), digest(linked));
  assert.equal(digest(primary), digest(other));
  return { linked, retire() {
    git(primary, 'worktree', 'remove', linked);
    git(primary, 'branch', '-d', 'topic');
  } };
}

async function forkDatabase(t: TestContext, { withWorktrees = true, withTool = false } = {}) {
  const app = resolve(configuredPath('T3_ROOT'), 'apps/server');
  const load = <T>(name: string): Promise<T> => loadModule(join(app, 'src', name + '.ts'));
  const require = createRequire(join(app, 'package.json'));
  const dependency = <T>(name: string): Promise<T> => loadModule(require.resolve(name));
  const [Migrations, NodeSqlite, NodeServices, NodeCrypto, Projects, Projection, ThreadSearch,
    ServerEnvironment, Knowledge, HolographicMemory, Storage, SummaryTree, Summaries, Settings,
    TextGeneration, { MemoryPolicy }, { memoryPolicyFixture }, { SummaryRetrieval },
    { summaryReaderFixture }] = await Promise.all([
    load<{ runMigrations(options?: { toMigrationInclusive: number }): Program<unknown>;
      migrationManifest: readonly (readonly [number, ...unknown[]])[] }>('persistence/Migrations'),
    loadModule<{ layer(input: { filename: string }): HostLayer }>(resolve(app, '../../packages/shared/src/nodeSqliteClient.ts')),
    dependency<LayerModule>('@effect/platform-node/NodeServices'), dependency<{ layerDigest: HostLayer }>('@effect/platform-node/NodeCrypto'),
    load<LayerModule>('orchestration-v2/ProjectStore'), load<LayerModule & { ProjectionStoreV2: Context.Key<unknown, { apply(event: object): Program<void> }> }>('orchestration-v2/ProjectionStore'),
    load<LayerModule>('orchestration-v2/ThreadSearch'), load<{ ServerEnvironmentIdentity: Context.Key<unknown, { getEnvironmentId: Program<string> }> }>('environment/ServerEnvironment'),
    load<PriorModules['project/knowledge/ProjectKnowledge']>('project/knowledge/ProjectKnowledge'), load<PriorModules['project/knowledge/HolographicMemory']>('project/knowledge/HolographicMemory'),
    load<PriorStorage>('plugins/FeatureProjectStorageStore'), load<Tree>('project/conversationSummaries/conversationSummaryTree'),
    load<PriorModules['project/conversationSummaries/ConversationSummaries']>('project/conversationSummaries/ConversationSummaries'), load<PriorModules['serverSettings']>('serverSettings'),
    load<PriorModules['textGeneration/TextGeneration']>('textGeneration/TextGeneration'),
    load<{ MemoryPolicy: Context.Key<unknown, unknown> }>('project/knowledge/MemoryPolicy'), load<{ memoryPolicyFixture: unknown }>('project/knowledge/memoryPolicyFixture'),
    load<{ SummaryRetrieval: Context.Key<unknown, unknown> }>('project/conversationSummaries/SummaryRetrieval'), load<{ summaryReaderFixture: unknown }>('project/conversationSummaries/summaryPolicyFixture'),
  ]);
  const root = await mkdtemp(join(tmpdir(), 't3-adoption-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const { runMigrations, migrationManifest } = Migrations;
  const toolSource = withTool ? await loadModule<{ summaryToolText(item: typeof commandItem): string | undefined }>(
    resolve(app, '../../packages/provider-core/src/server/conversationEvidence.ts'),
  ).then(({ summaryToolText }): ToolSource => {
    const text = summaryToolText(commandItem);
    assert.ok(text);
    return { kind: 'turn_item', threadId: alpha.threadId, itemId: commandItem.id,
      digest: hash(text), range: { start: 0, end: 35, total: text.length } };
  }) : null;
  const checkouts = withWorktrees ? await worktrees(root) : null;
  const sqlLayer = NodeSqlite.layer({ filename: join(root, 'statev2.sqlite') });
  const runSql = <A>(effect: Program<A>) => Effect.runPromise(effect.pipe(
    Effect.provide(sqlLayer), Effect.provideService(MinimumLogLevel, 'Warn'),
  ) as Effect.Effect<A, unknown>);
  const stores = Layer.mergeAll(Projects.layer, Projection.layer, ThreadSearch.layer);
  const summariesLayer = Summaries.layer.pipe(Layer.provide(Layer.mergeAll(
    Settings.layerTest(), Layer.mock(TextGeneration.TextGeneration)({}),
    Layer.succeed(SummaryRetrieval, summaryReaderFixture),
  )));
  const host = Layer.mergeAll(Storage.layer, summariesLayer).pipe(
    Layer.provideMerge(Knowledge.layer.pipe(Layer.provide(HolographicMemory.layer))),
    Layer.provide(Layer.succeed(MemoryPolicy, memoryPolicyFixture)),
    Layer.provideMerge(stores),
    Layer.provideMerge(sqlLayer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest, SecureRandom.layerWebCrypto,
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(environmentId),
      }))),
  );
  const run = <A>(effect: Program<A>) => Effect.runPromise(effect.pipe(Effect.provide(host)) as Effect.Effect<A, unknown>);

  // Migration 70 must backfill the fact's existing revision, which predates the history table.
  assert.deepEqual(await runSql(runMigrations({ toMigrationInclusive: 69 })),
    migrationManifest.filter(([id]) => id <= 69));
  await runSql(Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO project_knowledge_facts
      (id, project_id, status, revision, content, entities_json, tags_json, kind, trust,
       created_at, updated_at, sources_json, origin_json)
      VALUES (${factId}, ${alpha.projectId}, 'confirmed', 3, ${originalFactText},
        '["deployment"]', '["review"]', 'decision', 0.5, ${createdAt}, ${createdAt},
        ${JSON.stringify([retainedSource])}, '{"kind":"user"}')`;
  }));
  assert.deepEqual(await runSql(runMigrations({ toMigrationInclusive: 159 })),
    migrationManifest.filter(([id]) => id > 69 && id <= 159));

  const summaries = await run(Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const { projectId } of [alpha, beta]) {
      yield* sql`INSERT INTO projection_projects
        (project_id, title, workspace_root, scripts_json, tracked_folders_json, created_at, updated_at)
        VALUES (${projectId}, 'Same project title', ${join(root, projectId)}, '[]', '[]', ${createdAt}, ${createdAt})`;
    }
    for (const { projectId, threadId } of [alpha, main, beta]) {
      const payload = JSON.stringify({
        id: threadId, projectId, title: 'Same thread title', createdBy: 'user', creationSource: 'web',
        providerInstanceId: modelSelection.instanceId, modelSelection, runtimeMode: 'full-access',
        interactionMode: 'default', branch: threadId === alpha.threadId ? 'topic' : 'main',
        worktreePath: threadId === alpha.threadId ? checkouts?.linked ?? null : null, activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null, createdAt, updatedAt: createdAt, archivedAt: null, deletedAt: null,
        settledOverride: null, settledAt: null, lastVisitedAt: null,
      });
      yield* sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, provider_instance_id, runtime_mode,
         interaction_mode, created_at, updated_at, payload_json)
        VALUES (${threadId}, ${projectId}, 'Same thread title', 'codex', 'codex', 'full-access',
          'default', ${createdAt}, ${createdAt}, ${payload})`;
    }
    for (const { scope: { threadId }, messageId, text, at } of [retainedMessage, changedMessage, ...laterMessages, otherMessage]) {
      const payload = JSON.stringify({
        id: messageId, threadId, text, role: 'user', runId: null, nodeId: null, attachments: [],
        createdBy: 'user', creationSource: 'web', streaming: false, createdAt: at, updatedAt: at,
      });
      yield* sql`INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, role, streaming, created_at, updated_at, payload_json, search_text)
        VALUES (${messageId}, ${threadId}, 'user', 0, ${at}, ${at}, ${payload}, ${text})`;
    }
    yield* seedKnowledge(yield* Knowledge.ProjectKnowledge, sql);
    if (toolSource) yield* (yield* Projection.ProjectionStoreV2).apply({
      id: 'synthetic-tool-updated', type: 'turn-item.updated', threadId: alpha.threadId,
      occurredAt: toolAt, payload: commandItem,
    });
    return yield* seedSummaries(sql, SummaryTree, toolSource);
  }));
  return { load, run, runSql, runMigrations, migrationManifest, Knowledge, Storage, Summaries, summaries, checkouts };
}

function* seedKnowledge(knowledge: Knowledge, sql: typeof SqlClient.SqlClient.Service) {
  const user = { kind: 'user' };
  const owner = { kind: 'agent-thread', threadId: alpha.threadId, providerInstanceId: 'codex' };
  const fields = (content: string, sources = [retainedSource]) => ({
    content, sources, entities: ['deployment'], tags: ['review'], kind: 'decision',
  });
  const mutate = (id: string, commandId: string, action: string, detail = {}, actor: object = user, projectId = alpha.projectId) =>
    knowledge.mutate({ factId: id, commandId, action, projectId, ...detail }, actor);
  yield* mutate(factId, 'edit-decision', 'edit', { expectedRevision: 3, ...fields(editedFactText) });
  yield* mutate(factId, 'feedback-decision', 'feedback', { expectedRevision: 4, helpful: true });
  yield* mutate(factId, 'feedback-irrelevant', 'feedback', { expectedRevision: 5, helpful: 'irrelevant' });
  yield* mutate(factId, 'supersede-decision', 'supersede', {
    expectedRevision: 6, replacementFactId: replacementId, ...fields(replacementText, [changedSource]),
  });
  yield* mutate(replacementId, 'confirm-replacement', 'restore', { expectedRevision: 1 });
  yield* mutate(forgottenId, 'create-forgotten', 'create', fields(forgottenText));
  yield* mutate(reviewedId, 'create-reviewed', 'create', fields('A temporary deployment exception.'), owner);
  yield* mutate(betaFactId, 'create-beta', 'create', fields(replacementText, [sourceOf(otherMessage)]), user,
    beta.projectId);

  const delivery = (id: string, selection: object, text: string, native = {}) => ({
    attemptId: 'common-attempt', runId: 'deployment-run', threadId: alpha.threadId,
    messageId: id, projectId: alpha.projectId, providerInstanceId: 'codex', status: 'sent',
    items: [{
      contextId: 'adoption-context', label: 'Deployment decision', text,
      context: { environmentId, projectId: alpha.projectId, maxBytes: 1000, selections: [selection] },
    }],
    omissions: [{ contextId: 'extra-context', label: 'Extra', reason: 'over_budget' }],
    createdAt, updatedAt: createdAt, ...native,
  });
  yield* knowledge.recordDelivery(delivery(retainedMessage.messageId,
    { kind: 'fact', factId: forgottenId, revision: 1 }, forgottenText));
  yield* knowledge.recordDelivery(delivery(changedMessage.messageId, retainedSource, deliveryText, {
    providerThreadId: 'provider-thread', nativeThreadId: 'native-thread', budget: {
      capacity: 5000, occupancy: 100, requestSize: 300, headroom: 500, knowledgeAllowance: 1000,
      tokenCap: 300, byteCap: 1000, estimatedTokens: 90,
    },
  }));
  // The curation event belongs to another fact. Its rationale quotes the erased fact.
  yield* sql`INSERT INTO project_knowledge_fact_history
    (project_id, fact_id, revision, event, actor_json, sources_json, trust_after, created_at,
     reason, reviewed_fact_ids_json)
    VALUES (${alpha.projectId}, ${reviewedId}, 1, 'curated', '{"kind":"curator","retention":"restorable"}',
      '[]', 0.5, ${createdAt}, ${forgottenText}, ${JSON.stringify([reviewedId, forgottenId])}),
      (${alpha.projectId}, ${reviewedId}, 1, 'curated', '{"kind":"curator","retention":"restorable"}',
      '[]', 0.5, ${createdAt}, ${retainedReason}, ${JSON.stringify([reviewedId])})`;
  yield* mutate(forgottenId, 'forget-decision', 'forget', { expectedRevision: 1 });
  const search = yield* knowledge.search({
    projectId: alpha.projectId, requestId: 'search-deployment', query: 'deployment',
    limit: 10, includeSuperseded: true,
  }, alpha.threadId);
  assert.equal(search.facts.state, 'available');
  assert.deepEqual(search.facts.matches.map(({ fact }) => fact.id).sort(), [factId, replacementId, reviewedId]);
}

function* seedSummaries(sql: typeof SqlClient.SqlClient.Service, { leafPosition, condensedPosition }: Tree,
  toolSource: ToolSource | null) {
  const encodeSummary = Schema.encodeSync(Schema.fromJsonString(ConversationSummary));
  const summary = (scope: Thread, sources: Source[], position: string, scrubbed?: boolean) => {
    const keys = sources.map(sourceKey);
    const id = 'summary:' + hash(['v2', scope.threadId, ...sources.map((source, i) =>
      source.kind === 'summary' ? keys[i] : keys[i] + ':' + source.digest)].join('\n'));
    return {
      value: {
        id, ...scope, sources, statements: [{ text: summaryText, citations: keys }],
        modelSelection, createdAt, ...(scrubbed === undefined ? {} : { scrubbed }),
      },
      position,
    };
  };
  const firstRange = { ...retainedSource, range: { start: 0, end: 22, total: rawMessageText.length } };
  const secondRange = { ...retainedSource, range: { start: 22, end: rawMessageText.length, total: rawMessageText.length } };
  const first = summary(alpha, [firstRange, secondRange], leafPosition(retainedMessage.at, firstRange), false);
  const remaining = [changedMessage, ...laterMessages].map(entry => {
    const source = sourceOf(entry);
    return summary(alpha, [source], leafPosition(entry.at, source));
  });
  const tool = toolSource && summary(alpha, [toolSource], leafPosition(DateTime.formatIso(toolAt), toolSource));
  const leaves = tool ? [...remaining, tool] : remaining;
  const children = [first, ...leaves].map(({ value }) => ({
    kind: 'summary' as const, threadId: alpha.threadId, summaryId: value.id,
  }));
  const parent = summary(alpha, children, condensedPosition(first.position, 1));
  const betaSource = sourceOf(otherMessage);
  const other = summary(beta, [betaSource], leafPosition(otherMessage.at, betaSource));
  for (const { value, position } of [parent, ...leaves.toReversed(), other, first]) {
    yield* sql`INSERT INTO conversation_summaries
      (summary_id, project_id, thread_id, position, created_at, payload_json)
      VALUES (${value.id}, ${value.projectId}, ${value.threadId}, ${position}, ${value.createdAt}, ${encodeSummary(Schema.decodeUnknownSync(ConversationSummary)(value))})`;
  }
  return { parent, first, tool, changed: remaining[0]! };
}

const tables = [
  ['facts', 'project_knowledge_facts', 'id'],
  ['history', 'project_knowledge_fact_history', 'sequence'],
  ['commands', 'project_knowledge_commands', 'command_id'],
  ['deliveries', 'project_knowledge_deliveries', 'attempt_id, message_id'],
  ['views', 'project_knowledge_views', 'thread_id, fact_id'],
  ['summaries', 'conversation_summaries', 'summary_id'],
] as const;
const readForkRows = (projectId: string) => Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const entries = yield* Effect.forEach(tables, ([key, table, order]) =>
    sql.unsafe(`SELECT * FROM ${table} WHERE project_id = ? ORDER BY ${order}`, [projectId])
      .pipe(Effect.map(rows => [key, rows.map(row => ({ ...row }))])));
  return Object.fromEntries(entries) as ForkRows;
});
const omitText = ({ text, ...reference }: TextReference) => reference;
const expectedWire = (projectId: string, rows: ForkRows) => ({
  format: 't3-project-adoption-v1', environmentId, projectId, ...rows,
  deliveries: rows.deliveries.map(({ items_json, ...row }) => ({
    ...row, items_json: JSON.stringify((JSON.parse(items_json) as TextReference[]).map(omitText)),
  })),
  summaries: rows.summaries.map(({ payload_json, ...row }) => {
    const payload: { statements: TextReference[] } = JSON.parse(payload_json);
    return { ...row, payload_json: JSON.stringify({ ...payload, statements: payload.statements.map(omitText) }) };
  }),
});

function assertHistoricalRecords(rows: ForkRows) {
  const prior = rows.facts.find(row => row.id === factId)!;
  const replacement = rows.facts.find(row => row.id === replacementId)!;
  assert.deepEqual([prior.content, prior.revision, prior.superseded_by_id, prior.verdict],
    [editedFactText, 7, replacementId, null]);
  assert.deepEqual([replacement.content, replacement.revision, replacement.supersedes_id,
    replacement.verdict, replacement.verdict_by, JSON.parse(replacement.sources_json)],
    [replacementText, 2, factId, 'standing', 'person', [changedSource]]);
  assert.deepEqual(rows.history.filter(row => row.fact_id === factId)
    .map(({ event, revision, content, helpful }) => [event, revision, content, helpful]), [
    ['baseline', 3, originalFactText, null], ['edited', 4, editedFactText, null],
    ['feedback', 5, null, 1], ['feedback', 6, null, null], ['superseded', 7, null, null],
  ]);
  const tombstone = rows.facts.find(row => row.id === forgottenId)!;
  assert.deepEqual([tombstone.status, tombstone.content, tombstone.sources_json], ['forgotten', null, '[]']);
  assert.ok(tombstone.forgotten_at);
  assert.deepEqual(rows.history.filter(row => row.fact_id === forgottenId)
    .map(({ event, content, sources_json, reason }) => [event, content, sources_json, reason]),
  [['created', null, '[]', null], ['forgotten', null, '[]', null]]);
  assert.deepEqual(rows.history.filter(row => row.fact_id === reviewedId && row.event === 'curated')
    .map(row => [row.revision, row.reason, JSON.parse(row.reviewed_fact_ids_json)]),
    [[1, null, [reviewedId, forgottenId]], [1, retainedReason, [reviewedId]]]);
  const edit = rows.commands.find(row => row.command_id === 'edit-decision')!;
  const search = rows.commands.find(row => row.command_id === 'search-deployment')!;
  assert.deepEqual([edit.fact_id, edit.search_json, edit.created_at], [factId, null, null]);
  assert.match(edit.request_digest, /^[a-f0-9]{64}$/);
  assert.equal(search.fact_id, null);
  assert.ok(search.created_at);
  assert.deepEqual((JSON.parse(search.search_json!) as { ranking: { matches: { factId: string }[] } }).ranking.matches.map(({ factId }) => factId).sort(),
    [factId, replacementId, reviewedId]);
  assert.deepEqual(rows.views.map(({ thread_id, fact_id }) => [thread_id, fact_id]),
    [factId, replacementId, reviewedId].map(id => [alpha.threadId, id]));
  assert.deepEqual(rows.deliveries.map(row => [row.attempt_id, row.message_id, row.status]), [
    ['common-attempt', changedMessage.messageId, 'sent'], ['common-attempt', retainedMessage.messageId, 'sent'],
  ]);
  const [retained, erased] = rows.deliveries.map(row => (JSON.parse(row.items_json) as { text: string; contentRemoved?: boolean }[])[0]);
  assert.ok(retained && erased);
  assert.equal(retained.text, deliveryText);
  assert.equal(Object.hasOwn(retained, 'contentRemoved'), false);
  assert.deepEqual([erased.text, erased.contentRemoved], ['', true]);
}

test('converts a genuine withAdoptionSnapshot export for independent clean review', async t => {
  const { load, run, runSql, runMigrations, Storage, summaries } =
    await forkDatabase(t, { withWorktrees: false, withTool: true });
  await runSql(runMigrations());
  const [{ withAdoptionSnapshot }, { convertForkAdoption, convertForkRetraction, resolveForkCommand }, { reviewAdoption }] =
    await Promise.all([load<{ withAdoptionSnapshot<A>(consume: (wire: Snapshot) => Program<A>): Program<A> }>('project/adoption/withAdoptionSnapshot'),
      loadModule<{
        convertForkAdoption(input: string, attestation: object): Effect.Effect<Conversion, unknown>;
          resolveForkCommand(input: string, attestation: object, digest: string, command: object):
            Effect.Effect<{ kind?: string; owner?: string; factId?: string; request?: string }, unknown>;
          convertForkRetraction(input: object): Effect.Effect<{ json: string; review: unknown }, unknown>;
      }>(join(configuredPath('TD_ADOPTION_CURRENT'), 'src/adoption/fromFork.ts')),
      loadModule<{ reviewAdoption(json: string): Effect.Effect<unknown, unknown> }>(
        join(configuredPath('TD_ADOPTION_CURRENT'), 'src/adoption/store.ts'),
      ),
    ]);
  const source = { environmentId, projectId: alpha.projectId };
  const target = { ...source, environmentId: 'isolated-clean-host' };
  const commandId = 'export-snapshot-command';
  const taskId = 'export-snapshot-task';
  const beforeExport = await runSql(readForkRows(alpha.projectId));

  const snapshot = await run(withAdoptionSnapshot(wire => Effect.succeed(wire)).pipe(
    Effect.provideService(Storage.ProjectStorageTask, {
      projectId: alpha.projectId, taskId, commandId, isCurrent: Effect.succeed(true),
    }),
    Effect.provideService(FeatureServiceInvocation, {
      scope: { type: 'project', ...source } as typeof FeatureServiceInvocation.Service.scope, principal: { taskId, commandId }, pluginId, consumerPluginId: pluginId,
    }),
  ));
  const rows = await runSql(readForkRows(alpha.projectId));
  assert.deepEqual(rows, beforeExport);
  const input = JSON.stringify(snapshot);
  const counts = Object.fromEntries(tables.map(([table]) => [table, rows[table].length])) as CountRows;
  const { json, review, loss, mutationReceipts } = await Effect.runPromise(convertForkAdoption(input, {
    source, target, revision: 23, counts, sha256: hash(input),
  }));
  const { payload }: { payload: CleanPayload } = JSON.parse(json);
  assert.deepEqual(review, await Effect.runPromise(reviewAdoption(json)));
  assert.deepEqual(review.counts, { facts: 4, summaries: 6 });
  assert.deepEqual(review.fork, { counts, sourceSha256: hash(input) });
  assert.deepEqual(payload.facts.find(fact => fact.id === forgottenId),
    { id: forgottenId, revision: 2, status: 'forgotten' });
  const first = payload.summaries.find(row => row.id === summaries.first.value.id)!;
  const parent = payload.summaries.find(row => row.id === summaries.parent.value.id);
  assert.equal(first.position, summaries.first.position);
  assert.deepEqual(first.sources, summaries.first.value.sources.map(ref => ({ ...ref, projectId: alpha.projectId })));
  assert.ok(parent && payload.summaries.indexOf(first) < payload.summaries.indexOf(parent));
  assert.equal(parent.position, summaries.parent.position);
  assert.deepEqual(parent.sources, summaries.parent.value.sources.map(source => ({ kind: source.kind, summaryId: source.kind === 'summary' ? source.summaryId : undefined })));
  const tool = payload.summaries.find(row => row.id === summaries.tool!.value.id)!;
  assert.equal(tool.position, summaries.tool!.position);
  assert.deepEqual(tool.sources, summaries.tool!.value.sources.map(ref => ({ ...ref, projectId: alpha.projectId })));
  assert.deepEqual(tool.citations, summaries.tool!.value.statements.map(({ citations }) => citations));
  assert.deepEqual(mutationReceipts, snapshot.commands.filter(row => row.search_json === null)
    .map(row => ({ commandId: row.command_id, factId: row.fact_id, requestDigest: row.request_digest })));
  assert.equal(Object.hasOwn(payload.fork, 'receipts'), false);
  assert.deepEqual(loss.omittedRows, { mutationAndOtherCommands: counts.commands - 1,
    searchReceipts: 1, deliveries: 2, views: 3 });
  assert.deepEqual(payload.fork.facts.filter(row => row.supersedes || row.supersededBy)
    .map(row => [row.factId, row.supersedes, row.supersededBy]),
  [[factId, null, replacementId], [replacementId, factId, null]]);
  assert.deepEqual(payload.fork.facts.filter(row => row.verdict).map(row => [row.factId, row.verdict!.value]),
    [[replacementId, 'standing']]);
  assert.deepEqual(payload.fork.history.filter(row => row.event === 'feedback')
    .map(row => [row.factId, row.revision, row.helpful]), [[factId, 5, true], [factId, 6, null]]);
  assert.deepEqual(payload.fork.history.filter(row => row.factId === forgottenId)
    .map(row => [row.revision, row.content, row.sources]), [[1, null, []], [2, null, []]]);
  assert.doesNotMatch(json + JSON.stringify(loss), /RAW-MESSAGE|CHANGED-SOURCE|OTHER-PROJECT|DELIVERY-EXCERPT|SUMMARY-PROSE|ERASED-FACT|SYNTHETIC-TOOL-OUTPUT/);
  // The fork's forget keeps the erased text's digest. The clean snapshot does not.
  const erasedDigests = rows.history.filter(row => row.fact_id === forgottenId && row.content_digest !== null);
  assert.deepEqual(erasedDigests.map(row => row.content_digest), [hash(forgottenText)]);
  assert.equal(loss.scrubbedContentDigests, erasedDigests.length);
  assert.deepEqual(payload.fork.history.filter(row => row.factId === forgottenId).map(row => row.contentDigest), [null, null]);
  assert.equal((json + JSON.stringify(loss)).includes(hash(forgottenText)), false);

  // Every captured command stays with the prior store, including those of the forgotten fact.
  const attestation = { source, target, revision: 23, counts, sha256: hash(input) };
  for (const { commandId, factId: owner, requestDigest } of mutationReceipts) {
    const resolved = await Effect.runPromise(resolveForkCommand(input, attestation, review.digest, { commandId, requestDigest }));
    assert.deepEqual([resolved.owner, resolved.factId, resolved.request], ['predecessor', owner, 'same']);
  }
  assert.equal((await Effect.runPromise(resolveForkCommand(input, attestation, review.digest,
    { commandId: 'search-deployment', requestDigest: hash('any') }))).kind, 'search');
  // Export, conversion and command routing leave the prior store unchanged.
  assert.deepEqual(await runSql(readForkRows(alpha.projectId)), rows);

  const retraction = await Effect.runPromise(convertForkRetraction({ source, target, previousRevision: 23, revision: 24 }));
  const retractionWire: { payload: unknown } = JSON.parse(retraction.json);
  assert.deepEqual(retractionWire.payload, { type: 'retraction', previousRevision: 23 });
  assert.deepEqual(retraction.review, await Effect.runPromise(reviewAdoption(retraction.json)));
  if (process.env.TD_ADOPTION_CAPTURE) {
    await writeFile(process.env.TD_ADOPTION_CAPTURE, JSON.stringify({
      input, source, counts, sourceSha256: hash(input), revision: 23,
      messages: [retainedMessage, changedMessage, ...laterMessages], commandItem,
      summaryId: summaries.parent.value.id,
    }), { mode: 0o600, flag: 'wx' });
  }
});

test('adopts the fork SQLite snapshot atomically and reopens it with the original project identities', async t => {
  const { load, run, runSql, runMigrations, migrationManifest, Knowledge, Storage, Summaries, summaries, checkouts } =
    await forkDatabase(t);
  const [{ exportAdoption }, { withAdoptionSnapshot }, { reviewAdoption, adoptProject, readAdoption, adoptionCollection }] = await Promise.all([
    load<{ exportAdoption(project: Project): Program<Snapshot> }>('project/adoption/export'), load<{ withAdoptionSnapshot<A>(consume: (wire: Snapshot) => Program<A>): Program<A> }>('project/adoption/withAdoptionSnapshot'), import('./adoption/store.ts'),
  ]);
  const exportProject = (projectId: string) => runSql(exportAdoption({ environmentId, projectId }));
  await assert.rejects(exportProject(alpha.projectId), { reason: 'unsupported_ledger' });
  const beforeUpgrade = await runSql(readForkRows(alpha.projectId));
  assertHistoricalRecords(beforeUpgrade);
  assert.deepEqual(await runSql(runMigrations()), migrationManifest.filter(([id]) => id > 159));
  assert.deepEqual(await runSql(runMigrations()), []);
  assert.deepEqual(await runSql(readForkRows(alpha.projectId)), beforeUpgrade);
  await assert.rejects(exportProject('unknown-project'), { reason: 'missing_project' });

  const withSql = <A>(statement: (sql: typeof SqlClient.SqlClient.Service) => Program<A>) => runSql(Effect.gen(function* () {
    yield* statement(yield* SqlClient.SqlClient);
  }));
  await withSql(sql => sql`INSERT INTO project_knowledge_views (project_id, thread_id, fact_id)
    VALUES (${alpha.projectId}, ${beta.threadId}, ${factId})`);
  await assert.rejects(exportProject(alpha.projectId), { reason: 'reference_mismatch' });
  await withSql(sql => sql`DELETE FROM project_knowledge_views
    WHERE project_id = ${alpha.projectId} AND thread_id = ${beta.threadId} AND fact_id = ${factId}`);
  const reasonAt = (reason: string | null) => withSql(sql => sql`UPDATE project_knowledge_fact_history SET reason = ${reason}
    WHERE project_id = ${alpha.projectId} AND fact_id = ${reviewedId} AND event = 'curated'
      AND reviewed_fact_ids_json = ${JSON.stringify([reviewedId, forgottenId])}`);
  await reasonAt(forgottenText);
  await assert.rejects(exportProject(alpha.projectId), { reason: 'forgotten_content' });
  await reasonAt(null);

  const snapshot = await exportProject(alpha.projectId);
  const otherSnapshot = await exportProject(beta.projectId);
  assert.deepEqual(snapshot, expectedWire(alpha.projectId, beforeUpgrade));
  assert.deepEqual(otherSnapshot, expectedWire(beta.projectId, await runSql(readForkRows(beta.projectId))));
  assert.deepEqual(otherSnapshot.facts.map(row => row.id), [betaFactId]);
  assert.equal(otherSnapshot.facts[0]!.content, replacementText);
  assert.deepEqual(await exportProject(alpha.projectId), snapshot);
  assert.doesNotMatch(JSON.stringify(snapshot), /RAW-MESSAGE|CHANGED-SOURCE|OTHER-PROJECT|DELIVERY-EXCERPT|SUMMARY-PROSE|ERASED-FACT/);

  const collectionId = adoptionCollection.declaration.localId;
  type InvocationOptions = { taskId?: string; isCurrent?: Program<boolean>; threadId?: string; consumerPluginId?: string };
  const inProject = <A>(projectId: string, program: (binding: StorageBinding) => Program<A>, options: InvocationOptions = {}) => run(Effect.gen(function* () {
    const store = yield* Storage.FeatureProjectStorageStore;
    const binding = store.bind({ pluginId, environmentId, collections: [adoptionCollection], isCurrent: () => true });
    const { taskId = 'adoption-task', isCurrent = Effect.succeed(true) } = options;
    const commandId = taskId + '-command';
    return yield* program(binding).pipe(
      Effect.provideService(FeatureProjectStorage, binding.reader),
      Effect.provideService(FeatureProjectStorageWriter, binding.writer),
      Effect.provideService(Storage.ProjectStorageTask, { projectId, taskId, commandId, isCurrent }),
      Effect.provideService(FeatureServiceInvocation, {
        scope: (options.threadId
          ? { type: 'thread', environmentId, projectId, threadId: options.threadId }
          : { type: 'project', environmentId, projectId }) as typeof FeatureServiceInvocation.Service.scope,
        principal: { taskId, commandId },
        pluginId, consumerPluginId: options.consumerPluginId ?? pluginId,
      }),
    );
  }));
  const invoke = <A>(projectId: string, consume: (wire: Snapshot) => Program<A>, options?: InvocationOptions) =>
    inProject(projectId, () => withAdoptionSnapshot(consume), options);
  const read = (projectId: string) => invoke(projectId, readAdoption);
  const install = (projectId: string, digest: string, options?: InvocationOptions) =>
    invoke(projectId, wire => adoptProject(wire, digest), options);
  await assert.rejects(invoke(alpha.projectId, reviewAdoption, { consumerPluginId: 'foreign' }),
    { reason: 'read-only' });
  const review = await invoke(alpha.projectId, reviewAdoption, { threadId: alpha.threadId });
  assert.deepEqual(review.counts, Object.fromEntries(tables.map(([table]) => [table, beforeUpgrade[table].length])));
  assert.match(review.digest, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(review), /Deployment|RAW-MESSAGE/);
  const betaReview = await invoke(beta.projectId, reviewAdoption);
  await assert.rejects(install(beta.projectId, review.digest), { reason: 'review-changed' });
  const update = (count: number) => withSql(sql => sql`UPDATE project_knowledge_facts
    SET retrieval_count = ${count} WHERE id = ${replacementId}`);
  const priorCount = snapshot.facts.find(row => row.id === replacementId)!.retrieval_count;
  await update(priorCount + 1);
  await assert.rejects(install(alpha.projectId, review.digest), { reason: 'review-changed' });
  await update(priorCount);

  let published = false;
  await assert.rejects(invoke(alpha.projectId, wire => adoptProject(wire, review.digest).pipe(
    Effect.tap(() => Effect.sync(() => { published = true; })),
  ), { isCurrent: Effect.sync(() => !published) }), { reason: 'stale' });
  assert.ok(published);
  const empty = await inProject(alpha.projectId, ({ reader }) => reader.list(collectionId, {}));
  assert.equal(empty.revision, 0);
  assert.deepEqual(empty.records, []);
  assert.equal(await read(alpha.projectId), null);

  assert.deepEqual(await install(alpha.projectId, review.digest, { threadId: alpha.threadId }), { revision: 1, replayed: false });
  // Each run builds and closes a new SQL layer connected to the same file.
  checkouts!.retire();
  const reopened = await invoke(main.projectId, readAdoption, { threadId: main.threadId });
  assert.deepEqual(reopened, snapshot);
  assert.equal(await read(beta.projectId), null);
  assert.deepEqual(await install(alpha.projectId, review.digest, { taskId: 'reopened-task' }),
    { revision: 1, replayed: true });
  await update(priorCount + 1);
  const changedReview = await invoke(alpha.projectId, reviewAdoption);
  await assert.rejects(install(alpha.projectId, changedReview.digest), { reason: 'different-snapshot' });
  await update(priorCount);
  assert.deepEqual(await install(beta.projectId, betaReview.digest), { revision: 1, replayed: false });
  assert.deepEqual(await read(beta.projectId), otherSnapshot);
  assert.deepEqual(await read(alpha.projectId), snapshot);
  assert.deepEqual(await runSql(readForkRows(alpha.projectId)), beforeUpgrade);

  const { sources: retainedRanges }: { sources: { range: { start: number; end: number } }[] } =
    JSON.parse(reopened!.summaries.find(row => row.summary_id === summaries.first.value.id)!.payload_json);
  const storedParent = reopened!.summaries.find(row => row.summary_id === summaries.parent.value.id)!;
  const storedParentWire: { sources: unknown } = JSON.parse(storedParent.payload_json);
  assert.deepEqual(storedParentWire.sources, summaries.parent.value.sources);
  assert.equal(storedParent.position, summaries.parent.position);

  await run(Effect.gen(function* () {
    const knowledge = yield* Knowledge.ProjectKnowledge;
    const service = yield* Summaries.ConversationSummaries;
    const retained = yield* knowledge.readSource({ projectId: alpha.projectId, ...retainedSource });
    assert.equal(retained.text, rawMessageText);
    const child = yield* service.expand({ ...alpha, summaryId: summaries.first.value.id });
    assert.equal(child.summary.state, 'available');
    assert.deepEqual(child.sources.map(({ ref, result }) => [ref, result.text]),
      retainedRanges.map(ref => [ref, rawMessageText.slice(ref.range.start, ref.range.end)]));

  }));
  const removedAt = '2026-12-11T00:00:00.000Z';
  await withSql(sql => sql`UPDATE orchestration_v2_projection_threads
    SET deleted_at = ${removedAt}, payload_json = json_set(payload_json, '$.deletedAt', ${removedAt})
    WHERE thread_id = ${alpha.threadId}`);
  assert.deepEqual(await invoke(main.projectId, readAdoption, { threadId: main.threadId }), snapshot);
  await run(Effect.gen(function* () {
    const knowledge = yield* Knowledge.ProjectKnowledge;
    assert.deepEqual(yield* knowledge.readSource({ projectId: alpha.projectId, ...retainedSource }),
      { state: 'unavailable', reason: 'deleted' });
  }));
  await withSql(sql => sql`UPDATE orchestration_v2_projection_threads
    SET deleted_at = NULL, payload_json = json_set(payload_json, '$.deletedAt', NULL)
    WHERE thread_id = ${alpha.threadId}`);
  await run(Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const knowledge = yield* Knowledge.ProjectKnowledge;
    const service = yield* Summaries.ConversationSummaries;
    const redacted = '[redacted in T3]';
    yield* sql`UPDATE orchestration_v2_projection_messages
      SET payload_json = json_set(payload_json, '$.text', ${redacted}), search_text = ${redacted}
      WHERE message_id = ${changedMessage.messageId}`;
    const changed = reopened!.facts.find(row => row.id === replacementId)!;
    assert.deepEqual(yield* knowledge.readSource({ projectId: alpha.projectId, ...(JSON.parse(changed.sources_json) as MessageSource[])[0] }),
      { state: 'unavailable', reason: 'changed' });
    const stale = yield* service.expand({ ...alpha, summaryId: summaries.changed.value.id });
    assert.equal(stale.summary.state, 'stale');
    assert.deepEqual(stale.sources.map(({ result }) => result), [{ state: 'unavailable', reason: 'changed' }]);
  }));
  const afterRedaction = await exportProject(alpha.projectId);
  const scrubbed: { scrubbed: boolean; sources: unknown; statements: unknown } = JSON.parse(afterRedaction.summaries.find(row => row.summary_id === summaries.changed.value.id)!.payload_json);
  assert.equal(scrubbed.scrubbed, true);
  assert.deepEqual(scrubbed.sources, summaries.changed.value.sources);
  assert.deepEqual(scrubbed.statements, [{ citations: [sourceKey(changedSource)] }]);
  await assert.rejects(read(alpha.projectId), { reason: 'different-snapshot' });
  assert.deepEqual(await read(beta.projectId), otherSnapshot);

  await run(Effect.gen(function* () {
    const knowledge = yield* Knowledge.ProjectKnowledge;
    yield* knowledge.mutate({ projectId: beta.projectId, factId: betaFactId, action: 'forget',
      expectedRevision: 1, commandId: 'forget-after-adoption' }, { kind: 'user' });
  }));
  const forgotten = await exportProject(beta.projectId);
  assert.equal(forgotten.facts[0]!.content, null);
  assert.equal(forgotten.history.every(row => row.content === null && row.sources_json === '[]'), true);
  await assert.rejects(read(beta.projectId), { reason: 'different-snapshot' });
  await assert.rejects(install(beta.projectId, betaReview.digest), { reason: 'review-changed' });
});
