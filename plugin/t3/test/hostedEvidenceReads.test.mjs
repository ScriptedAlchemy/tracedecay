import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import * as Context from 'effect/Context';
import * as DateTime from 'effect/DateTime';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { currentFixtureHost } from './fixtureHost.mjs';
import { readThread } from '../src/evidence.ts';

const project = 'read-budget';
const otherProject = 'unrelated-budget';
const busy = 'busy';
const peer = 'peer';
const failing = 'transient';
const outsider = 'outside';
const secret = 'synthetic-private-evidence';
const stamp = index => DateTime.makeUnsafe(Date.UTC(2026, 11, 10, 12, 0, 0, index));
const size = value => Buffer.byteLength(JSON.stringify(value));
const dataset = process.env.TD_HOSTED_EVIDENCE_SIZE ?? 'long';
const mode = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE ? 'installed' : 'source';
const sizes = { short: [12, 8, 3], long: [80, 64, 16], paged: [220, 180, 48] };

function observeWorker(samples, state) {
  return (infrastructure, { FeatureProjectWorkers }) => Layer.effectContext(Effect.gen(function* () {
    const services = yield* Layer.build(infrastructure);
    const workers = Context.get(services, FeatureProjectWorkers);
    return Context.add(services, FeatureProjectWorkers, {
      ...workers,
      register: input => workers.register({
        ...input,
        evidence: {
          ...input.evidence,
          bindProject: binding => {
            const source = input.evidence.bindProject(binding);
            const projectId = binding.projectId;
            const log = (method, request, response = {}, threadId) => Effect.sync(() => {
              samples.push({ projectId, threadId, method, request, ...response });
            });
            const observe = (method, request, effect, threadId, summarize = () => ({})) => effect.pipe(
              Effect.tap(output => log(method, request, { bytes: size(output), ...summarize(output) }, threadId)),
              Effect.tapError(error => log(method, request, { reason: error.reason }, threadId)),
            );
            return {
              ...source,
              readChanges: query => observe('projectChanges', query, source.readChanges(query), undefined,
                page => ({ members: page.items })),
              awaitChange: cursor => log('awaitChange', cursor).pipe(
                Effect.andThen(source.awaitChange(cursor)),
                Effect.tap(() => log('wake', cursor)),
                Effect.tapError(error => log('wake', cursor, { reason: error.reason })),
              ),
              thread: threadId => observe('thread', threadId, Effect.gen(function* () {
                if (projectId === project && threadId === failing && state.failure) {
                  const failure = state.failure;
                  state.failure = undefined;
                  yield* Deferred.succeed(failure.seen, undefined);
                  yield* Deferred.await(failure.release);
                  return yield* new FeatureEvidenceError({ reason: 'unavailable' });
                }
                return yield* source.thread(threadId);
              }).pipe(Effect.map(thread => ({
                ...thread,
                readWorkspace: observe('workspace', null, thread.readWorkspace, threadId),
                readRecord: query => observe('record', query, thread.readRecord(query), threadId,
                  record => ({ decodedBytes: Buffer.byteLength(record.json) })),
                query: query => observe('query', query, thread.query(query), threadId,
                  page => ({ records: page.items.length })),
                readChanges: query => observe('threadChanges', query, thread.readChanges(query), threadId),
                readCheckoutIdentity: revision => observe('checkout', revision, thread.readCheckoutIdentity(revision), threadId),
              }))), threadId),
            };
          },
        },
        projectStorage: {
          ...input.projectStorage,
          writer: {
            commit: (collection, request) => input.projectStorage.writer.commit(collection, request).pipe(
              Effect.tap(result => Effect.sync(() => {
                if (collection !== 'execution') return;
                const checkpoint = request.changes.find(change => change.key === 'checkpoint')?.value;
                samples.push({ method: 'commit', projectId: JSON.parse(checkpoint.cursor ?? '{}').projectId,
                  revision: result.revision, cursor: checkpoint.cursor,
                  writes: request.changes.filter(change => change.key?.startsWith('thread/')).map(change => change.key) });
              })),
              Effect.tapError(error => Effect.sync(() => {
                samples.push({ method: 'commit', reason: error.reason });
              })),
            ),
          },
        },
      }),
    });
  }));
}

function history(threadId) {
  const runId = threadId + '-run';
  const root = threadId + '-run-root';
  const at = stamp(0);
  const event = (id, type, payload, occurredAt = at) => ({ id, type, threadId, runId, payload, occurredAt });
  const node = (id, kind, parentNodeId, status, updatedAt) => event(id + '-' + status, 'node.updated', {
    id, kind, parentNodeId, rootNodeId: root, runId, threadId, status, countsForRun: kind === 'root_turn',
    providerThreadId: null, providerTurnId: null, nativeItemRef: null, runtimeRequestId: null,
    checkpointScopeId: null, startedAt: at, completedAt: status === 'completed' ? updatedAt : null,
  }, updatedAt);
  const initial = [
    event(runId, 'run.created', {
      id: runId, threadId, ordinal: 1, providerInstanceId: 'codex', modelSelection: { instanceId: 'codex', model: 'fixture' },
      providerThreadId: null, userMessageId: 'seed-user', rootNodeId: root, activeAttemptId: null,
      status: 'running', requestedAt: at, startedAt: at, completedAt: null, checkpointId: null, contextHandoffId: null,
    }),
    node(root, 'root_turn', null, 'running', at),
  ];
  function tool(index, update, exitCode = 0) {
    const id = 'tool-' + String(index).padStart(4, '0');
    const nodeId = threadId + '-' + id;
    const finishedAt = stamp(index + 1);
    const updatedAt = stamp(update ?? index + 1);
    const item = event(threadId + '-' + id + '-' + (update ?? 'initial'), 'turn-item.updated', {
      id, ordinal: index + 1, threadId, runId, nodeId, status: 'completed', type: 'command_execution', input: 'printf fixture',
      output: secret + ' 🧪'.repeat(320), exitCode, providerThreadId: null, providerTurnId: null,
      nativeItemRef: null, parentItemId: null, title: null, startedAt: at, completedAt: finishedAt, updatedAt,
    }, updatedAt);
    return update === undefined ? [node(nodeId, 'tool_call', root, 'completed', finishedAt), item] : [item];
  }
  return { initial, tool };
}

function message(threadId, id, senderThreadId) {
  const at = stamp(2000);
  return {
    id: threadId + '-' + id, type: 'message.updated', threadId, occurredAt: at,
    payload: {
      id, threadId, text: secret, runId: null, nodeId: null, role: 'user', attachments: [],
      ...(senderThreadId ? { senderThreadId, createdBy: 'agent', creationSource: 'mcp' }
        : { createdBy: 'user', creationSource: 'web' }),
      streaming: false, createdAt: at, updatedAt: at,
    },
  };
}

const totals = samples => ({
  projectPages: samples.filter(row => row.method === 'projectChanges').length,
  threadReads: samples.filter(row => row.method === 'thread').map(row => row.threadId),
  recordReads: samples.filter(row => row.method === 'record').length,
  recordsListed: samples.reduce((count, row) => count + (row.records ?? 0), 0),
  decodedRecordBytes: samples.reduce((count, row) => count + (row.decodedBytes ?? 0), 0),
  evidenceResponseJsonBytes: samples.reduce((count, row) => count + (row.bytes ?? 0), 0),
  publications: samples.filter(row => row.method === 'commit').map(row => row.writes),
  failures: samples.filter(row => row.reason).map(row => [row.method, row.reason]),
});

test('the hosted worker bounds thread reads to changed membership and waits after publication',
  { skip: !process.env.T3_ROOT && 'Requires the pinned T3 checkout and built remotes.', timeout: 90_000 }, async t => {
    assert.ok(Object.hasOwn(sizes, dataset), 'Choose short, long, or paged evidence.');
    const [messages, tools, burst] = sizes[dataset];
    const samples = [];
    const state = {};
    const host = await currentFixtureHost(t, project, undefined, observeWorker(samples, state));
    const outsideRoot = join(host.workspaceRoot, '..', 'unrelated');
    await mkdir(outsideRoot);
    for (const cwd of [host.workspaceRoot, outsideRoot]) {
      execFileSync('git', ['init', '-q', '-b', 'main', '--template='], {
        cwd, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      });
    }
    const scope = (projectId, threadId) => ({ environmentId: host.environmentId, projectId, threadId });
    const thread = (projectId, threadId) => host.threadCreated(scope(projectId, threadId));
    const timeline = history(busy);
    // Keep fresh receipt IDs within the bounded message query even on the paged fixture.
    const fixtureId = index => 'm-' + String(index).padStart(4, '0');
    await host.run(Effect.gen(function* () {
      yield* host.createProject;
      yield* host.createProjectAt(otherProject, outsideRoot);
      yield* (yield* host.Sink.EventSinkV2).write({ events: [
        thread(project, busy), thread(project, peer), thread(project, failing), thread(otherProject, outsider),
        ...timeline.initial,
        ...Array.from({ length: messages }, (_, index) => message(busy, fixtureId(index))),
        ...Array.from({ length: tools }, (_, index) => timeline.tool(index)).flat(),
      ] });
    }), host.infrastructure);

    await host.run(Effect.gen(function* () {
      const sink = yield* host.Sink.EventSinkV2;
      const evidence = (yield* host.Evidence.FeatureEvidenceHost).bind({
        scope: scope(project, busy), version: '3', isCurrent: Effect.succeed(true),
      });
      const write = events => sink.write({ events });
      const waitFor = (offset, id, predicate = () => true) => Effect.gen(function* () {
        const deadline = performance.now() + 20_000;
        while (performance.now() < deadline) {
          const row = samples.slice(offset).find(row =>
            row.projectId === id && row.method === 'awaitChange' && predicate(row.request));
          if (row) return row.request;
          yield* Effect.sleep('5 millis');
        }
        assert.fail('Worker did not wait after publication for ' + id + ': ' + JSON.stringify(totals(samples.slice(offset))));
      });
      const roster = () => host.readRoster().pipe(Effect.map(({ outcome }) => {
        assert.equal(outcome.status, 'complete');
        assert.doesNotMatch(JSON.stringify(outcome), new RegExp(secret));
        assert.deepEqual(outcome.threads.map(row => row.threadId).sort(), [busy, peer, failing].sort());
        return outcome;
      }));
      const busyRow = roster => roster.threads.find(row => row.threadId === busy);
      const report = (name, rows) => t.diagnostic('hosted evidence ' + JSON.stringify({ name, dataset, mode, ...totals(rows) }));
      const finishedHeaders = () => Effect.gen(function* () {
        const { revision } = yield* evidence.readWorkspace;
        const page = yield* evidence.query({ kind: 'turn-item', turnItemFilter: 'finished-tools', revision, limit: 100 });
        return { revision, items: page.items.map(({ id, runId, characters }) => ({ id, runId, characters })) };
      });
      const stage = (name, events, id = project) => Effect.gen(function* () {
        const length = samples.length;
        yield* write(events);
        const cursor = yield* waitFor(length, id);
        const rows = samples.slice(length).filter(row => row.projectId === id);
        assert.deepEqual(totals(rows).failures, []);
        report(name, rows);
        return { cursor, rows };
      });
      const initial = yield* waitFor(0, project);
      yield* waitFor(0, otherProject);
      const initialActor = busyRow(yield* roster()).actors[0];
      assert.equal(initialActor.tools.length, tools);
      assert.match(initialActor.checkout.digest, /^[a-f0-9]{64}$/);

      const append = yield* stage('append', [message(busy, 'a-append', peer)]);
      assert.notEqual(append.cursor, initial);
      assert.deepEqual(totals(append.rows).threadReads, [busy]);
      assert.deepEqual(totals(append.rows).publications, [['thread/' + busy]]);
      assert.deepEqual(busyRow(yield* roster()).deliveries.map(row => row.messageId), ['a-append']);
      assert.ok(!append.rows.some(row => row.method === 'record' && row.request.kind === 'message'));

      const beforeTools = yield* finishedHeaders();
      const burstEvents = Array.from({ length: burst }, (_, index) => timeline.tool(index, 500 + index, 1)).flat();
      const updated = yield* stage('tool burst', burstEvents);
      assert.deepEqual(totals(updated.rows).threadReads, [busy]);
      assert.deepEqual(totals(updated.rows).publications, [['thread/' + busy]]);
      const changed = busyRow(yield* roster());
      assert.equal(changed.actors[0].tools.filter(tool => tool.exitCode === 1).length, burst);
      const afterTools = yield* finishedHeaders();
      assert.notEqual(afterTools.revision, beforeTools.revision);
      assert.deepEqual(afterTools.items, beforeTools.items, 'Changed tool bodies can have identical public headers');
      const members = updated.rows.flatMap(row => row.members ?? []);
      assert.ok(members.some(row => row.threadId === busy && row.eventType === 'turn-item.updated'));
      assert.ok(members.every(row => row.threadId === busy && !Object.hasOwn(row, 'entityId')));
      const authoritative = yield* readThread(evidence, busy, scope(project, busy));
      assert.deepEqual(changed, authoritative);

      const quiet = samples.length;
      yield* Effect.sleep('150 millis');
      assert.deepEqual(samples.slice(quiet), [], 'A quiet worker stays parked in awaitChange');
      report('quiet', []);

      const foreign = samples.length;
      const unrelated = yield* stage('unrelated project', [message(outsider, 'outside-append')], otherProject);
      assert.deepEqual(totals(unrelated.rows).threadReads, [outsider]);
      assert.deepEqual(totals(unrelated.rows).publications, [['thread/' + outsider]]);
      assert.ok(samples.slice(foreign).filter(row => row.projectId === project)
        .every(row => !row.threadId && (row.method !== 'commit' || row.writes.length === 0)));
      assert.deepEqual(busyRow(yield* roster()), changed);

      const failureOffset = samples.length;
      const seen = yield* Deferred.make();
      const release = yield* Deferred.make();
      state.failure = { seen, release };
      yield* write([message(busy, 'a-failure'), message(failing, 'failed-read'), message(peer, 'healthy-sibling')]);
      yield* Deferred.await(seen).pipe(Effect.timeout('20 seconds'));
      assert.ok(!samples.slice(failureOffset).some(row => row.projectId === project && row.method === 'commit'));
      assert.deepEqual((yield* host.readRoster()).outcome, { status: 'busy', state: 'updating' });
      yield* Deferred.succeed(release, undefined);
      yield* waitFor(failureOffset, project, cursor => cursor !== updated.cursor);
      const recovery = samples.slice(failureOffset).filter(row => row.projectId === project);
      const failed = recovery.findIndex(row => row.method === 'thread' && row.reason === 'unavailable');
      assert.ok(failed >= 0);
      const replayed = recovery.slice(failed + 1).find(row => row.method === 'projectChanges');
      assert.equal(replayed.request.cursor, recovery.find(row => row.method === 'projectChanges').request.cursor);
      const recoveredKeys = [busy, failing, peer].map(id => 'thread/' + id).sort();
      assert.deepEqual(totals(recovery).publications.map(writes => writes.toSorted()), [recoveredKeys]);
      const recovered = yield* roster();
      assert.notEqual(busyRow(recovered).revision, changed.revision);
      assert.deepEqual(busyRow(recovered), yield* readThread(evidence, busy, scope(project, busy)));
      report('failure and retry', recovery);
    }));
  });
