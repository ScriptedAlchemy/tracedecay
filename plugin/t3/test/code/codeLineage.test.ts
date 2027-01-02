import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import { gzipSync } from 'node:zlib';
import { AuthFilesystemReadScope, EnvironmentId, PluginOperationJson, ProjectId, ThreadId } from '@t3tools/contracts';
import { FeatureEvidence, FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import { featureResourceDirectory } from '@t3tools/plugin-api/feature-resources';
import { FeatureDomainReadError, FeatureInvocation } from '@t3tools/plugin-api/feature-server';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Schema from 'effect/Schema';
import { bundleWorker } from '../../bundleWorker.ts';
import { createReader } from '../../engine.ts';
import { frame, lineageProof } from './replies.ts';
import { CodeLineageResult, readCodeLineage } from '../../src/lineage/definition.ts';
import { codeLineage, queryCodeLineage } from '../../src/lineage/host.ts';
import { patchHunks } from '../../src/lineage/patch.ts';
import { traceDecayRelease } from '../../src/release.ts';
import { identity } from '../../src/schema.ts';
import { featurePlugin } from '../../src/server.ts';
import { currentFixtureHost, fixtureHost } from '../fixtureHost.mjs';
import { nativeAddon } from '../engineResources.mjs';

// A test double supplies only the members the operation under test reads.
const double = <Service>(members: Partial<Service>) => members as Service;
type Invocation = typeof FeatureInvocation.Service;
type Evidence = typeof FeatureEvidence.Service;
type Json = typeof PluginOperationJson.Type;
type Worker = NonNullable<Invocation['queryProjectWorker']>;
type Query = (...args: Parameters<Worker>) => Effect.Effect<Json, unknown>;
type Host = Awaited<ReturnType<typeof fixtureHost>>;
type Definition = { id: string; body: string; changes?: object[]; item?: object; tool?: object };
type Refusal = { readonly reason: string };
type Resource = NonNullable<Parameters<typeof traceDecayRelease>[2]>[number];
const threadScope = (environmentId: string, projectId: string, threadId: string) => ({
  environmentId: EnvironmentId.make(environmentId), projectId: ProjectId.make(projectId), threadId: ThreadId.make(threadId),
});


const gitInit = (root: string) => execFileSync('git', ['init', '-q', '--template=', root], {
  env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
});
const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const decodeResult = Schema.decodeUnknownSync(CodeLineageResult, { onExcessProperty: 'error' });
const isFrame = Schema.is(PluginOperationJson);
const filePath = 'src/sample.ts';
const source = 'export function target() {\n  return "saved";\n}\nexport function adjacent() {\n  return "separate";\n}\n';

const bodyPatch = (saved = 'saved', line = 1) => [
  '@@ -' + line + ',3 +' + line + ',3 @@',
  ' export function target() {',
  '-  return "older";',
  '+  return "' + saved + '";',
  ' }',
  '',
].join('\n');
const filePatch = (from: string, to: string, body: string) => ['diff --git "a/' + from + '" "b/' + to + '"',
  '--- "a/' + from + '"', '+++ "b/' + to + '"', body].join('\n');

function evidenceEvents(
  host: Host, projectId: string, threadId: string, definitions: Definition[],
  { nativeChild = false, turn = 'completed' }: { nativeChild?: boolean; turn?: 'completed' | 'running' | 'interrupted' } = {},
) {
  const thread = host.threadCreated({ projectId, threadId }, nativeChild ? {
    lineage: { parentThreadId: 'parent', rootThreadId: 'parent', relationshipToParent: 'subagent' },
  } : {});
  const at = thread.occurredAt;
  const runId = nativeChild ? null : 'run-' + threadId;
  const rootId = 'root-' + threadId;
  const providerThreadId = 'provider-' + threadId;
  const providerTurnId = 'provider-turn-' + threadId;
  const base = { threadId, runId, status: 'completed', startedAt: at, completedAt: at, providerThreadId, providerTurnId };
  const node = (id: string, parentNodeId: string | null, kind: string, overrides: object) => ({
    id: 'node-' + id, threadId, occurredAt: at, type: 'node.updated',
    payload: { ...base, id, parentNodeId, rootNodeId: rootId, kind, countsForRun: !nativeChild && kind === 'root_turn',
      nativeItemRef: null, runtimeRequestId: null, checkpointScopeId: null, ...overrides },
  });
  const run = { id: 'created-' + runId, threadId, occurredAt: at, type: 'run.created', payload: {
    id: runId, threadId, ordinal: 1, providerInstanceId: 'codex', modelSelection: { instanceId: 'codex', model: 'fixture' },
    providerThreadId, userMessageId: 'prompt-' + threadId, rootNodeId: rootId, activeAttemptId: null, status: 'completed',
    requestedAt: at, startedAt: at, completedAt: at, checkpointId: null, contextHandoffId: null,
  } };
  // A running turn has not ended. Its run and root carry no completion time.
  const ended = turn === 'running' ? { status: 'running', completedAt: null } : { status: turn };
  const runEvent = { ...run, payload: { ...run.payload, ...ended } };
  return [thread, ...(nativeChild ? [] : [runEvent]), node(rootId, null, 'root_turn', { ...(nativeChild ? {} : { providerTurnId: null }), ...ended }),
    ...definitions.flatMap(({ id, body, changes, item, tool }, index) => {
      const toolId = 'tool-' + threadId + '-' + id;
      const nativeItemRef = { driver: 'codex', nativeId: toolId, strength: 'strong' };
      return [node(toolId, rootId, 'tool_call', { nativeItemRef, ...tool }), {
        id: 'written-' + threadId + '-' + id, threadId, occurredAt: at, type: 'turn-item.updated',
        payload: { ...base, id: threadId + '-' + id, nodeId: toolId, nativeItemRef, parentItemId: null, title: null,
          ordinal: index + 1, updatedAt: at, type: 'file_change', fileName: filePath, diffStr: body,
          changes: changes ?? [{ operation: 'update', path: filePath }], ...item },
      }];
    })];
}

const t3Options = { timeout: 60_000 };
test.skipIf(!process.env.T3_ROOT)('the lineage operation joins canonical T3 edits to an exact native range in a real checkout', t3Options, async t => {
  const projectId = 'code-lineage';
  const release = traceDecayRelease('https://fixture.invalid/mf-manifest.json', '/fixture/mf-manifest.json');
  const host = await fixtureHost(t, projectId, release);
  gitInit(host.workspaceRoot);
  const sourcePath = join(host.workspaceRoot, filePath);
  await writeFile(sourcePath, source);
  const childScope = threadScope(host.environmentId, projectId, 'child');
  const parentScope = { ...childScope, threadId: ThreadId.make('parent') };
  const reader = createReader({ projectId, workspaceRoot: host.workspaceRoot }, nativeAddon);
  t.onTestFinished(() => reader.close());
  const worker: Worker = (workerId, resourceId, request, repository) => Effect.promise(async (): Promise<Json> => {
    assert.deepEqual([workerId, resourceId], ['project', 'engine']);
    assert.ok(repository === undefined || repository === 'registered-folder');
    assert.doesNotMatch(JSON.stringify(request), /older|separate|prompt/);
    return frame(await reader.query(null, request));
  });
  const patchWithOnlyAdjacentEdit = '@@ -3,4 +3,4 @@\n }\n export function adjacent() {\n-  return "earlier";\n+  return "separate";\n }\n';
  const wrongFile = 'src/other.ts';
  const childEvents = evidenceEvents(host, projectId, 'child', [
    { id: 'owned', body: bodyPatch() },
    { id: 'absolute', body: bodyPatch(), changes: [{ operation: 'update', path: sourcePath }] },
    { id: 'older', body: bodyPatch('older2') },
    { id: 'unicode-record', body: bodyPatch('🧪'.repeat(4_500)), item: { title: '🧪'.repeat(4_500) } },
    { id: 'moved-lines', body: bodyPatch('saved', 2) },
    { id: 'adjacent-context', body: patchWithOnlyAdjacentEdit },
    { id: 'failed', body: bodyPatch(), tool: { status: 'failed' } },
    { id: 'declined', body: bodyPatch(), item: { toolNonExecutionKind: 'declined' } },
    { id: 'foreign-tool', body: bodyPatch(), item: { nodeId: 'tool-parent-independent' } },
    { id: 'orphan', body: bodyPatch(), tool: { parentNodeId: 'missing-root' } },
    { id: 'cycle', body: bodyPatch(), tool: { parentNodeId: 'tool-child-cycle' } },
    { id: 'multi', body: filePatch(wrongFile, wrongFile, bodyPatch()) + filePatch(filePath, filePath, bodyPatch('earlier')),
      changes: [{ operation: 'update', path: wrongFile }, { operation: 'update', path: filePath }] },
    { id: 'rename', body: bodyPatch(), changes: [{ operation: 'update', path: filePath, oldPath: 'src/old.ts' }] },
    { id: 'delete', body: ['--- ' + filePath, '+++ /dev/null', '@@ -1 +0,0 @@', '-deleted', ''].join('\n'),
      changes: [{ operation: 'delete', path: filePath }] },
  ], { nativeChild: true });
  const latest = childEvents.at(-1);
  assert.ok(latest);
  const checkpoint = { ...latest, id: 'checkpoint-written', payload: { ...latest.payload,
    id: 'checkpoint-item', type: 'checkpoint', checkpointId: 'checkpoint', scopeId: 'checkpoint-scope',
    files: [{ path: filePath, kind: 'modified', additions: 1, deletions: 1 }],
  } };
  await host.run(Effect.gen(function* () {
    yield* host.createProject;
    const sink = yield* host.Sink.EventSinkV2;
    yield* sink.write({ events: [
      ...evidenceEvents(host, projectId, 'parent', [{ id: 'independent', body: bodyPatch() }]),
      ...evidenceEvents(host, projectId, 'live', [{ id: 'in-turn', body: bodyPatch() }], { turn: 'running' }),
      ...evidenceEvents(host, projectId, 'stopped', [{ id: 'in-turn', body: bodyPatch() }], { turn: 'interrupted' }),
      ...childEvents, checkpoint,
    ] });
    const evidenceHost = yield* host.Evidence.FeatureEvidenceHost;
    let current = true;
    const bind = (scope: typeof childScope): Evidence => evidenceHost.bind({ version: '3', scope, isCurrent: Effect.sync(() => current) });
    const evidence = bind(childScope);
    // The handler's optional host services are not under test.
    const invoke = (input: object, supplied = evidence, query: Query = worker) => codeLineage.handle(input as Parameters<typeof codeLineage.handle>[0]).pipe(
      Effect.provideService(FeatureEvidence, supplied),
      Effect.provideService(FeatureInvocation, {
        scope: childScope, principal: { sessionId: 'fixture' }, queryProjectWorker: query as Worker,
        readThreadContext: Effect.die('unexpected readThreadContext'), readDomainSnapshot: () => Effect.die('unexpected domain read'),
      }),
    ) as Effect.Effect<unknown, Refusal>;
    assert.deepEqual([readCodeLineage.localId, readCodeLineage.version, readCodeLineage.scope, readCodeLineage.access],
      ['code-lineage', '1', 'thread', 'read']);
    const raw = yield* invoke({ filePath, symbol: 'target' });
    assert.ok(isFrame(raw));
    const result = decodeResult(raw);
    const byId = Object.fromEntries(result.edits.map(edit => [edit.itemId, edit]));
    const edited = (id: string) => {
      const found = byId[id];
      assert.ok(found, id);
      return found;
    };
    assert.equal(result.sourceDigest, digest(source));
    assert.deepEqual(result.symbols.map(row => [row.name, row.startLine, row.endLine]), [['target', 1, 3]]);
    assert.deepEqual(Object.keys(byId).sort(), ['child-absolute', 'child-delete', 'child-moved-lines', 'child-multi', 'child-older', 'child-owned', 'child-rename', 'child-unicode-record']);
    assert.deepEqual(edited('child-owned').owner, { threadId: 'child', rootNodeId: 'root-child', toolNodeId: 'tool-child-owned',
      providerThreadId: 'provider-child', providerTurnId: 'provider-turn-child' });
    assert.equal(edited('child-owned').run, null);
    assert.deepEqual(edited('child-owned').hunks, [{ state: 'matched', before: [{ startLine: 2, endLine: 2 }],
      after: [{ startLine: 2, endLine: 2 }], symbolChanges: [{ line: 2, startColumn: 10, endColumn: 15,
        symbolIds: [result.symbols[0]?.id] }] }]);
    for (const id of ['child-moved-lines', 'child-multi', 'child-older', 'child-unicode-record']) {
      assert.equal(edited(id).hunks[0]?.state, 'historical');
      assert.deepEqual(edited(id).hunks[0]?.symbolChanges, []);
    }
    assert.equal(edited('child-delete').hunks[0]?.state, 'deleted');
    assert.equal(edited('child-rename').hunks[0]?.state, 'renamed');
    assert.ok(result.coverage.gaps.includes('checkpoint-observation'), JSON.stringify(result.coverage));
    assert.ok(result.coverage.gaps.includes('execution-unverified'));
    assert.doesNotMatch(JSON.stringify(result), /older2|separate|prompt-/);

    const parent = yield* queryCodeLineage({ filePath }, bind(parentScope), parentScope, worker);
    assert.deepEqual(parent.edits.map(({ itemId, run }) => [itemId, run]), [['parent-independent', { id: 'run-parent', status: 'completed' }]]);
    // A thread reading its own turn sees edits whose tool calls finished while the turn still runs.
    const liveScope = { ...childScope, threadId: ThreadId.make('live') };
    const live = yield* queryCodeLineage({ filePath }, bind(liveScope), liveScope, worker);
    assert.deepEqual(live.edits.map(({ itemId, run }) => [itemId, run]), [['live-in-turn', { id: 'run-live', status: 'running' }]]);
    assert.equal(live.edits[0]?.hunks[0]?.state, 'matched');
    const stoppedScope = { ...childScope, threadId: ThreadId.make('stopped') };
    const stopped = yield* queryCodeLineage({ filePath }, bind(stoppedScope), stoppedScope, worker);
    assert.deepEqual(stopped.edits, []);
    assert.ok(stopped.coverage.gaps.includes('execution-unverified'));
    const denied = yield* invoke({ filePath }, bind(parentScope)).pipe(Effect.flip);
    assert.equal(denied.reason, 'invalid-scope');
    const invalid = yield* invoke({ filePath, threadId: 'parent' }).pipe(Effect.flip);
    assert.equal(invalid.reason, 'invalid-input');
    const advertised: Evidence = { ...evidence, readWorkspaceWithRepositories: evidence.readWorkspace.pipe(Effect.map(info => ({
      ...info, repositories: [{ id: 'registered-folder', name: 'Registered folder', root: host.workspaceRoot }],
    }))) };
    const unknownFolder = yield* invoke({ filePath, repository: 'unregistered' }, advertised).pipe(Effect.flip);
    assert.equal(unknownFolder.reason, 'invalid-scope');
    const { readWorkspaceWithRepositories: _grant, ...withoutGrant } = advertised;
    const refused = yield* invoke({ filePath, repository: 'registered-folder' }, {
      ...withoutGrant, readWorkspace: advertised.readWorkspaceWithRepositories!,
    }).pipe(Effect.flip);
    assert.equal(refused.reason, 'unavailable');
    assert.equal(decodeResult(yield* invoke({ filePath, repository: 'registered-folder' }, advertised)).repository, 'registered-folder');

    const checkoutChanged: Evidence = { ...evidence, readChanges: input => evidence.readChanges(input).pipe(
      Effect.map(changes => double<Effect.Success<ReturnType<Evidence['readChanges']>>>({ ...changes, items: [...changes.items, { sequence: changes.throughSequence,
        subject: 'thread', eventType: 'thread.metadata-updated', entityId: childScope.threadId }] })),
    ) };
    const unbound = decodeResult(yield* invoke({ filePath, symbol: 'target' }, checkoutChanged));
    const formerlyMatched = unbound.edits.find(row => row.itemId === 'child-owned');
    assert.equal(formerlyMatched?.hunks[0]?.state, 'unknown');
    assert.deepEqual(formerlyMatched?.hunks[0]?.symbolChanges, []);
    assert.ok(unbound.coverage.gaps.includes('checkout-unverified'));
    // A full path names its checkout by itself. T3 renames a thread during its first turn, which changes nothing here.
    assert.equal(unbound.edits.find(row => row.itemId === 'child-absolute')?.hunks[0]?.state, 'matched');

    const failedGrant = yield* invoke({ filePath }, evidence, () => Effect.fail(new FeatureDomainReadError({ reason: 'unavailable' })))
      .pipe(Effect.flip);
    assert.equal(failedGrant.reason, 'unavailable');
    const staleRecord: Evidence = { ...evidence, readRecord: input => evidence.readRecord(input).pipe(
      Effect.map(record => ({ ...record, revision: 'changed' }))),
    };
    const failedRecord = yield* invoke({ filePath }, staleRecord).pipe(Effect.flip);
    assert.equal(failedRecord.reason, 'stale');
    let revisionChanged = false;
    const changed: Evidence = { ...evidence, readWorkspace: evidence.readWorkspace.pipe(
      Effect.map(info => revisionChanged ? { ...info, revision: 'changed' } : info),
    ) };
    const failedRevision = yield* invoke({ filePath }, changed, (...args) => worker(...args).pipe(
      Effect.tap(() => Effect.sync(() => { revisionChanged = true; }))),
    ).pipe(Effect.flip);
    assert.equal(failedRevision.reason, 'stale');
    const revoked = yield* invoke({ filePath }, evidence, (...args) => worker(...args).pipe(
      Effect.tap(() => Effect.sync(() => { current = false; }))),
    ).pipe(Effect.flip);
    assert.equal(revoked.reason, 'stale');
  }), host.infrastructure);
});

test('lineage refuses a missing checkout grant before reading any workspace or edit history', async () => {
  const scope = threadScope('here', 'project', 'thread');
  const forbidden = Effect.die('Lineage must not inspect evidence without checkout access');
  for (const input of [{ filePath }, { filePath, repository: 'other' }]) {
    await assert.rejects(Effect.runPromise(codeLineage.handle(input).pipe(
      Effect.provideService(FeatureInvocation, double<Invocation>({ scope })),
      Effect.provideService(FeatureEvidence, double<Evidence>({ readWorkspace: forbidden, readWorkspaceWithRepositories: forbidden })),
    ) as Effect.Effect<unknown, Refusal>), error => error instanceof FeatureEvidenceError && error.reason === 'unavailable');
  }
});

test('patch coordinates exclude context and preserve CRLF, Unicode and unterminated lines', () => {
  const patch = '@@ -7,3 +9,3 @@\n same\r\n-old🧪\n+new🧪\r\n tail\n\\ No newline at end of file\n';
  const hunks = patchHunks(patch, '/project', filePath, filePath, true);
  assert.deepEqual(hunks, [{ before: [{ startLine: 8, endLine: 8 }], after: [{ startLine: 10, endLine: 10 }],
    changedLines: [{ line: 10, startColumn: 0, endColumn: 3, inserted: false }], postimage: { startLine: 9, lineCount: 3,
      digest: digest('same\r\nnew🧪\r\ntail') } }]);
  const fakeHeader = '@@ -1 +1 @@\n--- original\n+++ replacement\n';
  assert.equal(patchHunks(fakeHeader, '/project', filePath, filePath, true)?.[0]?.postimage?.digest, digest('++ replacement\n'));
  assert.equal(patchHunks(patch.trimEnd(), '/project', filePath, filePath, true), null);
  assert.equal(patchHunks(bodyPatch() + '@@ -2 +2 @@\n-old\n+overlapping\n', '/project', filePath, filePath, true), null);
  assert.equal(patchHunks('@@ -1 +1 @@\n-same\n+same\n', '/project', filePath, filePath, true), null);
  assert.equal(patchHunks(bodyPatch() + bodyPatch(), '/project', filePath, filePath, true), null);
  assert.equal(patchHunks(filePatch('elsewhere.ts', 'elsewhere.ts', bodyPatch()), '/project', filePath, filePath, true), null);
  const nested = filePatch('nested/' + filePath, 'nested/' + filePath, bodyPatch());
  assert.equal(patchHunks(nested, '/project/nested', filePath, filePath, true, '/project')?.length, 1);
  assert.equal(patchHunks(filePatch(filePath, filePath, bodyPatch()), '/project/nested', filePath, filePath,
    true, '/project'), null);
  assert.equal(patchHunks(filePatch(filePath, filePath, bodyPatch()) + filePatch(filePath, filePath, bodyPatch()),
    '/project', filePath, filePath, true), null);
});

test('native proof distinguishes duplicated, shifted and absent saved lines', async t => {
  await access(nativeAddon);
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-lineage-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  gitInit(root);
  const filePath = 'proof.ts';
  const path = join(root, filePath);
  const reader = createReader({ projectId: 'proof', workspaceRoot: root }, nativeAddon);
  t.onTestFinished(() => reader.close());
  await writeFile(path, 'const duplicate = 1;\r\nconst duplicate = 1;\r\nexport const final = "🧪";');
  const request = { codeLineage: { filePath, postimages: [
    { startLine: 1, lineCount: 1, digest: digest('const duplicate = 1;\r\n') },
    { startLine: 1, lineCount: 1, digest: digest('const duplicate = 1;\n') },
    { startLine: 2, lineCount: 1, digest: digest('export const final = "🧪";') },
    { startLine: 3, lineCount: 1, digest: digest('export const final = "🧪";') },
  ] } };
  const proved = lineageProof(await reader.query(null, request));
  assert.equal(proved.state, 'verified');
  assert.deepEqual(proved.postimages, ['ambiguous', 'historical', 'historical', 'matched']);
  await unlink(path);
  assert.equal(lineageProof(await reader.query(null, request)).state, 'missing');
});


async function lineageHost(t: TestContext, projectId: string) {
  if (process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE) return currentFixtureHost(t, projectId);

  // Source-only runs stage the worker built from this checkout through T3's resource verifier.
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-host-lineage-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const resourceRoot = join(root, 'resources');
  const directory = join(resourceRoot, featureResourceDirectory(identity.pluginId, identity.releaseId));
  await mkdir(directory, { recursive: true });
  const [engine, native] = await Promise.all([bundleWorker(), readFile(nativeAddon)]);
  const compressed = gzipSync(native, { level: 1 });
  const resources: Resource[] = [];
  const staged: [localId: string, kind: string, path: string, contents: string | Buffer, options: object][] = [
    ['engine', 'node-worker', 'engine.mjs', engine, { protocol: 'query-v3' }],
    ['addon', 'data', 'engine.node.gz', compressed, { gzip: { size: native.length, sha256: digest(native) } }],
  ];
  for (const [localId, kind, path, contents, options] of staged) {
    await writeFile(join(directory, path), contents, { mode: 0o400 });
    resources.push({ localId, kind, path, size: contents.length, sha256: digest(contents),
      platforms: [process.platform], architectures: [process.arch], maxInputBytes: 65536, maxFrameBytes: 65536, ...options } as Resource);
  }
  const release = traceDecayRelease('https://fixture.invalid/mf-manifest.json', '/fixture/mf-manifest.json', resources);
  const host = await fixtureHost(t, projectId, release, root);
  const selected = host.Runtime.layerFromSelection({ format: 1, plugins: [{ enabled: true, release }] },
    async () => ({ featurePlugin: { ...featurePlugin,
      projectWorkers: featurePlugin.projectWorkers.map((worker, i) => ({ ...worker, declaration: release.projectWorkers![i] })),
    } })).pipe(
      Layer.provide(Layer.succeed(host.Runtime.FeatureResourceRoots, new Map([[release.pluginId, resourceRoot]]))),
      Layer.provideMerge(host.infrastructure),
    );
  return { ...host, selected };
}

test.skipIf(!process.env.T3_ROOT)('T3 FeatureRuntime invokes the released operation through its actual worker and checkout grant', t3Options, async t => {
  const projectId = 'host-code-lineage';
  const host = await lineageHost(t, projectId);
  const saved = 'export function first(label = "stay") { return label; } export function second() { return first("saved"); }\n';
  const old = saved.replace('"saved"', '"prior"');
  const patch = '@@ -1 +1 @@\n-' + old + '+' + saved;
  const scope = { environmentId: host.environmentId, projectId, threadId: 'work' };
  gitInit(host.workspaceRoot);
  await writeFile(join(host.workspaceRoot, filePath), saved);
  await host.run(Effect.gen(function* () {
    yield* host.createProject;
    const sink = yield* host.Sink.EventSinkV2;
    const added = 'export function added() { return 1; }\n';
    const addPath = 'src/new.ts';
    yield* Effect.promise(() => writeFile(join(host.workspaceRoot, addPath), added));
    const addPatch = '--- /dev/null\n+++ ' + addPath + '\n@@ -0,0 +1 @@\n+' + added;
    yield* sink.write({ events: evidenceEvents(host, projectId, scope.threadId, [
      { id: 'edit', body: patch }, { id: 'create', body: addPatch, changes: [{ operation: 'add', path: addPath }] },
    ]) });
    const runtime = yield* host.Runtime.FeatureRuntime;
    const [plugin] = runtime.catalog;
    assert.equal(plugin.available, true);
    assert.equal(plugin.releaseId, identity.releaseId);
    const lineage = runtime.tools.find((binding: { declaration: { localId: string } }) => binding.declaration.localId === readCodeLineage.localId);
    const forwarded = yield* runtime.invokeTool({
      ...scope, name: lineage.name, peer: { mode: 'incoming' }, requestId: 'peer-lineage', input: { filePath },
    }, host.principal).pipe(Effect.flip);
    assert.equal(forwarded.code, 'forbidden');
    let request = 0;
    const invoke = (input: object, principal = host.principal) => runtime.invoke({ ...identity,
      generation: plugin.generation, requestId: 'lineage-' + ++request, operationId: 'code-lineage',
      operationVersion: '1', scope, input, deadlineMs: 30_000,
    }, principal);
    const wrong = decodeResult((yield* invoke({ filePath, symbol: 'first' })).value);
    assert.deepEqual(wrong.edits, []);
    const result = decodeResult((yield* invoke({ filePath, symbol: 'second' })).value);
    assert.equal(result.coverage.checkout, 'verified');
    assert.equal(result.sourceDigest, digest(saved));
    assert.equal(result.edits[0]?.itemId, 'work-edit');
    assert.equal(result.edits[0]?.hunks[0]?.state, 'matched');
    assert.deepEqual(result.edits[0]?.hunks[0]?.symbolChanges[0]?.symbolIds, [result.symbols[0]?.id]);
    const addition = decodeResult((yield* invoke({ filePath: addPath, symbol: 'added' })).value);
    assert.equal(addition.edits[0]?.action, 'add');
    assert.deepEqual(addition.edits[0]?.hunks[0]?.symbolChanges, [{ line: 1,
      startColumn: addition.symbols[0]?.startColumn, endColumn: addition.symbols[0]?.endColumn,
      symbolIds: [addition.symbols[0]?.id] }]);
    const denied = yield* invoke({ filePath }, { ...host.principal,
      scopes: host.principal.scopes.filter((scope: string) => scope !== AuthFilesystemReadScope),
    }).pipe(Effect.flip);
    assert.equal(denied.code, 'unavailable');
    assert.equal(denied.pluginError, undefined);
  }), host.selected);
});
