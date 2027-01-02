import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { openPanel, openTools } from '../openPanel.mjs';

type Scope = { environmentId: string; projectId: string; threadId: string };
type Operation = { localId: string; version: string };

type Client = {
  availability?: (identity: unknown, operation: Operation) => { available: boolean };
  commandAvailability?: (identity: unknown, domain: string, command: Operation) => { available: boolean };
  invoke: (identity: unknown, operation: Operation, input: { path: string }, options: { scope: Scope }) => Promise<unknown>;
  command?: (identity: unknown, domain: string, command: Operation, input: { path: string; revision: number; projectRevision: number }, options: { commandId: string; scope: Scope }) => Promise<unknown>;
};
declare const window: Window & {
  mount: (client: Client, props: {
    scope: Scope;
    activity: { subscribe: (refresh: () => void) => () => void };
    actions: { openRuntimeRequest?: () => Promise<{ status: 'completed' }>; openSource?: () => Promise<{ status: 'completed' }> };
  }) => Promise<void>;
  commands: { domain: string; command: string; version: string; input: unknown; commandId: string; scope: Scope }[];
  reads: number;
};

test.skipIf(!process.env.T3_ROOT)('emitted decision panel retracts one decision, retries the same command and drops the stale report', async t => {
    const page = await openPanel(t);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.evaluate(async () => {
      const scope = { environmentId: 'env', projectId: 'project', threadId: 'thread' };
      window.commands = [];
      window.reads = 0;
      const decision = (revision: number) => ({
        path: 'src/lib.rs', digest: 'a'.repeat(64), worktree: 'b'.repeat(64), note: 'Decision ' + revision,
        revision, threadId: 'thread', authoredAt: '2026-12-12T00:00:00Z', source: 'matching',
      });
      await window.mount({
        availability: () => ({ available: false }),
        commandAvailability: (_identity, _domain, command) => ({ available: command.localId === 'retract' }),
        async command(_identity, domain, command, input, { commandId, scope }) {
          const replayed = window.commands.some(entry => entry.commandId === commandId);
          window.commands.push({ domain, command: command.localId, version: command.version, input, commandId, scope });
          if (!replayed) return { ok: false, commandId, code: 'deadline', uncertain: true };
          return { ok: true, commandId, replayed, revision: 1, value: { projectRevision: input.projectRevision + 1 } };
        },
        async invoke(_identity, operation, input) {
          if (operation.localId === 'roster')
            return { ok: true, value: { revision: 1, state: 'ready', next: null, threads: [] } };
          if (operation.localId !== 'impact') return { ok: false, code: 'unavailable', retryable: false };
          window.reads++;
          return { ok: true, value: { decisions: [decision(2), decision(1)], more: false, projectRevision: 4, analysis: {
            state: 'ready', path: input.path, selection: 'file', generation: 'sample', head: null,
            digest: 'a'.repeat(64), worktree: 'b'.repeat(64), sourceDigest: 'sanitized', reused: false,
            omitted: 0, symbols: [], callers: [], tests: [], coverage: {
              state: 'partial', scope: 'supplied_files', relationSemantics: 'static_candidates',
              filesListed: 1, filesIndexed: 1, filesUnsupported: 0, filesPartial: 0,
              testAttributionLimited: false, testProviderState: 'ready', edgeAbstentions: 0, resultLimitReached: false,
            },
          } } };
        },
      }, {
        scope,
        activity: { subscribe() { return () => {}; } },
        actions: { async openRuntimeRequest() { return { status: 'completed' }; } },
      });
    });
    await openTools(page);
    await page.getByText('Code impact and decisions').click();
    await page.getByLabel('Repository path').fill('src/lib.rs');
    await page.getByRole('button', { name: 'Inspect', exact: true }).click();
    await page.getByText('Decision 1', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Save decision' }).count(), 0);

    await page.getByRole('button', { name: 'Retract decision 1' }).click();
    const confirmation = page.getByRole('group', { name: 'Confirm retraction' });
    assert.match(await confirmation.innerText(), /Retract decision 1 for src\/lib\.rs\?\s+Decision 1\s+[^]*cannot be recalled/);
    assert.equal(await page.getByLabel('Repository path').isDisabled(), true);
    await confirmation.getByRole('button', { name: 'Cancel' }).click();
    assert.equal(await page.evaluate(() => window.commands.length), 0);
    assert.equal(await page.getByLabel('Repository path').isDisabled(), false);
    await page.getByRole('button', { name: 'Retract decision 1' }).click();
    await page.getByRole('button', { name: 'Confirm retraction' }).click();
    await page.getByText(/Retraction status unknown/).waitFor();
    assert.equal(await page.getByLabel('Repository path').isDisabled(), true);
    assert.equal(await page.getByRole('button', { name: 'Retract decision 2' }).count(), 0);
    await page.getByRole('button', { name: 'Retry same retraction' }).click();
    await page.getByText(/Decision retracted/).waitFor();
    assert.equal(await page.getByText('Decision 1', { exact: true }).count(), 0);
    assert.equal(await page.getByLabel('Repository path').isDisabled(), false);

    const commands = await page.evaluate(() => window.commands);
    assert.equal(commands.length, 2);
    assert.ok(commands[0]);
    assert.deepEqual(commands[0], commands[1]);
    assert.deepEqual(commands[0].input, { path: 'src/lib.rs', revision: 1, projectRevision: 4 });
    assert.deepEqual([commands[0].domain, commands[0].command, commands[0].version], ['knowledge', 'retract', '1']);
    assert.equal(commands[0].scope.threadId, 'thread');
    assert.deepEqual(errors, []);
  }, 60000);
