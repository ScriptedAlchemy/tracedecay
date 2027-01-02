import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { rs, test } from '@rstest/core';
import { isDeepStrictEqual } from 'node:util';
import type { FeatureOperationDeclaration, PluginCommandInput, PluginCommandResult, PluginOperationError, PluginOperationInput, PluginOperationResult, OrchestrationProjectShell } from '@t3tools/contracts';
import type { FeaturePluginIdentity } from '@t3tools/plugin-api/feature';
import type { FeatureInvocationOptions, FeatureReadScope, FeatureScope } from '@t3tools/plugin-api/feature-client';
import type { FeaturePluginRelease } from '@t3tools/plugin-api/feature-release';
import type { WorkspaceSourceLocation } from '@t3tools/plugin-api/ui';
import type { readCode } from '../../src/codeQueryDefinition.ts';
import type { readImpact, remember as rememberCommand } from '../../src/impact.ts';
import type { projectPlaces, projectSurvey } from '../../src/schema.ts';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import { decisionResultKey } from '../../src/decisionSearchSource.ts';
import { identity as expectedIdentity } from '../../src/schema.ts';
import { serverImports, workspaceFiles } from '../fixtureHost.mjs';
import { installedHostCode, symbol } from '../hostCodeFixture.mjs';
import { openPanel } from '../openPanel.mjs';
import { navigationHost } from '../projectNavigationHost.mjs';

type SourceLocation = Extract<WorkspaceSourceLocation, { kind: 'workspace' }>;
type Operation = Pick<FeatureOperationDeclaration, 'localId' | 'version'>;
type Principal = Awaited<ReturnType<typeof installedHostCode>>['host']['principal'];
type Runtime = {
  catalog: readonly (FeaturePluginIdentity & { generation: string; available: boolean })[];
  invoke: (request: Omit<PluginOperationInput, 'scope' | 'input'> & { scope: FeatureReadScope; input: unknown },
    principal: Principal) => Effect.Effect<PluginOperationResult, PluginOperationError>;
};
type Commands = {
  execute: (request: Omit<PluginCommandInput, 'scope' | 'input' | 'commandId'> &
    { scope: FeatureReadScope; input: unknown; commandId: string }, principal: Principal) =>
    Effect.Effect<PluginCommandResult, unknown>;
};
type SourceFiles = {
  readFile: (request: { cwd: string; relativePath: string; includeSourceIdentity: boolean }) => Effect.Effect<{
    relativePath: string; truncated: boolean; contents: string; sourceIdentity: { sha256: string; checkoutDigest: string };
  }, { _tag: string }>;
};
type ProjectRoute = Pick<FeatureScope, 'environmentId' | 'projectId'>;
type ApprovalOwner = FeatureScope & { kind: 'runtime-request'; requestId: string };
type ProjectStore = { listShells: () => Effect.Effect<readonly OrchestrationProjectShell[], unknown> };
type Projection = {
  getRuntimeRequest: (threadId: string, requestId: string) => Effect.Effect<{ status: string } | undefined, unknown>;
  getTurnItem: (target: { threadId: string; itemId: string }) => Effect.Effect<{ requestId: string }, unknown>;
  getThread: (threadId: string) => Effect.Effect<{ worktreePath: string }, unknown>;
};
type Survey = typeof projectSurvey.output.Type;
type SurveyInput = typeof projectSurvey.input.Type;
type WorldRead = {
  scope: FeatureReadScope;
  op: string;
  input: unknown;
  result?: { ok: true; value: unknown } | { ok: false; code: string; retryable: boolean };
};
type BrowserClient = {
  availability: () => { available: boolean };
  commandAvailability: () => { available: boolean };
  invoke: (identity: FeaturePluginIdentity, operation: Operation, input: unknown, options: FeatureInvocationOptions) => Promise<unknown>;
};

declare const window: Window & {
  invokeWorld: (plugin: FeaturePluginIdentity, scope: FeatureReadScope, operation: string, version: string, input: unknown, deadlineMs?: number) => Promise<unknown>;
  startProjectNavigation: (options: {
    client: BrowserClient;
    scope: ProjectRoute;
    child: FeatureScope;
    release: FeaturePluginRelease;
    catalog: Runtime['catalog'];
    destinations: readonly (OrchestrationProjectShell & { environmentId: string; isScratch: boolean })[];
    grants: Principal['scopes'];
  }) => Promise<void>;
  projectNavigationCapability: (capable: boolean) => void;
  projectRoute: () => ProjectRoute;
  unmount: () => Promise<void>;
  showWorld: () => Promise<void>;
  showSavedDecision: (key: string) => Promise<void>;
  disposeProjectNavigation: () => void;
};

const configureHost = navigationHost();

// The installed remote and T3 services share one store. Project travel uses the
// real host hook/router; source/request callbacks bridge the existing host fixture.
test.skipIf(Boolean((!process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE || !process.env.T3_ROOT) &&
    'Requires an installed TraceDecay distribution and T3_ROOT.'))('the installed world travels between projects and preserves owning approval, source and decision navigation', async t => {
  const store = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE;
  assert.ok(store);
  const selection = JSON.parse(await readFile(join(store, 'selection.json'), 'utf8'));
  const { plugins }: { plugins: { enabled: boolean; release: FeaturePluginRelease }[] } = JSON.parse(selection.environment.T3CODE_FEATURE_PLUGINS);
  const selected = plugins.find(row => row.enabled && row.release.pluginId === expectedIdentity.pluginId);
  assert.ok(selected);
  const { release } = selected;
  const { pluginId, releaseId, hostApiVersion } = release;
  const remote = dirname(join(store, '..', 'public', release.artifacts.web!.entry));
  const { host, scope: root, projectId, workspaceRoot: base, git, scratch } = await installedHostCode(t);
  const otherProject = 'other-host-code';
  const otherCheckout = join(scratch, 'other-project');
  const path = symbol.filePath;
  const otherBytes = 'export function greet() { return "other project"; }\n';
  await mkdir(join(otherCheckout, dirname(path)), { recursive: true });
  await writeFile(join(otherCheckout, path), otherBytes);
  await writeFile(join(otherCheckout, 'README.md'), 'A different registered project.\n');
  git(otherCheckout, 'init', '-qb', 'main');
  git(otherCheckout, 'add', '.');
  git(otherCheckout, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'start');
  await host.run(host.createProjectAt(otherProject, otherCheckout), host.infrastructure);
  const checkout = join(scratch, 'child');
  git(base, 'worktree', 'add', '-qb', 'child', checkout);
  const childBytes = 'export function greet() { return "child bytes"; }\n';
  await writeFile(join(checkout, path), childBytes);
  const child = { ...root, threadId: 'world-child' };
  const childEvent = host.threadCreated(child, { title: 'World Child', branch: 'child',
    worktreePath: checkout,
    lineage: { parentThreadId: root.threadId, relationshipToParent: 'subagent', rootThreadId: root.threadId } });
  const at = childEvent.occurredAt;
  const later = DateTime.add(at, { seconds: 1 });
  const runId = 'world-run';
  const nodeId = 'world-node';
  const event = (id: string, type: string, payload: object, occurredAt = at) => ({ id, type, payload, threadId: child.threadId, runId, occurredAt });
  const item = (id: string, ordinal: number, fields: object, time: typeof at) => event('event-' + id, 'turn-item.updated', {
    id, ordinal, threadId: child.threadId, runId, nodeId, providerThreadId: null,
    providerTurnId: null, nativeItemRef: null, parentItemId: null, title: null,
    startedAt: time, completedAt: time, updatedAt: time, status: 'completed', ...fields,
  }, time);
  const edit = (ordinal: number, time: typeof at) => {
    const tool = 'edit-tool-' + ordinal;
    return [
      event('event-' + tool, 'node.updated', { id: tool, kind: 'tool_call', parentNodeId: nodeId, rootNodeId: nodeId, runId,
        threadId: child.threadId, status: 'completed', countsForRun: false, providerThreadId: null, providerTurnId: null,
        nativeItemRef: null, runtimeRequestId: null, checkpointScopeId: null, startedAt: time, completedAt: time }, time),
      item('child-edit-' + ordinal, ordinal, { type: 'file_change', nodeId: tool, fileName: path, changes: [{ operation: 'update', path }] }, time),
    ];
  };
  const requests = ['decoy-approval', 'precise-approval'].flatMap((id, index) => [
    event('event-' + id, 'runtime-request.updated', {
      id, nodeId, providerTurnId: null, nativeRequestRef: null, kind: 'command', status: 'pending',
      responseCapability: { type: 'not_resumable', reason: 'Fixture provider stopped' }, createdAt: later, resolvedAt: null,
    }, later),
    item('item-' + id, index + 3, { type: 'approval_request', requestKind: 'command', requestId: id,
      prompt: id, reason: id, status: 'waiting', completedAt: null }, later),
  ]);
  await host.run(Effect.gen(function* () {
    const sink = yield* host.Sink.EventSinkV2;
    yield* sink.write({ events: [childEvent,
      event('run-create', 'run.created', {
        id: runId, threadId: child.threadId, ordinal: 1, providerInstanceId: 'codex', modelSelection: { instanceId: 'codex', model: 'default' },
        providerThreadId: null, userMessageId: 'world-user', rootNodeId: nodeId, activeAttemptId: null,
        status: 'running', requestedAt: at, startedAt: at, completedAt: null, checkpointId: null, contextHandoffId: null,
      }),
      event('node-create', 'node.updated', { id: nodeId, kind: 'root_turn', parentNodeId: null, rootNodeId: nodeId, runId,
        threadId: child.threadId, status: 'running', countsForRun: true, providerThreadId: null, providerTurnId: null,
        nativeItemRef: null, runtimeRequestId: null, checkpointScopeId: null, startedAt: at, completedAt: null }),
      ...edit(1, at),
    ] });
  }), host.infrastructure);

  const page = await openPanel(t, { remote, configureHost });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const projects = await serverImports().load('orchestration-v2/ProjectStore');
  const files = await workspaceFiles();

  await host.run(Effect.gen(function* () {
    const runtime = yield* (host.Runtime.FeatureRuntime as Effect.Effect<Runtime>);
    const projection = yield* (host.Projection.ProjectionStoreV2 as Effect.Effect<Projection>);
    const projectStore = yield* (projects.ProjectStoreV2 as Effect.Effect<ProjectStore>);
    const sink = yield* host.Sink.EventSinkV2;
    const commands = yield* (host.Domain.DomainCommit as Effect.Effect<Commands>);
    const fs = yield* (files.WorkspaceFileSystem as Effect.Effect<SourceFiles>);
    // The worktree is authorized. Its parent is not, even when it addresses the same file.
    const denied = yield* fs.readFile({ cwd: scratch, relativePath: 'child/' + path,
      includeSourceIdentity: true }).pipe(Effect.flip);
    assert.equal(denied._tag, 'WorkspacePathOutsideRootError');
    const initial = yield* fs.readFile({ cwd: checkout, relativePath: path, includeSourceIdentity: true });
    assert.ok(initial.sourceIdentity, 'The selected T3 host must return source identity for the child checkout.');
    const active = runtime.catalog[0]!;
    assert.equal(active.available, true);
    assert.equal(active.releaseId, releaseId);
    const identity = { pluginId, releaseId, hostApiVersion };
    const binding = { ...identity, generation: active.generation };
    const destinations = (yield* projectStore.listShells()).map(project => ({
      ...project, environmentId: host.environmentId, isScratch: false,
    }));
    assert.deepEqual(destinations.map(project => project.id).sort(), [projectId, otherProject].sort());
    const execute = Effect.runPromiseWith(yield* Effect.context());
    let serial = 0;
    const requestId = () => 'world-' + ++serial;
    const invoke = (scope: FeatureReadScope, operationId: string, operationVersion: string, input: unknown, deadlineMs?: number) => execute(runtime.invoke({
      ...binding, scope, operationId, operationVersion, input, requestId: requestId(),
      ...(deadlineMs === undefined ? {} : { deadlineMs }),
    }, host.principal).pipe(
      Effect.map(({ value }) => ({ ok: true as const, value })),
      Effect.catch(error => Effect.succeed({ ok: false as const, code: error.code, retryable: error.retryable })),
    ));
    const approvals: ApprovalOwner[] = [];
    const opened: { location: SourceLocation; digest: string }[] = [];
    const reads: WorldRead[] = [];
    yield* Effect.promise(async () => {
      await page.exposeFunction('invokeWorld', async (plugin: FeaturePluginIdentity, scope: FeatureReadScope, op: string, version: string, input: unknown, deadlineMs?: number) => {
        assert.deepEqual(plugin, identity);
        const read: WorldRead = { scope, op, input };
        reads.push(read);
        read.result = await invoke(scope, op, version, input, deadlineMs);
        return read.result;
      });
      await page.exposeFunction('openExactApproval', (owner: ApprovalOwner, currentRoute: ProjectRoute) => execute(Effect.gen(function* () {
        assert.deepEqual(currentRoute, { environmentId: host.environmentId, projectId });
        assert.deepEqual(owner, { ...child, kind: 'runtime-request', requestId: 'precise-approval' });
        assert.equal(yield* projection.getRuntimeRequest(root.threadId, owner.requestId), undefined);
        assert.equal((yield* projection.getRuntimeRequest(child.threadId, owner.requestId))?.status, 'pending');
        const approval = yield* projection.getTurnItem({ threadId: child.threadId, itemId: 'item-' + owner.requestId });
        assert.equal(approval.requestId, owner.requestId);
        approvals.push(owner);
        return { status: 'completed' };
      })));
      await page.exposeFunction('openOwningFile', (location: SourceLocation, currentRoute: ProjectRoute) => execute(Effect.gen(function* () {
        assert.deepEqual(currentRoute, { environmentId: host.environmentId, projectId });
        assert.equal(location.threadId, child.threadId);
        assert.equal(location.projectId, projectId);
        assert.equal(location.environmentId, child.environmentId);
        const owner = yield* projection.getThread(child.threadId);
        assert.equal(owner.worktreePath, checkout);
        const file = yield* fs.readFile({ cwd: owner.worktreePath, relativePath: location.path, includeSourceIdentity: true });
        assert.deepEqual(file.sourceIdentity, initial.sourceIdentity);
        assert.equal(file.sourceIdentity.checkoutDigest, location.checkoutDigest);
        assert.equal(file.contents, childBytes);
        opened.push({ location, digest: file.sourceIdentity.sha256 });
        return { status: 'completed' };
      })));
      const projectScope = { environmentId: host.environmentId, projectId };
      await page.evaluate(async ({ projectScope, child, release, catalog, destinations, grants }) => {
        const client: BrowserClient = {
          availability: () => ({ available: true }),
          commandAvailability: () => ({ available: false }),
          invoke: (identity, operation, input, options) => window.invokeWorld(identity,
            options.scope, operation.localId, operation.version, input, options.deadlineMs),
        };
        await window.startProjectNavigation({ client, scope: projectScope, child, release, catalog, destinations, grants });
      }, { projectScope, child, release, catalog: runtime.catalog, destinations, grants: host.principal.scopes });
      const button = (name: string) => page.getByRole('button', { name, exact: true });
      const travel = page.getByRole('combobox', { name: 'Project', exact: true });
      await travel.waitFor().catch(async error => {
        console.log(JSON.stringify({ errors, body: (await page.locator('body').innerText()).slice(0, 900) }));
        throw error;
      });
      await travel.getByRole('option', { name: `Fixture · ${otherProject}`, exact: true }).waitFor({ state: 'attached' });
      await page.locator('.td-project-world > .td-squad').waitFor();
      for (const viewport of [{ width: 1280, height: 840 }, { width: 390, height: 844 }]) {
        await page.setViewportSize(viewport);
        for (const capable of [false, true]) {
          await page.evaluate(value => window.projectNavigationCapability(value), capable);
          await page.waitForFunction(capable => document.querySelector<HTMLSelectElement>('.td-project-navigation-controls select')?.disabled === !capable, capable);
          const bounds = await page.locator('.td-project-world').boundingBox();
          assert.ok(bounds && bounds.height > 200 && bounds.width > 200);
          assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= viewport.width + 1);
          assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= viewport.height + 1);
          const controls = await page.locator('.td-project-navigation-controls').boundingBox();
          // The project's row stands above the world, or shares the one row of a thread's tools without covering them.
          const tools = await page.locator('.td-world-toolbar > :is(button, details)').first().boundingBox().catch(() => null);
          assert.ok(controls && (controls.y + controls.height <= bounds.y + 1 || (tools && controls.x + controls.width <= tools.x + 1)));
          assert.equal(await travel.evaluate(element => element.scrollWidth <= element.clientWidth), true);
          if (process.env.TD_MAP_SHOTS) await page.screenshot({
            path: join(process.env.TD_MAP_SHOTS, `project-navigation-${viewport.width}-${capable ? 'enabled' : 'empty'}.png`),
          });
        }
      }
      const visit = async (id: string) => {
        await travel.selectOption(id);
        await button('Visit project').click();
        // Selecting an option alone changes the picker before the host has committed its route.
        await page.waitForFunction(id => window.projectRoute().projectId === id &&
          document.querySelector<HTMLSelectElement>('.td-project-navigation-controls select')?.value === id, id);
        await page.locator('.td-project-world > .td-squad').waitFor();
      };
      const beforeVisit = reads.length;
      await visit(otherProject);
      const destination = await page.evaluate(() => window.projectRoute());
      assert.deepEqual(destination, { environmentId: host.environmentId, projectId: otherProject });
      assert.doesNotMatch(await page.locator('body').innerText(), /World Child|precise-approval|decoy-approval/);
      const scope = { type: 'project' as const, ...destination };
      // The page reads the destination with the scope T3's router gave it. A read the origin
      // started before the route changed can still finish, so count from the first destination read.
      const arrival = await rs.waitFor(() => {
        const arrival = reads.findIndex((read, index) => index >= beforeVisit && read.scope.projectId === otherProject);
        assert.ok(arrival >= beforeVisit, 'the page read the destination after the visit');
        return arrival;
      }, { timeout: 20_000 });
      const pageRead = (op: string) => reads.slice(arrival).find(read => read.op === op && read.result?.ok &&
        (op !== 'project-map' || ((read.input as SurveyInput).directory === '' && (read.input as SurveyInput).offset === 0 && !(read.input as SurveyInput).repository)));
      await rs.waitFor(() => {
        assert.ok(pageRead('roster'), 'the destination page read its roster');
        assert.ok(pageRead('project-map'), 'the destination page surveyed its own root');
      }, { timeout: 20_000 });
      for (const op of ['roster', 'project-map']) assert.deepEqual(pageRead(op)!.scope, scope);
      const surveyed = (pageRead('project-map')!.result as { value: Survey }).value;
      // The same path and symbol exist in both projects and in the child worktree.
      const map = await invoke(scope, 'project-map', '1', { directory: 'src', offset: 0, branches: false }, 20_000);
      assert.equal(map.ok, true);
      const mapped = map.value as Survey;
      assert.ok(mapped.entries.some(entry => entry.path === path));
      const { checkoutId, head } = mapped;
      assert.deepEqual([checkoutId, head], [surveyed.checkoutId, surveyed.head],
        'the destination checkout is the one the page surveyed through the host route');
      assert.notEqual(head, null, 'the destination is surveyed from its Git checkout');
      const search = await invoke(scope, 'project-places', '2', { checkoutId, head, search: symbol.name }, 20_000);
      assert.equal(search.ok, true);
      const places = search.value as Extract<typeof projectPlaces.output.Type, { state: 'search' }>;
      assert.equal(places.state, 'search');
      const hit = places.hits.find(row => row.path === path && row.name === symbol.name);
      assert.equal(hit?.digest, createHash('sha256').update(otherBytes).digest('hex'));
      assert.notEqual(hit!.digest, initial.sourceIdentity.sha256);
      assert.equal(typeof hit!.id, 'string');
      assert.equal(typeof hit!.owner, 'string');
      // Every read the page made after arriving names the destination, never the origin or its child thread.
      assert.deepEqual(reads.slice(arrival).filter(read => !isDeepStrictEqual(read.scope, scope))
        .map(read => [read.op, read.scope]), [], 'no read for another scope while the destination is shown');
      await visit(projectId);
      assert.deepEqual(await page.evaluate(() => window.projectRoute()), projectScope);
      assert.deepEqual(approvals, []);
      assert.deepEqual(opened as readonly unknown[], []);
      // Current-project tools must still work when the host withdraws project travel.
      await page.evaluate(() => window.projectNavigationCapability(false));
      await page.getByText('Other projects can’t be listed right now.').waitFor();
      const attention = page.getByRole('region', { name: 'Attention' });
      const selected = page.getByRole('region', { name: 'Selected agent' });
      const showAttention = async () => {
        await button('Requests').or(attention).first().waitFor();
        if (!await attention.isVisible()) await button('Requests').click();
        await attention.waitFor();
      };
      // Header utilities and observation details must leave the walking controls reachable.
      for (const width of [1280, 1024, 600, 546, 320, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await button('Timeline').click({ trial: true });
        await button('Requests').click({ trial: true });
      }
      // A second edit of the same file and two requests arrive after the return.
      await execute(sink.write({ events: [...edit(2, later), ...requests] }));
      await showAttention();
      const target = attention.getByRole('listitem').filter({ hasText: 'precise-approval' });
      await target.waitFor();
      await page.getByRole('complementary', { name: 'Requests' }).getByRole('button', { name: 'Close details' }).click();
      const canvas = await page.locator('canvas').elementHandle();
      if (await button('Map overview').isVisible()) await button('Map overview').click();
      await button('Replay').click();
      const slider = page.getByRole('slider', { name: 'Replay position' });
      await slider.waitFor();
      assert.equal(await slider.getAttribute('max'), '1');
      assert.equal(await slider.inputValue(), '0');
      await slider.press('End');
      assert.equal(await slider.inputValue(), '1');
      assert.equal(await button('Inspect current file').count(), 0);
      assert.equal(await button('Open request').count(), 0);
      if (process.env.TD_MAP_SHOTS) await page.screenshot({ path: join(process.env.TD_MAP_SHOTS, 'replay.png') });
      await button('Back to live').click();
      await slider.waitFor({ state: 'detached' });
      assert.equal(await canvas.evaluate(node => node === document.querySelector('canvas')), true);
      assert.deepEqual(approvals, []);
      assert.equal(opened.length, 0);
      await showAttention();
      await target.getByRole('button', { name: 'World Child', exact: true }).click();
      await selected.getByText('World Child', { exact: true }).waitFor();
      const exact = target.getByRole('button', { name: 'Open request' });
      await exact.focus();
      await page.keyboard.press('Enter');
      await rs.waitFor(() => assert.deepEqual(approvals, [{ ...child, kind: 'runtime-request', requestId: 'precise-approval' }]));
      // T3 ends a world that stays off screen. Coming back mounts a new one, which leads to the request.
      await page.evaluate(() => window.unmount());
      await attention.waitFor({ state: 'detached' });
      await page.evaluate(() => window.showWorld());
      await page.waitForFunction(() => document.activeElement?.textContent === 'Open request' &&
        document.activeElement.closest('li')?.textContent!.includes('precise-approval'));
      await selected.getByText('World Child', { exact: true }).waitFor();

      const inspect = button('Inspect current file');
      if (await attention.isVisible()) {
        const requestDrawer = page.getByRole('complementary', { name: 'Requests', exact: true });
        await requestDrawer.getByRole('button', { name: 'Close details', exact: true }).click();
      }
      await inspect.click();
      await inspect.waitFor();
      await rs.waitFor(() => assert.equal(opened.length, 1));
      assert.equal(opened[0]!.location.path, path);
      const impact = await invoke(child, 'impact', '1', { path, symbol: 'greet' }, 30_000);
      assert.equal(impact.ok, true);
      const { analysis, projectRevision } = impact.value as typeof readImpact.output.Type;
      assert.equal(analysis.state, 'ready');
      assert.equal(analysis.digest, opened[0]!.digest);
      const code = await invoke(child, 'code-query', '1', { operation: 'tests', symbol: { name: 'greet', filePath: path } }, 30_000);
      assert.equal(code.ok, true);
      assert.ok((code.value as Extract<typeof readCode.output.Type, { nodes: unknown }>).nodes.some(node => node.name === 'reaches'));
      const remember = release.domains!.find(domain => domain.localId === 'knowledge')!.commands.find(command => command.localId === 'remember')!;
      const note = 'Keep the child-owned greeting compatible';
      const saved = await execute(commands.execute({ ...binding, scope: child, domainId: 'knowledge',
        commandName: remember.localId, commandVersion: remember.version, commandId: 'world-remember', requestId: requestId(),
        input: { path, note, digest: analysis.digest, worktree: analysis.worktree, projectRevision },
      }, host.principal));
      const { decisionRevision } = saved.value as typeof rememberCommand.output.Type;
      await page.evaluate(key => window.showSavedDecision(key), decisionResultKey(path, decisionRevision));
      const decision = page.getByRole('region', { name: 'Saved decision' });
      await decision.getByText(note, { exact: true }).waitFor();
      await page.evaluate(() => window.showWorld());
      // The decision led the walker to its file. The map still knows who was selected in the project.
      await button('Map overview').click();
      await button('Agent details').click();
      await selected.getByText('World Child', { exact: true }).waitFor();
      assert.deepEqual(errors, []);
      await page.evaluate(() => window.disposeProjectNavigation());
    });
    for (const id of ['precise-approval', 'decoy-approval']) {
      assert.equal((yield* projection.getRuntimeRequest(child.threadId, id))?.status, 'pending');
    }
  }).pipe(Effect.provide(files.layer)));
}, 150_000);
