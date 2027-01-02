import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { rs, test } from '@rstest/core';
import type { FeatureOperationDeclaration, PluginCommandInput, PluginCommandResult, PluginOperationError, PluginOperationInput, PluginOperationResult } from '@t3tools/contracts';
import type { FeaturePluginIdentity } from '@t3tools/plugin-api/feature';
import type { FeatureCommandOptions, FeatureInvocationOptions, FeatureReadScope, FeatureScope } from '@t3tools/plugin-api/feature-client';
import type { FeaturePluginRelease } from '@t3tools/plugin-api/feature-release';
import type { WorkspaceSourceLocation } from '@t3tools/plugin-api/ui';
import * as Effect from 'effect/Effect';
import { decisionResultKey } from '../../src/decisionSearchSource.ts';
import { workspaceFiles } from '../fixtureHost.mjs';
import { installedHostCode, symbol } from '../hostCodeFixture.mjs';
import { openPanel, openTools } from '../openPanel.mjs';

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
    { scope: FeatureCommandOptions['scope']; input: unknown; commandId: string }, principal: Principal) =>
    Effect.Effect<PluginCommandResult, unknown>;
};
type SourceFiles = {
  readFile: (request: { cwd: string; relativePath: string; includeSourceIdentity: boolean }) => Effect.Effect<{
    relativePath: string; truncated: boolean; contents: string; sourceIdentity: { sha256: string; checkoutDigest: string };
  }, unknown>;
};
type DecisionSearchResult = { decisions: { revision: number; digest: string; threadId: string }[] };
type InvokeFeature = (plugin: FeaturePluginIdentity, operation: string, version: string, input: unknown,
  scope: FeatureReadScope, deadlineMs?: number) => Promise<unknown>;
type CommitFeature = (plugin: FeaturePluginIdentity, domainId: string, commandName: string, commandVersion: string,
  input: unknown, scope: FeatureCommandOptions['scope'], commandId: string) => Promise<unknown>;
type InspectSource = (location: SourceLocation) => Promise<{ status: 'completed' } | { status: 'refused'; reason: 'source-changed' }>;
type BrowserClient = {
  availability: () => { available: boolean };
  commandAvailability: () => { available: boolean };
  invoke: (plugin: FeaturePluginIdentity, operation: Operation, input: unknown, options: FeatureInvocationOptions) => Promise<unknown>;
  command: (plugin: FeaturePluginIdentity, domain: string, command: Operation, input: unknown, options: FeatureCommandOptions) => Promise<unknown>;
};

declare const window: Window & {
  invokeFeature: InvokeFeature;
  commitFeature: CommitFeature;
  inspectSource: InspectSource;
  openedSources: number;
  mount: (client: BrowserClient, props: { scope: FeatureScope; actions: { openSource: InspectSource }; resultKey?: string },
    kind?: string) => Promise<void>;
  showWorkspace: () => Promise<void>;
  showDecision: (resultKey: string) => Promise<void>;
};

test.skipIf(Boolean((!process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE || !process.env.T3_ROOT) &&
    "Requires an installed TraceDecay distribution and T3_ROOT."))('the installed panel inspects a changed file, saves a citation and reopens that decision', async t => {
  const store = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE;
  assert.ok(store, 'Set T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE to the installed canary store.');
  const { environment } = JSON.parse(await readFile(join(store, 'selection.json'), 'utf8'));
  const { plugins }: { plugins: { enabled: boolean; release: FeaturePluginRelease }[] } = JSON.parse(environment.T3CODE_FEATURE_PLUGINS);
  const selected = plugins.find(row => row.enabled && row.release.pluginId === 'tracedecay/workspace');
  assert.ok(selected, 'The canary must select the installed TraceDecay release.');
  const { release } = selected;
  const remote = dirname(join(store, '..', 'public', release.artifacts.web!.entry));
  const { host, scope, workspaceRoot, head, edit, git } = await installedHostCode(t);
  const path = symbol.filePath;
  const note = 'Keep the greeting compatible with existing callers';
  await edit!('draft');
  assert.equal(git(workspaceRoot, 'status', '--short'), 'M ' + path);
  const digest = createHash('sha256').update(await readFile(join(workspaceRoot, path))).digest('hex');
  const page = await openPanel(t, { remote });
  const pageErrors: string[] = [];
  page.on('pageerror', error => pageErrors.push(error.message));

  const files = await workspaceFiles();

  await host.run(Effect.gen(function* () {
    const runtime = yield* (host.Runtime.FeatureRuntime as Effect.Effect<Runtime>);
    const commands = yield* (host.Domain.DomainCommit as Effect.Effect<Commands>);
    const { pluginId, releaseId, hostApiVersion, generation, available } = runtime.catalog[0]!;
    assert.equal(available, true);
    assert.equal(releaseId, release.releaseId);
    const identity = { pluginId, releaseId, hostApiVersion };
    const selection = { ...identity, generation };
    const sourceFiles = yield* (files.WorkspaceFileSystem as Effect.Effect<SourceFiles>);
    const initial = yield* sourceFiles.readFile({ cwd: workspaceRoot, relativePath: path, includeSourceIdentity: true });
    assert.equal(initial.sourceIdentity?.sha256, digest, 'The selected T3 host must verify the saved file digest.');
    assert.match(initial.sourceIdentity.checkoutDigest, /^[0-9a-f]{64}$/);
    const execute = Effect.runPromiseWith(yield* Effect.context());
    let nextRequest = 0;
    const requestId = () => `installed-journey-${++nextRequest}`;
    const opened: (SourceLocation & { text: string })[] = [];
    yield* Effect.promise(async () => {
      const invokeFeature: InvokeFeature = (plugin, operation, version, input, scope, deadlineMs) => {
        assert.deepEqual(plugin, identity);
        return execute(runtime.invoke({ ...selection, operationId: operation, operationVersion: version,
          input, scope, requestId: requestId(), ...(deadlineMs !== undefined && { deadlineMs }),
        }, host.principal).pipe(
          Effect.map(({ value }) => ({ ok: true, value })),
          Effect.catch(error => Effect.succeed({ ok: false, code: error.code, retryable: error.retryable })),
        ));
      };
      await page.exposeFunction('invokeFeature', invokeFeature);
      const commitFeature: CommitFeature = (plugin, domainId, commandName, commandVersion, input, scope, commandId) => {
        assert.deepEqual(plugin, identity);
        return execute(commands.execute({ ...selection, scope, domainId, commandName, commandVersion,
          commandId, requestId: requestId(), input }, host.principal).pipe(
          Effect.map(result => ({ ok: true, ...result })),
        ));
      };
      await page.exposeFunction('commitFeature', commitFeature);
      const inspectSource: InspectSource = async location => {
        assert.equal(location.kind, 'workspace');
        for (const [key, value] of Object.entries(scope)) assert.equal(location[key as keyof FeatureScope], value);
        const file = await execute(sourceFiles.readFile({
          cwd: workspaceRoot, relativePath: location.path, includeSourceIdentity: true,
        }));
        assert.equal(file.relativePath, location.path);
        assert.equal(file.truncated, false);
        assert.equal(file.sourceIdentity.checkoutDigest, location.checkoutDigest);
        if (location.sha256 && location.sha256 !== file.sourceIdentity.sha256)
          return { status: 'refused', reason: 'source-changed' };
        opened.push({ ...location, text: file.contents });
        return { status: 'completed' };
      };
      await page.exposeFunction('inspectSource', inspectSource);
      await page.evaluate(async scope => {
        const client: BrowserClient = {
          availability: () => ({ available: true }),
          commandAvailability: () => ({ available: true }),
          invoke: (plugin, operation, input, options) =>
            window.invokeFeature(plugin, operation.localId, operation.version, input, options.scope, options.deadlineMs),
          command: (plugin, domain, command, input, options) =>
            window.commitFeature(plugin, domain, command.localId, command.version, input, options.scope, options.commandId),
        };
        window.openedSources = 0;
        const openSource = async (location: SourceLocation) => {
          const outcome = await window.inspectSource(location);
          if (outcome.status === 'completed') window.openedSources++;
          return outcome;
        };
        window.showWorkspace = () => window.mount(client, { scope, actions: { openSource } });
        window.showDecision = resultKey => window.mount(client, { scope, resultKey, actions: { openSource } });
        await window.showWorkspace();
      }, scope);

      const button = (name: string) => page.getByRole('button', { name, exact: true });
      const street = page.getByRole('group', { name: 'Walk Bramblewick' });
      await page.locator('.td-town[data-ready=true]').waitFor().catch(async error => {
        console.log(JSON.stringify({ pageErrors, body: (await page.locator('body').innerText()).slice(0, 900) }));
        throw error;
      });
      await button('Walk Bramblewick').click();
      async function reach(name: string) {
        const choices = street.getByRole('combobox', { name: 'Village footpath' });
        const option = choices.getByRole('option', { name, exact: true });
        await option.waitFor({ state: 'attached', timeout: 10000 });
        await choices.selectOption(await option.getAttribute('value'));
        await street.focus();
        try {
          await page.keyboard.down('ArrowUp');
          await page.locator('.td-walk[data-zone="Gate"]').waitFor({ timeout: 17000 });
        } finally {
          await page.keyboard.up('ArrowUp');
        }
      }
      await reach('src');
      // The folder is a neighbourhood. Its gate is open, and the next step right is its first file.
      assert.equal(await street.getByRole('button', { name: 'Enter folder' }).count(), 0);
      await street.getByRole('button', { name: 'Walk to next door' }).waitFor();
      await page.keyboard.press('ArrowRight');
      await street.getByRole('button', { name: 'Inspect file', exact: true }).waitFor({ timeout: 17000 });
      const [kind, , landed] = JSON.parse((await street.getAttribute('data-road'))!);
      assert.deepEqual([kind, landed], ['path', path]);
      assert.equal(await street.getAttribute('data-zone'), 'Gate');
      assert.equal(await street.locator('.td-walk-sign > strong').textContent(), path);
      await street.getByRole('button', { name: 'Enter building', exact: true }).click();
      const directory = street.getByRole('region', { name: 'Indexed symbols' });
      await directory.getByRole('button', { name: /^separate/ }).waitFor({ timeout: 15_000 });
      await directory.getByRole('button', { name: /^greet/ }).click();
      await street.getByText('Static structure · Possible paths', { exact: true }).waitFor();
      await street.getByRole('button', { name: /^return · L2/ }).waitFor();
      await street.getByRole('button', { name: 'Inspect impact' }).click();
      // The tools load their code when they first open.
      await rs.waitFor(async () => assert.match(await page.getByLabel('Symbol (optional)').inputValue(), /greet$/), { timeout: 20_000 });
      await page.getByLabel('Decision for this file').waitFor();
      await page.getByText('Code impact and decisions', { exact: true }).click();
      await page.locator('.td-world-tools > summary').click();
      await street.getByRole('button', { name: 'Street', exact: true }).click();
      const fileDoor = street.getByRole('button', { name: 'Inspect file' });
      await fileDoor.click();
      const field = page.getByLabel('Repository path');
      await field.waitFor();
      assert.equal(await field.inputValue(), path);
      await page.getByLabel('Decision for this file').waitFor();
      assert.equal(opened.length, 0);
      await page.getByText('Code impact and decisions', { exact: true }).click();
      await page.locator('.td-world-tools > summary').click();
      await page.waitForFunction(() => document.activeElement?.classList.contains('td-walk-enter'));
      assert.equal(await fileDoor.evaluate(b => b === document.activeElement), true);
      const returnDeadline = performance.now() + 17_000;
      const returnTimeout = new Error('Walking back through Approach to Market square exceeded 17 seconds');
      const returnTime = () => {
        const remaining = returnDeadline - performance.now();
        if (remaining <= 0) throw returnTimeout;
        return Math.ceil(remaining);
      };
      const walkBack = async () => {
        try {
          await page.keyboard.down('ArrowDown');
          await page.locator('.td-walk[data-zone="Approach"]').waitFor({ timeout: returnTime() });
        } finally {
          await page.keyboard.up('ArrowDown');
        }
        assert.equal(await street.evaluate(element => element === document.activeElement), true);
        await street.getByRole('button', { name: 'Return to square', exact: true }).press('Enter', { timeout: returnTime() });
        await page.locator('.td-walk[data-zone="Market square"]').waitFor({ timeout: returnTime() });
        returnTime();
      };
      let returnTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          new Promise((_, reject) => { returnTimer = setTimeout(() => reject(returnTimeout), returnTime()); }),
          walkBack(),
        ]);
      } finally {
        clearTimeout(returnTimer);
      }
      assert.equal(await street.evaluate(element => element === document.activeElement), true);
      const footpath = street.getByRole('combobox', { name: 'Village footpath' });
      assert.equal(await footpath.inputValue(),
        await footpath.getByRole('option', { name: path, exact: true }).getAttribute('value'));
      await street.getByRole('button', { name: 'Map overview' }).click();
      await street.waitFor({ state: 'detached' });

      const inspect = async () => {
        await openTools(page);
        const field = page.getByLabel('Repository path');
        // The world stays, and so does a tool that was left open.
        if (!await field.isVisible()) await page.getByText('Code impact and decisions', { exact: true }).click();
        await field.fill(path);
        await page.getByLabel('Symbol (optional)').fill(symbol.name);
        await button('Inspect').click();
      };
      await inspect();
      await page.getByText('Tests that may reach this code').waitFor();
      const reachingTest = button('reaches src/reach.test.ts:2');
      await reachingTest.click();
      await page.waitForFunction(() => window.openedSources === 1);
      assert.deepEqual(opened.map(({ path, line, text }) => [path, line, text.split('\n')[line! - 1]]),
        [['src/reach.test.ts', 2, 'export function reaches() { caller(); }']]);

      await page.getByLabel('Decision for this file').fill(note);
      await button('Save decision').click();
      await page.getByText('Decision saved against this snapshot.', { exact: true }).waitFor();
      await button('Open cited file').click();
      await page.waitForFunction(() => window.openedSources === 2);
      assert.equal(opened.at(-1)!.sha256, digest);
      assert.match(opened.at(-1)!.text, /return "draft"/);

      const decision = await execute(runtime.invoke({ ...selection, scope,
        operationId: 'decision-search', operationVersion: '1', requestId: requestId(),
        input: { query: note, limit: 1 }, deadlineMs: 30_000,
      }, host.principal));
      const { revision, digest: savedDigest, threadId } = (decision.value as DecisionSearchResult).decisions[0]!;
      assert.equal(savedDigest, digest);
      assert.equal(threadId, scope.threadId);
      await page.evaluate(resultKey => window.showDecision(resultKey), decisionResultKey(path, revision));
      const saved = page.getByRole('region', { name: 'Saved decision' });
      await saved.getByText(note, { exact: true }).waitFor();
      await saved.getByText(/Source unverified/).waitFor();
      await saved.getByRole('button', { name: 'Open cited file' }).click();
      await page.waitForFunction(() => window.openedSources === 3);
      assert.deepEqual(opened.at(-1), opened.at(-2));

      await page.evaluate(() => window.showWorkspace());
      await inspect();
      await button('Open cited file').waitFor();
      await edit!('newer');
      assert.equal(git(workspaceRoot, 'rev-parse', 'HEAD'), head);
      await button('Open cited file').click();
      await page.getByText(/source changed since inspection/).waitFor();
      assert.equal(opened.length, 3);
      assert.equal(await button('Open cited file').count(), 0);
      assert.equal(await page.getByText(/^Source matches/).count(), 0);
      await button('Open current file without a line').click();
      await page.waitForFunction(() => window.openedSources === 4);
      assert.equal(opened.at(-1)!.sha256, undefined);
      assert.equal(opened.at(-1)!.line, undefined);
      assert.match(opened.at(-1)!.text, /return "newer"/);
      await button('Inspect').click();
      await page.getByText(note, { exact: true }).waitFor();
      await page.getByText(/^Source changed ·/).waitFor();
      assert.equal(await button('Open cited file').count(), 0);
      await page.evaluate(resultKey => window.showDecision(resultKey), decisionResultKey(path, revision));
      await saved.getByRole('button', { name: 'Open cited file' }).click();
      await saved.getByText(/no longer matches this citation/).waitFor();
      assert.equal(opened.length, 4);
      assert.deepEqual(pageErrors, []);
    });
  }).pipe(Effect.provide(files.layer)));
}, 90_000);
