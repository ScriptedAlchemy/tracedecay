import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { test } from '@rstest/core';
import { ThreadId } from '@t3tools/contracts';
import * as Effect from 'effect/Effect';
import { readThread } from '../../src/evidence.ts';
import { threadKey } from '../../src/projection.ts';
import { worker } from '../../src/release.ts';
import { fixtureHost } from '../fixtureHost.mjs';

// A provider transfer replaces the thread record. Earlier work must not follow it into the
// current checkout or take the name of the provider T3 records now.
const transitions = [
  ['moved checkout', 'thread.metadata-updated', 'codex'],
  ['provider transfer into another checkout', 'thread.provider-switched', 'claude'],
] as const;
for (const [label, type, provider] of transitions) test.skipIf(!process.env.T3_ROOT)(
  `the canonical host binds newly recorded work after a ${label} and leaves older work unbound`,
  { timeout: 60_000 }, async t => {
    const projectId = 'checkout-history-' + type.split('.')[1];
    const host = await fixtureHost(t, projectId);
    const worktree = join(host.workspaceRoot, '..', 'linked');
    const git = (...args: string[]) => execFileSync('git', ['-C', host.workspaceRoot, ...args], {
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    });
    git('init', '-q', '--template=');
    git('worktree', 'add', '-q', '--orphan', worktree);

    const threadId = 'thread';
    const thread = host.threadCreated({ projectId, threadId });
    const at = thread.occurredAt;
    const moved = { ...thread.payload, worktreePath: worktree, providerInstanceId: provider,
      modelSelection: provider === 'codex' ? thread.payload.modelSelection : { instanceId: provider, model: 'default' } };
    const observed = (suffix: 'old' | 'new') => {
      const runId = 'run-' + suffix;
      const rootNodeId = 'root-' + suffix;
      const toolId = 'tool-' + suffix;
      const event = (id: string, type: string, payload: object) => ({ id, type, payload, threadId, occurredAt: at });
      const base = { threadId, runId, providerThreadId: null, providerTurnId: null,
        nativeItemRef: null, startedAt: at, completedAt: at, status: 'completed' };
      const node = (id: string, kind: string, parentNodeId: string | null) => event('node-' + id, 'node.updated', {
        ...base, id, rootNodeId, kind, parentNodeId, countsForRun: parentNodeId === null,
        runtimeRequestId: null, checkpointScopeId: null,
      });
      const item = (id: string, ordinal: number, details: object) => event('item-' + id, 'turn-item.updated', {
        ...base, id, nodeId: toolId, ordinal, parentItemId: null, title: null, updatedAt: at, ...details,
      });
      return [
        event('start-' + runId, 'run.created', {
          ...base, id: runId, ordinal: suffix === 'old' ? 1 : 2, rootNodeId,
          ...(suffix === 'old' ? { modelSelection: thread.payload.modelSelection, providerInstanceId: 'codex' }
            : { modelSelection: moved.modelSelection, providerInstanceId: provider }),
          userMessageId: 'input-' + suffix, activeAttemptId: null, checkpointId: null,
          contextHandoffId: null, requestedAt: at,
        }),
        node(rootNodeId, 'root_turn', null), node(toolId, 'tool_call', rootNodeId),
        item('edit-' + suffix, 0, { type: 'file_change', fileName: 'src/check.ts', diffStr: 'private patch' }),
        item('test-' + suffix, 1, { type: 'command_execution', input: 'pnpm test', exitCode: 0 }),
      ];
    };
    await host.run(Effect.gen(function* () {
      yield* host.createProject;
      const sink = yield* host.Sink.EventSinkV2;
      yield* sink.write({ events: [thread, ...observed('old')] });
      const evidence = (yield* host.Evidence.FeatureEvidenceHost).bindProject({
        projectId, workerId: 'checkout-history', version: worker.evidence.version, latestCompaction: true, isCurrent: Effect.succeed(true),
      });
      const before = (yield* readThread(yield* evidence.thread(threadId), ThreadId.make(threadId))).actors[0];
      assert.ok(before?.checkout && before.files && before.tools);
      const digest = (root: string) => createHash('sha256').update(root).digest('hex');
      assert.equal(before.checkout.digest, digest(host.workspaceRoot));
      assert.equal(before.files[0]?.checkoutId, before.checkout.id);
      assert.equal(before.tools[0]?.checkoutId, before.checkout.id);
      assert.equal(before.provider, 'codex');

      yield* sink.write({ events: [{ ...thread, id: 'thread-moved', type, payload: moved }, ...observed('new')] });
      const result = yield* readThread(yield* evidence.thread(threadId), ThreadId.make(threadId));
      const [after] = result.actors;
      assert.ok(after?.checkout && after.files && after.tools);
      assert.equal(after.provider, provider);
      assert.equal(after.checkout.digest, digest(worktree));
      assert.notEqual(before.checkout.id, after.checkout.id);
      for (const [original, history] of [[before.files, after.files], [before.tools, after.tools]] as const) {
        const [first] = original;
        assert.ok(first);
        assert.deepEqual(history.find(row => row.id === first.id),
          { ...first, checkoutId: null, ...(provider !== 'codex' && { provider: 'codex' }) });
        const current = history.find(row => row.id !== first.id);
        assert.ok(current);
        assert.equal(current.checkoutId, after.checkout.id);
        assert.ok(!Object.hasOwn(current, 'provider'));
      }
      assert.match(result.gaps.join(' '), /checkout.*could not be verified/i);
      assert.doesNotMatch(JSON.stringify(result), /private patch|pnpm test/);
    }), host.infrastructure);
  });

test.skipIf(!process.env.T3_ROOT)('a project worker can trace an edit through completed T3 nodes without putting the patch in the roster',
  { timeout: 60_000 }, async t => {
    const projectId = 'edit-lineage';
    const host = await fixtureHost(t, projectId);
    const threadId = 'child';
    const parent = host.threadCreated({ projectId, threadId: 'lead' });
    const child = host.threadCreated({ projectId, threadId }, {
      lineage: { parentThreadId: parent.threadId, rootThreadId: parent.threadId, relationshipToParent: 'subagent' },
    });
    const at = child.occurredAt;
    const base = {
      threadId, runId: 'edit-run', providerThreadId: null, providerTurnId: null, nativeItemRef: null,
      startedAt: at, completedAt: at, status: 'completed',
    };
    const node = (id: string, parentNodeId: string | null, kind: string) => ({
      id: 'create-' + id, type: 'node.updated', threadId, occurredAt: at,
      payload: { ...base, id, parentNodeId, kind, rootNodeId: 'turn', countsForRun: kind === 'root_turn',
        runtimeRequestId: null, checkpointScopeId: null },
    });
    const path = 'src/reader.ts';
    const patch = '@@ -1 +1 @@\n-old\n+private-edit-🧪\n';
    const edit = (id: string, nodeId: string | null, ordinal: number) => ({
      id: 'write-' + id, threadId, type: 'turn-item.updated', occurredAt: at,
      payload: { ...base, id, nodeId, ordinal, title: null, parentItemId: null, updatedAt: at,
        type: 'file_change', fileName: path, changes: [{ operation: 'update', path }], diffStr: patch },
    });

    await host.run(Effect.gen(function* () {
      yield* host.createProject;
      const sink = yield* host.Sink.EventSinkV2;
      yield* sink.write({ events: [parent, child, node('turn', null, 'root_turn'), node('tool', 'turn', 'tool_call'),
        edit('owned', 'tool', 1), edit('unknown', null, 2)] });
      const evidence = (yield* host.Evidence.FeatureEvidenceHost).bindProject({
        projectId, workerId: 'edit-test', version: worker.evidence.version, latestCompaction: true, isCurrent: Effect.succeed(true),
      });
      const source = yield* evidence.thread(threadId);
      const { revision } = yield* source.readWorkspace;
      const page = yield* source.query({ kind: 'turn-item', runId: base.runId, turnItemFilter: 'file-changes',
        revision, limit: 10 });
      assert.deepEqual(page.items.map((row: { id: string }) => row.id).sort(), ['owned', 'unknown']);
      const read = (kind: string, id: string) => source.readRecord({ kind, id, revision, offset: 0, limit: 8192 })
        .pipe(Effect.map((record: { json: string }) => JSON.parse(record.json)));
      const item = yield* read('turn-item', 'owned');
      assert.equal(item.diffStr, patch);
      const tool = yield* read('node', item.nodeId);
      const turn = yield* read('node', tool.parentNodeId);
      assert.equal(tool.kind, 'tool_call');
      assert.equal(turn.kind, 'root_turn');
      for (const row of [item, tool, turn]) {
        assert.equal(row.threadId, threadId);
        assert.equal(row.runId, base.runId);
      }
      const summary = yield* readThread(source, ThreadId.make(threadId));
      const [actor] = summary.actors;
      assert.ok(actor?.files);
      assert.equal(actor.parentId, threadKey(parent.threadId));
      assert.deepEqual(actor.files.map(file => [file.path, file.action]), [[path, 'update']]);
      assert.match(summary.gaps.join(' '), /no known actor/);
      assert.doesNotMatch(JSON.stringify([summary, page]), /private-edit/);

      const other = yield* evidence.thread(parent.threadId);
      const parentRevision = (yield* other.readWorkspace).revision;
      const denied = yield* other.readRecord({ kind: 'turn-item', id: item.id, revision: parentRevision,
        offset: 0, limit: 8192 }).pipe(Effect.flip);
      assert.equal(denied.reason, 'not-found');
    }), host.infrastructure);
  });
