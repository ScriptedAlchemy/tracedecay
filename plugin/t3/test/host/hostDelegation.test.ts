import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from '@rstest/core';
import * as Effect from 'effect/Effect';
import type { readPages } from '../../src/readPages.ts';
import { identity } from '../../src/schema.ts';
import { squadForProject, threadKey } from '../../src/projection.ts';
import { fixtureHost } from '../fixtureHost.mjs';

type Failure = { code: string };
const failure = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.map(Effect.flip(effect), error => error as Failure);
type Outcome = Awaited<ReturnType<typeof readPages>>;
type Rows = { id: string; name: string; owner: { threadId: string }; hunks: { state: string; symbolChanges: { symbolIds: string[] }[] }[] };
type Value = {
  state: string; repositories: Rows[]; nodes: Rows[]; coverage: { state: string }; edits: Rows[]; symbols: Rows[];
  candidates: { threadId: string }[];
};

test.skipIf(!process.env.T3_ROOT)('T3 discovers delegated work and proves only surviving edits in the selected child repository',
  { timeout: 90_000 }, async t => {
    const projectId = 'delegated-work';
    const host = await fixtureHost(t, projectId);
    const sibling = join(dirname(host.workspaceRoot), 'sibling');
    await mkdir(sibling);
    for (const cwd of [host.workspaceRoot, sibling]) execFileSync('git', ['init', '-q', '--template='], { cwd });
    const filePath = 'check.ts';
    const path = join(sibling, filePath);
    const source = 'export function check() { return 42; }\n';
    await writeFile(path, source + 'function retired() {}\nfunction live() {}\n[1].map(live);\n');
    await writeFile(join(host.workspaceRoot, filePath), 'export function other() {}\n');
    const root = host.threadCreated({ projectId, threadId: 'parent' });
    const at = root.occurredAt;
    const child = (threadId: string, parentThreadId: string) => [
      host.threadCreated({ projectId, threadId }, {
        createdBy: 'agent', creationSource: 'mcp', forkedFrom: { type: 'node', nodeId: 'task-' + threadId },
        lineage: { parentThreadId, relationshipToParent: 'subagent', rootThreadId: root.threadId },
      }),
      { type: 'subagent.updated', threadId: parentThreadId, occurredAt: at, id: 'sub-' + threadId,
        payload: { id: 'task-' + threadId, threadId: parentThreadId, runId: null, parentNodeId: 'retired',
          origin: 'app_owned', createdBy: 'agent', driver: 'codex', providerInstanceId: 'codex',
          providerThreadId: null, childThreadId: threadId, nativeTaskRef: null, prompt: 'private',
          title: null, model: null, status: 'completed', result: null, startedAt: at, completedAt: at, updatedAt: at } },
    ];
    const threadId = 'worker';
    const base = { threadId, runId: 'run', providerThreadId: 'session', providerTurnId: 'turn',
      startedAt: at, completedAt: at, status: 'completed', nativeItemRef: null };
    const node = (id: string, kind: string, parentNodeId: string | null) => ({
      id: 'node-' + id, type: 'node.updated', threadId, occurredAt: at,
      payload: { ...base, id, kind, parentNodeId, rootNodeId: 'root', countsForRun: !parentNodeId,
        providerTurnId: parentNodeId ? 'turn' : null, runtimeRequestId: null, checkpointScopeId: null },
    });
    const run = { id: 'start', threadId, type: 'run.created', occurredAt: at, payload: {
      id: 'run', threadId, ordinal: 1, providerInstanceId: 'codex', modelSelection: { instanceId: 'codex', model: 'fixture' },
      providerThreadId: 'session', userMessageId: 'input', rootNodeId: 'root', activeAttemptId: null, status: 'completed',
      requestedAt: at, startedAt: at, completedAt: at, checkpointId: null, contextHandoffId: null,
    } };
    const edit = { id: 'event', type: 'turn-item.updated', threadId, occurredAt: at, payload: {
      ...base, id: 'edit', nodeId: 'tool', ordinal: 1, parentItemId: null, updatedAt: at, title: null,
      type: 'file_change', fileName: path, changes: [{ operation: 'update', path }],
      diffStr: '@@ -1 +1 @@\n-export function check() { return 41; }\n+' + source,
    } };
    await host.run(Effect.gen(function* () {
      yield* host.createProjectAt(projectId, host.workspaceRoot, [{ path: sibling, name: 'Sibling' }]);
      yield* (yield* host.Sink.EventSinkV2).write({ events: [
        root, ...child('lead', 'parent'), ...child(threadId, 'lead'), run,
        node('root', 'root_turn', null), node('tool', 'tool_call', 'root'), edit,
      ] });
    }), host.infrastructure);

    await host.run(Effect.gen(function* () {
      const runtime = yield* host.Runtime.FeatureRuntime;
      assert.ok(runtime.catalog[0].available);
      let sequence = 0;
      const invoke = (operationId: string, input: object, caller = 'parent') => runtime.invoke({
        ...identity, generation: runtime.catalog[0].generation, operationId, operationVersion: '1',
        requestId: 'read-' + ++sequence, deadlineMs: 30_000, input,
        scope: { threadId: caller, projectId, environmentId: host.environmentId },
      }, host.principal).pipe(Effect.map((row: { value: unknown }) => row.value as Value));
      const expand = (read: string, input: object) => invoke('expand-delegation', { threadId, read, input });
      const childFolders = yield* expand('repositories', {});
      const repository = childFolders.repositories.find((row: Value['repositories'][number]) => row.name === 'Sibling')?.id;
      assert.ok(repository);
      const parentFolders = yield* invoke('code-repositories', {});
      const parentId = parentFolders.repositories.find((row: Value['repositories'][number]) => row.name === 'Sibling')?.id;
      assert.ok(parentId);
      const query = { repository, filePath, operation: 'symbols' };
      assert.equal((yield* failure(invoke('code-query', { ...query, repository: parentId }, threadId))).code, 'unavailable');
      assert.equal((yield* failure(invoke('code-query', query))).code, 'unavailable');
      assert.equal((yield* invoke('code-query', query, threadId)).nodes[0].name, 'check');
      const hints = yield* invoke('code-query', { repository, filePath, operation: 'dead-code' }, threadId);
      assert.deepEqual(hints.nodes.map((row: Value['nodes'][number]) => row.name), ['retired']);
      assert.equal(hints.coverage.state, 'partial');
      const target = { repository, filePath, symbol: 'check' };
      const proof = yield* expand('lineage', target);
      assert.equal(proof.edits[0].owner.threadId, threadId);
      assert.equal(proof.edits[0].hunks[0].state, 'matched');
      assert.deepEqual(proof.edits[0].hunks[0].symbolChanges[0].symbolIds, [proof.symbols[0].id]);
      assert.doesNotMatch(JSON.stringify(proof), /return 42|private/);
      yield* Effect.promise(() => writeFile(path, source.replace('42', '43')));
      const changed = yield* expand('lineage', target);
      assert.equal(changed.edits[0].hunks[0].state, 'historical');
      assert.deepEqual(changed.edits[0].hunks[0].symbolChanges, []);
      assert.equal((yield* failure(invoke('expand-delegation',
        { threadId: 'parent', read: 'repositories', input: {} }, threadId))).code, 'unavailable');
      assert.equal((yield* failure(invoke('discover-delegation', { workspaceRoot: '/' }))).code, 'invalid-input');
      let roster: Outcome | undefined;
      for (let i = 0; i < 100; i++) {
        roster = (yield* host.readRoster()).outcome;
        if (roster.status === 'complete') break;
        yield* Effect.sleep('100 millis');
      }
      assert.ok(roster);
      assert.ok(roster.status === 'complete');
      const squad = squadForProject(projectId, roster.threads, roster.truncated);
      assert.equal(squad.actors.find(row => row.id === threadKey(threadId))?.parentId, threadKey('lead'));
      const found = yield* invoke('discover-delegation', {});
      assert.deepEqual(found.candidates.map((row: Value['candidates'][number]) => row.threadId).sort(), ['lead', threadId]);
    }));
  });
