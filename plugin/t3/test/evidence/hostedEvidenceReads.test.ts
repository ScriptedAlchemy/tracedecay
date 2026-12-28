import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from '@rstest/core';
import { type FeatureEvidence, FeatureEvidenceError, type FeatureProjectEvidence } from '@t3tools/plugin-api/feature-evidence';
import type { FeatureProjectStorageWriter } from '@t3tools/plugin-api/feature-project-storage';
import * as Context from 'effect/Context';
import * as DateTime from 'effect/DateTime';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { currentFixtureHost } from '../fixtureHost.mjs';
import { readThread } from '../../src/evidence.ts';

const project = 'read-budget';
const otherProject = 'unrelated-budget';
const busy = 'busy';
const peer = 'peer';
const failing = 'transient';
const outsider = 'outside';
const secret = 'synthetic-private-evidence';
const stamp = (index: number) => DateTime.makeUnsafe(Date.UTC(2026, 11, 10, 12, 0, 0, index));
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const dataset = process.env.TD_HOSTED_EVIDENCE_SIZE ?? 'long';
const mode = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE ? 'installed' : 'source';
const legacy = process.env.TD_HOSTED_EVIDENCE_LEGACY === '1';
const peerActivity = process.env.TD_HOSTED_EVIDENCE_PEER_ACTIVITY === '1';
const withoutRevision = <Value extends object>({ recordRevision: _revision, ...value }: Value & { recordRevision?: unknown }) => value;
const recordIds = (rows: Sample[]) =>
  rows.filter(row => (row.request as Query | undefined)?.kind === 'turn-item').flatMap(row => row.bodies ?? []);
const sizes: Record<string, [messages: number, tools: number, burst: number]> = { short: [12, 8, 3], long: [80, 64, 16], paged: [220, 180, 48] };

type Evidence = typeof FeatureProjectEvidence.Service;
type Writer = typeof FeatureProjectStorageWriter.Service;
type Commit = Parameters<Writer['commit']>;
type Page = Effect.Success<ReturnType<Evidence['readChanges']>>;
// The part of T3's project worker registry that this test observes.
type Registration = {
  evidence: { bindProject: (binding: { projectId: string }) => Evidence };
  projectStorage: { writer: Writer };
};
type Workers = { register: (input: Registration) => unknown };
type Query = { kind?: string };
type Sample = {
  projectId?: string; threadId?: string | undefined; method: string; request?: unknown; bytes?: number;
  bodies?: string[]; decodedBytes?: number; records?: number; members?: Page['items']; reason?: string | undefined;
  revision?: number; cursor?: string | undefined; writes?: string[];
};
type State = {
  listeners: Set<() => void>; failing?: boolean; replayNext?: boolean; replayPage?: Page | undefined;
  publication?: { seen: Deferred.Deferred<string | undefined>; release: Deferred.Deferred<undefined> } | undefined;
};
type Roster = {
  status: string; revision: unknown;
  threads: {
    threadId: string; revision: unknown; gaps: string[]; deliveries: { messageId: string }[];
    actors: { tools: { exitCode: number }[]; checkout: { digest: string }; historyIncomplete?: boolean }[];
  }[];
};

function found<Value>(value: Value | undefined): Value {
  assert.ok(value !== undefined);
  return value;
}
const checkpointOf = (changes: Commit[1]['changes']) => {
  const change = changes.find(change => change.type === 'put' && change.key === 'checkpoint');
  return change?.type === 'put' ? change.value as { cursor?: string } : undefined;
};

function observeWorker(samples: Sample[], state: State) {
  return (infrastructure: Layer.Layer<Workers>, { FeatureProjectWorkers }: { FeatureProjectWorkers: Context.Key<Workers, Workers> }) => Layer.effectContext(Effect.gen(function* () {
    const services = yield* Layer.build(infrastructure);
    const workers = Context.get(services, FeatureProjectWorkers);
    return Context.add(services, FeatureProjectWorkers, {
      ...workers,
      register: (input: Registration) => workers.register({
        ...input,
        evidence: {
          ...input.evidence,
          bindProject: (binding: { projectId: string }) => {
            const source = input.evidence.bindProject(binding);
            const projectId = binding.projectId;
            const log = (method: string, request: unknown, response: Partial<Sample> = {}, threadId?: string) => Effect.sync(() => {
              samples.push({ projectId, threadId, method, request, ...response });
              for (const listener of state.listeners) listener();
            });
            const observe = <A, E extends { reason?: string }, R>(method: string, request: unknown, effect: Effect.Effect<A, E, R>,
              threadId?: string, summarize: (output: A) => Partial<Sample> = () => ({})) => effect.pipe(
              Effect.tap(output => log(method, request, { bytes: size(output), ...summarize(output) }, threadId)),
              Effect.tapError(error => log(method, request, { reason: error.reason }, threadId)),
            );
            return {
              ...source,
              readChanges: (query: Parameters<Evidence['readChanges']>[0]) => observe('projectChanges', query, Effect.gen(function* () {
                if (projectId === project && state.replayPage) {
                  if (query.cursor === 'fixture-empty-page')
                    return { ...state.replayPage, completeness: 'more', cursor: 'fixture-duplicate-page' } as Page;
                  if (query.cursor === 'fixture-duplicate-page') {
                    const page = state.replayPage;
                    state.replayPage = undefined;
                    return page;
                  }
                }
                const page = yield* source.readChanges(query);
                if (projectId !== project || !state.replayNext || page.completeness !== 'complete' || !page.items.length)
                  return page;
                state.replayNext = false;
                state.replayPage = page;
                return { ...page, items: [], completeness: 'more', cursor: 'fixture-empty-page' } as Page;
              }), undefined, page => ({ members: page.items })),
              awaitChange: (cursor: Parameters<Evidence['awaitChange']>[0]) => log('awaitChange', cursor).pipe(
                Effect.andThen(source.awaitChange(cursor)),
                Effect.tap(() => log('wake', cursor)),
                Effect.tapError(error => log('wake', cursor, { reason: error.reason })),
              ),
              thread: (threadId: Parameters<Evidence['thread']>[0]) => observe('thread', threadId, Effect.gen(function* () {
                if (projectId === project && threadId === failing && state.failing)
                  return yield* new FeatureEvidenceError({ reason: 'internal' });
                return yield* source.thread(threadId);
              }).pipe(Effect.map(thread => ({
                ...thread,
                readWorkspace: observe('workspace', null, thread.readWorkspace, threadId),
                readRecord: (query: Parameters<typeof thread.readRecord>[0]) => observe('record', query, thread.readRecord(query).pipe(
                  Effect.map(result => legacy ? withoutRevision(result) : result)), threadId,
                  record => ({ bodies: [query.id], decodedBytes: Buffer.byteLength(record.json) })),
                // T3 hosts before ScriptedAlchemy/t3code#682 have no batches.
                ...(thread.readRecords && { readRecords: (query: Parameters<NonNullable<typeof thread.readRecords>>[0]) => observe('records', query, (thread.readRecords as NonNullable<typeof thread.readRecords>)(query).pipe(
                  Effect.map(batch => legacy ? { ...batch, records: batch.records.map(withoutRevision) } : batch)), threadId,
                  ({ records }) => ({ bodies: records.map(({ id }) => id),
                    decodedBytes: records.reduce((sum, { json }) => sum + Buffer.byteLength(json), 0) })) }),
                query: (query: Parameters<typeof thread.query>[0]) => observe('query', query, thread.query(query).pipe(Effect.map(page => legacy
                  ? { ...page, items: page.items.map(withoutRevision) } : page)), threadId,
                page => ({ records: page.items.length })),
                readChanges: (query: Parameters<typeof thread.readChanges>[0]) => observe('threadChanges', query, thread.readChanges(query), threadId),
                readCheckoutIdentity: (revision: string) => observe('checkout', revision, (thread.readCheckoutIdentity as NonNullable<typeof thread.readCheckoutIdentity>)(revision), threadId),
              }))), threadId),
            };
          },
        },
        projectStorage: {
          ...input.projectStorage,
          writer: {
            commit: (...[collection, request]: Commit) => Effect.gen(function* () {
              const checkpoint = checkpointOf(request.changes);
              if (state.publication && collection === 'execution' &&
                JSON.parse(found(checkpoint).cursor ?? '{}').projectId === project &&
                request.changes.some(change => 'key' in change && change.key === 'thread/' + busy)) {
                const publication = state.publication;
                state.publication = undefined;
                yield* Deferred.succeed(publication.seen, found(checkpoint).cursor);
                yield* Deferred.await(publication.release);
              }
              return yield* input.projectStorage.writer.commit(collection, request);
            }).pipe(
              Effect.tap(result => Effect.sync(() => {
                if (collection !== 'execution') return;
                const checkpoint = found(checkpointOf(request.changes));
                samples.push({ method: 'commit', projectId: JSON.parse(checkpoint.cursor ?? '{}').projectId,
                  revision: result.revision, cursor: checkpoint.cursor,
                  writes: request.changes.flatMap(change => 'key' in change && change.key.startsWith('thread/') ? [change.key] : []) });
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

function history(threadId: string) {
  const runId = threadId + '-run';
  const root = threadId + '-run-root';
  const at = stamp(0);
  const event = (id: string, type: string, payload: object, occurredAt = at) => ({ id, type, threadId, runId, payload, occurredAt });
  const node = (id: string, kind: string, parentNodeId: string | null, status: string, updatedAt: typeof at) => event(id + '-' + status, 'node.updated', {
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
  function tool(index: number, update?: number, exitCode = 0, options: object = {}) {
    const id = 'tool-' + String(index).padStart(4, '0');
    const nodeId = threadId + '-' + id;
    const finishedAt = stamp(index + 1);
    const updatedAt = stamp(update ?? index + 1);
    const item = event(threadId + '-' + id + '-' + (update ?? 'initial'), 'turn-item.updated', {
      id, ordinal: index + 1, threadId, runId, nodeId, status: 'completed', type: 'command_execution', input: 'printf fixture',
      output: secret + ' 🧪'.repeat(320), exitCode, providerThreadId: null, providerTurnId: null,
      nativeItemRef: null, parentItemId: null, title: null, startedAt: at, completedAt: finishedAt, updatedAt,
      ...options,
    }, updatedAt);
    return update === undefined ? [node(nodeId, 'tool_call', root, 'completed', finishedAt), item] : [item];
  }
  return { initial, tool };
}

function message(threadId: string, id: string, senderThreadId?: string) {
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

const totals = (samples: Sample[]) => ({
  projectPages: samples.filter(row => row.method === 'projectChanges').length,
  threadReads: samples.filter(row => row.method === 'thread').map(row => row.threadId),
  recordReads: samples.filter(row => row.method === 'record' || row.method === 'records').length,
  recordsListed: samples.reduce((count, row) => count + (row.records ?? 0), 0),
  decodedRecordBytes: samples.reduce((count, row) => count + (row.decodedBytes ?? 0), 0),
  evidenceResponseJsonBytes: samples.reduce((count, row) => count + (row.bytes ?? 0), 0),
  publications: samples.filter(row => row.method === 'commit').map(row => row.writes),
  failures: samples.filter(row => row.reason).map(row => [row.method, row.reason]),
});

test.skipIf(!process.env.T3_ROOT)('the hosted worker bounds thread reads to changed membership and waits after publication',
  { timeout: 90_000 }, async t => {
    assert.ok(Object.hasOwn(sizes, dataset), 'Choose short, long, or paged evidence.');
    const [messages, tools, burst] = found(sizes[dataset]);
    const samples: Sample[] = [];
    const state: State = { listeners: new Set() };
    const host = await currentFixtureHost(t, project, undefined, observeWorker(samples, state));
    const outsideRoot = join(host.workspaceRoot, '..', 'unrelated');
    await mkdir(outsideRoot);
    for (const cwd of [host.workspaceRoot, outsideRoot]) {
      execFileSync('git', ['init', '-q', '-b', 'main', '--template='], {
        cwd, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      });
    }
    const scope = (projectId: string, threadId: string) => ({ environmentId: host.environmentId, projectId, threadId });
    const thread = (projectId: string, threadId: string) => host.threadCreated(scope(projectId, threadId));
    const timeline = history(busy);
    // Keep fresh receipt IDs within the bounded message query even on the paged fixture.
    const fixtureId = (index: number) => 'm-' + String(index).padStart(4, '0');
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
      // The worker reads batches when the host has them. This reads one record at a time, and both must agree.
      const bound: typeof FeatureEvidence.Service = (yield* host.Evidence.FeatureEvidenceHost).bind({
        scope: scope(project, busy), version: '3', latestCompaction: true, isCurrent: Effect.succeed(true),
      });
      const { readRecords: _batches, ...evidence } = bound;
      const busyScope: object = scope(project, busy);
      const readBusy = () => readThread(evidence, busy as Parameters<typeof readThread>[1],
        busyScope as Parameters<typeof readThread>[2]);
      const write = (events: object[]) => sink.write({ events });
      const waitFor = (offset: number, id: string, predicate: (cursor: unknown) => boolean = () => true) =>
        Effect.callback<string>(resume => {
        const notify = () => {
          const row = samples.slice(offset).find(row =>
            row.projectId === id && row.method === 'awaitChange' && predicate(row.request));
          if (row) {
            state.listeners.delete(notify);
            resume(Effect.succeed(row.request as string));
          }
        };
        state.listeners.add(notify);
        notify();
        return Effect.sync(() => { state.listeners.delete(notify); });
      }).pipe(Effect.timeout('20 seconds'));
      const roster = (expected: string[] = [busy, peer, failing]) => host.readRoster()
        .pipe(Effect.map(reply => {
        const outcome = reply.outcome as Roster;
        assert.equal(outcome.status, 'complete');
        assert.doesNotMatch(JSON.stringify(outcome), new RegExp(secret));
        assert.deepEqual(outcome.threads.map(row => row.threadId).sort(), expected.toSorted());
        return outcome;
      }));
      const busyRow = (roster: Roster) => found(roster.threads.find(row => row.threadId === busy));
      const report = (name: string, rows: Sample[], timing: object = {}) => console.log('hosted evidence ' + JSON.stringify({
        name, dataset, mode, legacy, peerActivity, ...totals(rows), ...timing,
      }));
      const finishedHeaders = () => Effect.gen(function* () {
        const { revision } = yield* evidence.readWorkspace;
        const page = yield* evidence.query({ kind: 'turn-item', turnItemFilter: 'finished-tools', revision, limit: 100 });
        return { revision, items: page.items.map(withoutRevision), tokens: page.items.map(row => row.recordRevision) };
      });
      const stage = (name: string, events: (Record<string, unknown> & { threadId: string })[], id = project, expected?: string[]) => Effect.gen(function* () {
        const length = samples.length;
        const started = performance.now();
        const cpu = process.cpuUsage();
        yield* write(events);
        const cursor = yield* waitFor(length, id);
        const rows = samples.slice(length).filter(row => row.projectId === id);
        assert.deepEqual(totals(rows).failures, []);
        const publishedMs = performance.now() - started;
        const visible = id === project ? yield* roster(expected) : undefined;
        report(name, rows, { publishedMs, cpuMicros: process.cpuUsage(cpu),
          ...(visible && { visibleMs: performance.now() - started, visibleRevision: visible.revision }) });
        if (id === project && events.some(event => event.threadId === outsider)) {
          yield* waitFor(length, otherProject);
          const peerRows = samples.slice(length).filter(row => row.projectId === otherProject);
          assert.deepEqual(totals(peerRows).threadReads, [outsider]);
          assert.deepEqual(totals(peerRows).publications, [['thread/' + outsider]]);
        }
        return { cursor, rows };
      });
      yield* host.keepReading(project, otherProject);
      const initial = yield* waitFor(0, project);
      yield* waitFor(0, otherProject);
      const initialActor = found(busyRow(yield* roster()).actors[0]);
      assert.equal(initialActor.tools.length, tools);
      assert.match(initialActor.checkout.digest, /^[a-f0-9]{64}$/);

      const beforeTools = yield* finishedHeaders();
      assert.equal(beforeTools.tokens.length, Math.min(tools, 100), 'The header page is full.');
      assert.ok(beforeTools.tokens.every(Boolean), 'The host must give every finished tool a record revision.');
      const withPeerActivity = (events: ReturnType<typeof message>[] | ReturnType<typeof timeline.tool>, id: string) => peerActivity ? [...events, message(outsider, id)] : events;
      const append = yield* stage('append', withPeerActivity([message(busy, 'a-append', peer)], 'peer-append'));
      assert.notEqual(append.cursor, initial);
      assert.deepEqual(totals(append.rows).threadReads, [busy]);
      assert.deepEqual(totals(append.rows).publications, [['thread/' + busy]]);
      assert.deepEqual(busyRow(yield* roster()).deliveries.map(row => row.messageId), ['a-append']);
      assert.ok(!append.rows.some(row => row.bodies && (row.request as Query).kind === 'message'));

      assert.equal(recordIds(append.rows).length, legacy ? tools : 0);

      const burstEvents = Array.from({ length: burst }, (_, index) => timeline.tool(index, 500 + index, 1)).flat();
      const updated = yield* stage('tool burst', withPeerActivity(burstEvents, 'peer-burst'));
      assert.deepEqual(totals(updated.rows).threadReads, [busy]);
      assert.deepEqual(totals(updated.rows).publications, [['thread/' + busy]]);
      const changed = busyRow(yield* roster());
      assert.equal(found(changed.actors[0]).tools.filter(tool => tool.exitCode === 1).length, burst);
      const afterTools = yield* finishedHeaders();
      assert.notEqual(afterTools.revision, beforeTools.revision);
      assert.deepEqual(afterTools.items, beforeTools.items, 'Changed tool bodies can have identical public headers');
      assert.equal(recordIds(updated.rows).length, legacy ? tools : burst);
      assert.equal(afterTools.tokens.filter((token, index) => token !== beforeTools.tokens[index]).length, burst);
      const members = updated.rows.flatMap(row => row.members ?? []);
      assert.ok(members.some(row => row.threadId === busy && row.eventType === 'turn-item.updated'));
      assert.ok(members.every(row => row.threadId === busy && !Object.hasOwn(row, 'entityId')));
      const authoritative = yield* readBusy();
      assert.deepEqual(changed, authoritative);

      const quiet = samples.length;
      const quietStarted = performance.now();
      const quietCpu = process.cpuUsage();
      yield* Effect.sleep('150 millis');
      assert.deepEqual(samples.slice(quiet), [], 'A quiet worker stays parked in awaitChange');
      report('quiet', [], { quietMs: performance.now() - quietStarted, cpuMicros: process.cpuUsage(quietCpu) });

      const foreign = samples.length;
      const unrelated = yield* stage('unrelated project', [message(outsider, 'outside-append')], otherProject);
      assert.deepEqual(totals(unrelated.rows).threadReads, [outsider]);
      assert.deepEqual(totals(unrelated.rows).publications, [['thread/' + outsider]]);
      assert.ok(samples.slice(foreign).filter(row => row.projectId === project)
        .every(row => !row.threadId && (row.method !== 'commit' || row.writes?.length === 0)));
      assert.deepEqual(busyRow(yield* roster()), changed);

      // One failing thread cannot hold back its siblings. It stays visible as
      // incomplete, and the worker keeps retrying it without publishing again.
      const failureOffset = samples.length;
      state.failing = true;
      yield* write([message(busy, 'a-failure'), message(failing, 'failed-read'), message(peer, 'healthy-sibling')]);
      yield* waitFor(failureOffset, project, cursor => cursor !== updated.cursor);
      const isolated = yield* roster();
      assert.notEqual(busyRow(isolated).revision, changed.revision);
      assert.deepEqual(busyRow(isolated), yield* readBusy());
      const unread = (row: Roster['threads'][number]) => row.gaps.some(gap => gap.includes('could not be read'));
      assert.deepEqual(isolated.threads.filter(unread).map(row => row.threadId), [failing]);
      yield* Effect.sleep('500 millis');
      const keys = [busy, failing, peer].map(id => 'thread/' + id).sort();
      const held = samples.slice(failureOffset).filter(row => row.projectId === project);
      assert.ok(held.filter(row => row.method === 'thread' && row.reason === 'internal').length >= 2);
      assert.deepEqual(totals(held).publications.map(writes => found(writes).toSorted()), [keys]);
      assert.deepEqual(totals(held).threadReads.filter(id => id !== failing).sort(), [busy, peer]);
      const recoveryOffset = samples.length;
      state.failing = false;
      yield* waitFor(recoveryOffset, project);
      const recovery = samples.slice(recoveryOffset).filter(row => row.projectId === project);
      assert.deepEqual(totals(recovery).threadReads.filter(id => id !== failing), []);
      assert.deepEqual(totals(recovery).publications, [['thread/' + failing]]);
      assert.ok(!(yield* roster()).threads.some(unread));
      report('failure and retry', recovery);

      const raceOffset = samples.length;
      const publishing = yield* Deferred.make<string | undefined>();
      const publish = yield* Deferred.make<undefined>();
      state.publication = { seen: publishing, release: publish };
      yield* write([message(busy, 'a-race', peer)]);
      const heldCursor = yield* Deferred.await(publishing).pipe(Effect.timeout('20 seconds'));
      yield* write(timeline.tool(0, 900, 9, { output: '[redacted]', input: '[redacted]' }));
      yield* Deferred.succeed(publish, undefined);
      yield* waitFor(raceOffset, project, cursor => cursor !== heldCursor);
      const latest = busyRow(yield* roster());
      assert.equal(found(latest.actors[0]).tools.filter(tool => tool.exitCode === 9).length, 1);
      assert.deepEqual(latest, yield* readBusy());
      const race = samples.slice(raceOffset).filter(row => row.projectId === project);
      assert.deepEqual(totals(race).publications, [['thread/' + busy], ['thread/' + busy]]);
      assert.equal(recordIds(race).length, legacy ? tools * 2 : 1);
      report('write during publication', race);

      const original = thread(project, busy);
      const archivedAt = stamp(3000);
      const removed = yield* stage('archive', [{
        ...original, id: 'archive-busy', type: 'thread.archived',
        payload: { ...original.payload, archivedAt },
      }], project, [peer, failing]);
      assert.equal(totals(removed.rows).recordReads, 0);
      const restored = yield* stage('restore', [{
        ...original, id: 'restore-busy', type: 'thread.unarchived',
      }]);
      assert.equal(recordIds(restored.rows).length, tools);
      assert.deepEqual(busyRow(yield* roster()), yield* readBusy());

      const overflow = yield* stage('record over source budget', timeline.tool(0, 950, 9, { output: 'x'.repeat(131072) }));
      assert.equal(recordIds(overflow.rows).length, legacy ? tools - 1 : 0);
      const partial = busyRow(yield* roster());
      assert.equal(partial.actors[0]?.tools.length, tools - 1);
      assert.equal(partial.actors[0]?.historyIncomplete, true);
      assert.ok(partial.gaps.includes('Some tool records exceeded the source record limit.'));
      assert.deepEqual(partial, yield* readBusy());

      state.replayNext = true;
      const replayedWindow = yield* stage('empty and duplicate pages', [message(busy, 'a-window', peer)]);
      const pages = replayedWindow.rows.filter(row => row.method === 'projectChanges');
      assert.equal(pages.length, 3);
      assert.deepEqual(pages[0]?.members, []);
      assert.deepEqual(pages[1]?.members, pages[2]?.members);
      assert.deepEqual(totals(replayedWindow.rows).publications, [['thread/' + busy]]);
      assert.equal(recordIds(replayedWindow.rows).length, legacy ? tools - 1 : 0);
      assert.deepEqual(busyRow(yield* roster()), yield* readBusy());
    }));
  });
