import assert from 'node:assert/strict';
import { appendFile } from 'node:fs/promises';
import { rs } from '@rstest/core';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import * as SecureRandom from 'effect/crypto/SecureRandom';
import type { readPages } from '../../src/readPages.ts';
import { squadForProject, threadKey } from '../../src/projection.ts';
import { currentFixtureHost, serverImports } from '../fixtureHost.mjs';
import { installedTest } from '../installedRestart.mjs';

const test = installedTest(import.meta.filename);

// Recorded provider transcripts replayed by T3's own adapters. No live provider is contacted.
const recorded = [
  ['claude_compact_after_peer_turn', 'claudeAgent', 'Claude'],
  ['claude_compact_after_peer_turn_no_echo', 'claudeAgent', 'Claude'],
  ['claude_compact_after_resume_wake', 'claudeAgent', 'Claude'],
  ['kiro_compaction', 'kiro', 'Kiro'],
  ['opencode2_compaction', 'opencode', 'OpenCode2'],
  ['pi_compaction', 'pi', 'Pi'],
] as const;
const withheld = 'The latest compaction status could not be established.';
const t3 = process.env.T3_ROOT;
const iso = (value: string | DateTime.DateTime) => typeof value === 'string' ? value : DateTime.formatIso(value);

const Item = Schema.Struct({
  id: Schema.String, type: Schema.String, status: Schema.String,
  updatedAt: Schema.Union([Schema.String, Schema.DateTimeUtc]),
  completedAt: Schema.Unknown,
  summary: Schema.optionalKey(Schema.Unknown), text: Schema.optionalKey(Schema.Unknown),
});
const IdentifiedRows = Schema.Array(Schema.Struct({ id: Schema.String }));
const Projection = Schema.Struct({
  thread: Schema.Struct({ projectId: Schema.String, providerInstanceId: Schema.String }),
  turnItems: Schema.Array(Item),
  nodes: Schema.optionalKey(IdentifiedRows), messages: Schema.optionalKey(IdentifiedRows),
  subagents: Schema.optionalKey(IdentifiedRows), runtimeRequests: Schema.optionalKey(IdentifiedRows),
  providerThreads: Schema.optionalKey(IdentifiedRows),
});
const isReplay = Schema.is(Schema.Struct({
  projections: Schema.ReadonlyMap(Schema.String, Projection),
  domainEvents: Schema.Array(Schema.Unknown),
}));
type Item = typeof Item.Type;

async function replay(fixtureName: string, driverName: string, adapter: string) {
  const { load, testkit } = serverImports();
  const { findReplayFixture, runReplayFixture } = await testkit('ProviderReplayFixtures');
  const kit = await load(`orchestration-v2/Adapters/${adapter}Adapter.testkit`);
  const harness = kit[adapter + 'OrchestratorReplayHarness'];
  const fixture = findReplayFixture(fixtureName);
  const metadata: unknown = fixture;
  assert.ok(Schema.is(Schema.Struct({
    providers: Schema.Array(Schema.Struct({ driver: Schema.String })),
    buildInput: Schema.Unknown,
  }))(metadata));
  const driver = metadata.providers.find(provider => provider.driver === driverName);
  assert.ok(driver, `${fixtureName}/${driverName} is not a recorded fixture`);
  const run: Effect.Effect<unknown, unknown, SecureRandom.SecureRandom> = runReplayFixture({
    fixtureName, buildInput: metadata.buildInput, driver, harness,
  });
  const report = await Effect.runPromise(run.pipe(Effect.provide(SecureRandom.layerWebCrypto)));
  assert.ok(isReplay(report));
  return report;
}

// The status T3's canonical rows support: the newest observation, unless simultaneous rows disagree.
function expectedStatus(items: readonly Item[]) {
  let latest;
  let tie = false;
  for (const item of items) {
    const at = iso(item.updatedAt);
    if (!latest || Date.parse(at) > Date.parse(latest.updatedAt)) {
      latest = { status: item.status, updatedAt: at };
      tie = false;
    } else if (Date.parse(at) === Date.parse(latest.updatedAt) && item.status !== latest.status) tie = true;
  }
  return tie ? undefined : latest;
}

// Provider summaries stay in T3. Short generic labels would also match ordinary roster text.
const privateText = (items: readonly Item[]) => items.flatMap(item => [item.summary, item.text])
  .filter((text): text is string => typeof text === 'string' && text.trim().length >= 8);

type CompleteRoster = Extract<Awaited<ReturnType<typeof readPages>>, { status: 'complete' }>;

function rosterUntil(
  host: Awaited<ReturnType<typeof currentFixtureHost>>,
  predicate: (outcome: CompleteRoster) => boolean,
  description: string,
) {
  return Effect.gen(function* () {
    const read = Effect.runPromiseWith(yield* Effect.context<Effect.Services<ReturnType<typeof host.readRoster>>>());
    return yield* Effect.promise(async signal => {
      const result = await rs.waitFor(async () => {
        let outcome: Awaited<ReturnType<typeof readPages>>;
        let matches: boolean;
        try {
          ({ outcome } = await read(host.readRoster(), { signal }));
          matches = outcome.status === 'complete' && predicate(outcome);
        } catch (error) {
          return { ok: false as const, error };
        }
        assert.ok(outcome.status === 'complete' && matches,
          `Roster never showed ${description}: ${JSON.stringify(outcome).slice(0, 2000)}`);
        return { ok: true as const, outcome };
      }, { timeout: 30_000, interval: 50 });
      if (!result.ok) throw result.error;
      return result.outcome;
    });
  });
}

for (const [fixtureName, driverName, adapter] of recorded) {
  test(`${fixtureName}/${driverName} reaches the project worker only as canonical compaction status`,
    { skip: !t3, timeout: 180_000 }, async t => {
      const { projections, domainEvents } = await replay(fixtureName, driverName, adapter);
      const rows = [...projections].map(([threadId, projection]) => ({
        threadId, projection, compactions: projection.turnItems.filter(item => item.type === 'compaction'),
      }));
      // A fixture whose provider never reported a compaction must leave the status blank.
      const owner = rows.find(row => row.compactions.length > 0) ?? rows[0];
      assert.ok(owner);
      const { threadId, projection, compactions } = owner;
      const { projectId } = projection.thread;
      const expected = expectedStatus(compactions);
      const secrets = rows.flatMap(row => privateText(row.projection.turnItems.filter(item => item.type === 'compaction')));
      const ids = rows.flatMap(row => (['turnItems', 'nodes', 'messages', 'subagents', 'runtimeRequests', 'providerThreads'] as const)
        .flatMap(kind => (row.projection[kind] ?? []).map(record => record.id.length)));
      const longest = Math.max(...ids);
      const host = await currentFixtureHost(t, projectId);
      const sink = (events: readonly unknown[]) => Effect.gen(function* () {
        const service = yield* host.Sink.EventSinkV2;
        assert.ok(service && typeof service.write === 'function');
        const operation: Effect.Effect<unknown, unknown, unknown> = service.write({ events });
        return yield* operation;
      });
      const scope = { environmentId: host.environmentId, projectId, threadId };
      const findThread = (outcome: CompleteRoster) => outcome.threads?.find(row => row.threadId === threadId);
      const matches = (outcome: CompleteRoster) => {
        const row = findThread(outcome);
        if (!row) return false;
        if (!row.compaction) return expected === undefined;
        const { provider, ...status } = row.compaction;
        if (provider !== undefined) assert.equal(provider, projection.thread.providerInstanceId);
        return JSON.stringify(status) === JSON.stringify(expected);
      };
      const assertPrivate = (value: unknown) => {
        const json = JSON.stringify(value);
        for (const secret of secrets) assert.ok(!json.includes(secret), 'Derived records copied provider compaction text');
      };

      const evidence = await host.run(Effect.gen(function* () {
        const [active] = (yield* host.Runtime.FeatureRuntime).catalog;
        assert.ok(active?.available);
        yield* host.createProject;
        yield* sink(domainEvents);
        const listed = yield* rosterUntil(host, matches, `${JSON.stringify(expected)} for ${threadId}`);
        const row = findThread(listed);
        assert.ok(row);
        assertPrivate(listed);
        const squad = squadForProject(projectId, listed.threads, listed.truncated);
        const actor = squad.actors.find(entry => entry.id === threadKey(threadId));
        // Provider identity comes from the canonical thread, never from the transcript.
        assert.equal(actor?.provider, projection.thread.providerInstanceId);
        // An empty compaction page is neither a gap nor a status. A completed /compact run alone proves nothing.
        assert.equal(row.gaps.includes(withheld), compactions.length > 0 && expected === undefined);
        assert.ok(!row.gaps.includes('Compaction status is unavailable from this host.'));

        // Canonical query metadata is the only compaction input the worker receives.
        const bound = (yield* host.Evidence.FeatureEvidenceHost).bind({ scope, version: '3', isCurrent: Effect.succeed(true) });
        const { revision } = yield* bound.readWorkspace;
        const page: unknown = yield* bound.query({ kind: 'turn-item', turnItemFilter: 'compactions', revision, limit: 100 });
        assert.ok(Schema.is(Schema.Struct({
          items: Schema.Array(Schema.Struct({
            id: Schema.String, turnItemStatus: Schema.String, turnItemUpdatedAt: Schema.String,
          })),
        }))(page));
        assert.deepEqual(page.items.map(item => [item.id, item.turnItemStatus, item.turnItemUpdatedAt]),
          [...compactions].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
            .map(item => [item.id, item.status, iso(item.updatedAt)]));
        assertPrivate(page);

        // Archive removes the thread from the derived roster; it is not kept as a history archive.
        const source = yield* (yield* host.Projection.ProjectionStoreV2).getThread(threadId);
        const at = DateTime.makeUnsafe(Date.parse(row.compaction?.updatedAt ?? '2026-12-01T00:00:00Z') + 60_000);
        const write = (event: object) => sink([event]);
        yield* write({ id: 'feed-archive', type: 'thread.archived', threadId, occurredAt: at, payload: { ...source, archivedAt: at } });
        const archived = yield* rosterUntil(host, outcome => findThread(outcome) === undefined, 'the archived thread removed');
        yield* write({ id: 'feed-restore', type: 'thread.unarchived', threadId, occurredAt: at, payload: source });
        const restored = yield* rosterUntil(host, matches, 'the restored thread with its canonical status');
        assertPrivate(restored);

        // More rows than one page cannot establish the latest status. The status is withheld with a gap.
        const template = compactions.at(-1);
        if (template === undefined) {
          yield* write({ id: 'feed-delete', type: 'thread.deleted', threadId, occurredAt: at, payload: { ...source, deletedAt: at } });
          yield* rosterUntil(host, outcome => findThread(outcome) === undefined, 'the deleted thread removed');
          return {
            fixture: `${fixtureName}/${driverName}`, provider: projection.thread.providerInstanceId, longestId: longest,
            compactionItems: [], roster: row.compaction ?? null, gaps: row.gaps,
            archivedRemoved: findThread(archived) === undefined, overflowGap: null, privateTextChecked: 0,
          };
        }
        const overflow = Array.from({ length: 101 }, (_, index) => {
          const updatedAt = DateTime.makeUnsafe(DateTime.toEpochMillis(at) + 1000 + index);
          return { id: `feed-overflow-${index}`, type: 'turn-item.updated', threadId, occurredAt: updatedAt,
            payload: { ...template, id: `${template.id}-overflow-${String(index).padStart(3, '0')}`, updatedAt,
              completedAt: template.completedAt === null ? null : updatedAt } };
        });
        yield* sink(overflow);
        const over = yield* rosterUntil(host, outcome => {
          const thread = findThread(outcome);
          return thread !== undefined && thread.compaction === undefined && thread.gaps.includes(withheld);
        }, 'the withheld status after 101 compaction rows');
        const overSquad = squadForProject(projectId, over.threads, over.truncated);
        assert.equal(overSquad.coverage.actors, 'partial');
        assert.ok(overSquad.coverage.reasons.includes(withheld));
        assertPrivate(over);

        yield* write({ id: 'feed-delete', type: 'thread.deleted', threadId, occurredAt: at, payload: { ...source, deletedAt: at } });
        yield* rosterUntil(host, outcome => findThread(outcome) === undefined, 'the deleted thread removed');
        return {
          fixture: `${fixtureName}/${driverName}`, provider: projection.thread.providerInstanceId, longestId: longest,
          compactionItems: compactions.map(item => [item.status, iso(item.updatedAt)]),
          roster: row.compaction ?? null, gaps: row.gaps, archivedRemoved: findThread(archived) === undefined,
          overflowGap: true, privateTextChecked: secrets.length,
        };
      }));
      console.log(JSON.stringify(evidence));
      if (process.env.TD_FEED_COVERAGE_OUT)
        await appendFile(process.env.TD_FEED_COVERAGE_OUT, JSON.stringify(evidence) + '\n');
    });
}
