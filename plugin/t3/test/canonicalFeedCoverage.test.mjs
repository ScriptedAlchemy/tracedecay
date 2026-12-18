import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import * as SecureRandom from 'effect/crypto/SecureRandom';
import { squadForProject, threadKey } from '../src/projection.ts';
import { currentFixtureHost, serverImports } from './fixtureHost.mjs';

// Recorded provider transcripts replayed by T3's own adapters. No live provider is contacted.
const recorded = [
  ['claude_compact_after_peer_turn', 'claudeAgent', 'ClaudeAdapterV2', 'ClaudeOrchestratorReplayHarness'],
  ['claude_compact_after_peer_turn_no_echo', 'claudeAgent', 'ClaudeAdapterV2', 'ClaudeOrchestratorReplayHarness'],
  ['claude_compact_after_resume_wake', 'claudeAgent', 'ClaudeAdapterV2', 'ClaudeOrchestratorReplayHarness'],
  ['kiro_compaction', 'kiro', 'KiroAdapterV2', 'KiroOrchestratorReplayHarness'],
  ['opencode2_compaction', 'opencode', 'OpenCode2AdapterV2', 'OpenCode2OrchestratorReplayHarness'],
  ['pi_compaction', 'pi', 'PiAdapterV2', 'PiOrchestratorReplayHarness'],
];
const withheld = 'The latest compaction status could not be established.';
const t3 = process.env.T3_ROOT;
// The host contract bounds every evidence identifier. Detect the bound instead of assuming a host revision.
const hostIdentifierLimit = t3 ? await (async () => {
  const { FeatureEvidencePage } = await import(pathToFileURL(resolve(t3, 'packages/plugin-api/src/featureEvidence.ts')));
  const accepts = length => Schema.is(FeatureEvidencePage)({ revision: 'r', watermark: 0, nextCursor: null,
    completeness: 'complete', items: [{ id: 'x'.repeat(length), runId: null, characters: 0 }] });
  let limit = 0;
  for (const length of [512, 1024, 2048, 4096]) if (accepts(length)) limit = length;
  return limit;
})() : 0;
const iso = value => typeof value === 'string' ? value : DateTime.formatIso(value);
const results = [];

async function replay(fixtureName, driverName, adapter, harnessName) {
  const { load } = serverImports();
  const { findReplayFixture, runReplayFixture } = await load('orchestration-v2/testkit/ProviderReplayFixtures');
  const harness = (await load(`orchestration-v2/Adapters/${adapter}.testkit`))[harnessName];
  const fixture = findReplayFixture(fixtureName);
  const driver = fixture?.providers.find(provider => provider.driver === driverName);
  assert.ok(driver, `${fixtureName}/${driverName} is not a recorded fixture`);
  return Effect.runPromise(runReplayFixture({ fixtureName, buildInput: fixture.buildInput, driver, harness })
    .pipe(Effect.provide(SecureRandom.layerWebCrypto)));
}

// The status T3's canonical rows support: the newest observation, unless simultaneous rows disagree.
function expectedStatus(items) {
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
const privateText = items => items.flatMap(item => [item.summary, item.text])
  .filter(text => typeof text === 'string' && text.trim().length >= 8);

function rosterUntil(host, predicate, describe) {
  return Effect.gen(function* () {
    const deadline = performance.now() + 30_000;
    let last;
    while (true) {
      const { outcome } = yield* host.readRoster();
      last = outcome;
      if (outcome.status === 'complete' && predicate(outcome)) return outcome;
      if (performance.now() > deadline)
        assert.fail(`Roster never showed ${describe}: ${JSON.stringify(last).slice(0, 2000)}`);
      yield* Effect.sleep('50 millis');
    }
  });
}

for (const [fixtureName, driverName, adapter, harnessName] of recorded) {
  test(`${fixtureName}/${driverName} reaches the project worker only as canonical compaction status`,
    { skip: !t3, timeout: 180_000 }, async t => {
      const { projections, domainEvents } = await replay(fixtureName, driverName, adapter, harnessName);
      const rows = [...projections].map(([threadId, projection]) => ({
        threadId, projection, compactions: projection.turnItems.filter(item => item.type === 'compaction'),
      }));
      // A fixture whose provider never reported a compaction must leave the status blank.
      const owner = rows.find(row => row.compactions.length > 0) ?? rows[0];
      const { threadId, projection, compactions } = owner;
      const { projectId } = projection.thread;
      const expected = expectedStatus(compactions);
      const secrets = rows.flatMap(row => privateText(row.projection.turnItems.filter(item => item.type === 'compaction')));
      const ids = rows.flatMap(row => ['turnItems', 'nodes', 'messages', 'subagents', 'runtimeRequests', 'providerThreads']
        .flatMap(kind => (row.projection[kind] ?? []).map(record => record.id.length)));
      const longest = Math.max(...ids);
      if (longest > hostIdentifierLimit) {
        t.todo(`T3 public evidence limits identifiers to ${hostIdentifierLimit} characters; this thread has ${longest}`);
      }

      const host = await currentFixtureHost(t, projectId);
      const sink = Effect.flatMap(host.Sink.EventSinkV2, sink => sink.write({ events: domainEvents }));
      const scope = { environmentId: host.environmentId, projectId, threadId };
      const findThread = outcome => outcome.threads?.find(row => row.threadId === threadId);
      const matches = outcome => {
        const row = findThread(outcome);
        return row !== undefined && JSON.stringify(row.compaction) === JSON.stringify(expected);
      };
      const assertPrivate = value => {
        const json = JSON.stringify(value);
        for (const secret of secrets) assert.ok(!json.includes(secret), 'Derived records copied provider compaction text');
      };

      const evidence = await host.run(Effect.gen(function* () {
        const [active] = (yield* host.Runtime.FeatureRuntime).catalog;
        assert.ok(active?.available);
        yield* host.createProject;
        yield* sink;
        const listed = yield* rosterUntil(host, matches, `${JSON.stringify(expected)} for ${threadId}`);
        const row = findThread(listed);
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
        const page = yield* bound.query({ kind: 'turn-item', turnItemFilter: 'compactions', revision, limit: 100 });
        assert.deepEqual(page.items.map(item => [item.id, item.turnItemStatus, item.turnItemUpdatedAt]),
          [...compactions].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
            .map(item => [item.id, item.status, iso(item.updatedAt)]));
        assertPrivate(page);

        // Archive removes the thread from the derived roster; it is not kept as a history archive.
        const source = yield* (yield* host.Projection.ProjectionStoreV2).getThread(threadId);
        const at = DateTime.makeUnsafe(Date.parse(row.compaction?.updatedAt ?? '2026-12-01T00:00:00Z') + 60_000);
        const write = event => Effect.flatMap(host.Sink.EventSinkV2, sink => sink.write({ events: [event] }));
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
        yield* Effect.flatMap(host.Sink.EventSinkV2, sink => sink.write({ events: overflow }));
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
      results.push(evidence);
      t.diagnostic(JSON.stringify(evidence));
      if (process.env.TD_FEED_COVERAGE_OUT)
        await writeFile(process.env.TD_FEED_COVERAGE_OUT, JSON.stringify(results, null, 2) + '\n');
    });
}
