import assert from 'node:assert/strict';
import { test, type TestContext } from '@rstest/core';
import { openPanel, openTools } from '../openPanel.mjs';

type Scope = { environmentId: string; projectId: string; threadId: string };
type Operation = { localId: string };
type Client = {
  availability: (identity: unknown, operation: Operation) => { available: boolean };
  commandAvailability: (identity: unknown, domain: string, command: Operation) => { available: boolean };
  invoke: (identity: unknown, operation: Operation, input: { path: string }, options: { signal?: AbortSignal }) => Promise<unknown>;
  command: (identity: unknown, domain: string, command: Operation, input: unknown, options: { commandId: string }) => Promise<unknown>;
};
type JumpRefusal = { status: 'refused'; reason: 'permission-denied' };
declare const window: Window & {
  mount: (client: Client, props: {
    scope: Scope;
    activity: { subscribe: () => () => void };
    actions: { openSource: (request: { path: string }) => Promise<JumpRefusal> };
  }) => Promise<void>;
  replies: {
    review: { signal: AbortSignal | undefined; resolve: (reply: unknown) => void }[];
    jumps: { path: string; resolve: (reply: JumpRefusal) => void }[];
    commands: { id: string; commandId: string; resolve: (reply: unknown) => void }[];
    curation?: (reply: unknown) => void;
  };
};

async function mount(t: TestContext, { verdict = 'unhelpful', deferCuration = false } = {}) {
  const page = await openPanel(t);
  await page.evaluate(async ({ verdict, deferCuration }) => {
    const scope = { environmentId: 'env', projectId: 'project', threadId: 'thread' };
    const digest = 'a'.repeat(64), worktree = 'b'.repeat(64);
    const replies: typeof window.replies = window.replies = { review: [], jumps: [], commands: [] };
    await window.mount({
      availability: () => ({ available: true }),
      commandAvailability: () => ({ available: true }),
      async invoke(_identity, operation, { path }, { signal }) {
        if (operation.localId === 'model-review')
          return new Promise(resolve => replies.review.push({ resolve, signal }));
        if (operation.localId === 'decision-curation') {
          if (deferCuration) return new Promise(resolve => { replies.curation = resolve; });
          return { ok: true, value: {
            state: 'ready', feedback: [{ decisionRevision: 1, verdict }], feedbackRevision: 1, review: [], more: false,
          } };
        }
        if (operation.localId === 'impact') return { ok: true, value: {
          projectRevision: 1, more: false,
          decisions: [{ path, digest, worktree, revision: 1, source: 'matching', note: `Decision for ${path}`,
            threadId: scope.threadId, authoredAt: '2026-12-12T00:00:00Z' }],
          analysis: { state: 'ready', path, digest, worktree, selection: 'file', generation: 'snapshot', head: null,
            sourceDigest: digest, reused: false, omitted: 0, symbols: [], callers: [], tests: [],
            coverage: { filesListed: 1, filesIndexed: 1, edgeAbstentions: 0, testProviderState: 'ready' } },
        } };
        if (operation.localId === 'roster')
          return { ok: true, value: { revision: 1, state: 'ready', next: null, threads: [] } };
        return { ok: false, code: 'unavailable', retryable: false };
      },
      command: (_identity, _domain, command, _input, { commandId }) =>
        new Promise(resolve => replies.commands.push({ id: command.localId, commandId, resolve })),
    }, {
      scope, activity: { subscribe: () => () => {} },
      actions: { openSource: ({ path }) => new Promise(resolve => replies.jumps.push({ path, resolve })) },
    });
  }, { verdict, deferCuration });
  await openTools(page);
  await page.getByText('Code impact and decisions', { exact: true }).click();
  const path = page.getByLabel('Repository path');
  const inspect = async (file: string) => {
    await path.fill(file);
    await page.getByRole('button', { name: 'Inspect', exact: true }).click();
    await page.getByText(`Decision for ${file}`, { exact: true }).waitFor();
  };
  await inspect('a.ts');
  return { page, path, inspect };
}

// Allow work queued by a controlled browser reply to commit before testing what is absent.
const afterReply = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
const hosted = test.skipIf(!process.env.T3_ROOT);

hosted('reopening assisted review starts a fresh read while the cancelled read settles', async t => {
  const { page } = await mount(t);
  await page.getByRole('button', { name: 'Review decisions', exact: true }).click();
  const assisted = page.getByText('Assisted review (optional)', { exact: true });
  await assisted.click();
  await page.getByText('Checking assisted review…', { exact: true }).waitFor();
  await assisted.click();
  await page.waitForFunction(() => window.replies.review[0]?.signal?.aborted);
  await assisted.click();
  const refresh = page.getByRole('button', { name: 'Refresh assisted review' });
  await refresh.waitFor();
  const reads = await page.evaluate(() => {
    window.replies.review[0]?.resolve({ ok: true, value: { state: 'stale' } });
    return window.replies.review.length;
  });
  assert.equal(reads, 2, 'the cancelled transport must not hold the read slot');
  assert.equal(await refresh.isDisabled(), true, 'the first reply cannot release the replacement read');
  await page.evaluate(() => window.replies.review[1]?.resolve({ ok: true, value: { state: 'empty' } }));
  await refresh.and(page.locator('button:enabled')).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Open inspected file' }).count(), 1);
}, 60000);

hosted('a source-open refusal belongs to the inspection that opened the file', async t => {
  const { page, path } = await mount(t);
  await page.getByRole('button', { name: 'Open inspected file' }).click();
  assert.equal(await page.evaluate(() => window.replies.jumps[0]?.path), 'a.ts');
  await path.fill('b.ts');
  assert.equal(await page.getByRole('button', { name: 'Open inspected file' }).count(), 0);
  await page.evaluate(() => window.replies.jumps[0]?.resolve({ status: 'refused', reason: 'permission-denied' }));
  await page.evaluate(afterReply);
  assert.equal(await page.getByText('T3 denied access to this file.', { exact: true }).count(), 0);
}, 60000);

hosted('a retraction holds the inspection until its own reply arrives', async t => {
  const { page, path, inspect } = await mount(t, { verdict: 'irrelevant' });
  await page.getByRole('button', { name: 'Review decisions', exact: true }).click();
  const helpful = page.getByRole('button', { name: 'Helpful', exact: true });
  await helpful.waitFor();
  await page.getByRole('button', { name: 'Retract decision 1' }).click();
  await page.getByRole('button', { name: 'Confirm retraction' }).click();
  await page.getByRole('button', { name: 'Retry same retraction' }).waitFor();
  // A native click on a disabled button is ignored.
  await helpful.evaluate(button => (button as HTMLButtonElement).click());
  const commands = await page.evaluate(() => window.replies.commands.map(command => command.id));
  assert.deepEqual(commands, ['retract'], 'feedback cannot interrupt an outstanding retraction');
  assert.equal(await path.isDisabled(), true);
  await page.evaluate(() => window.replies.commands[0]?.resolve({ ok: true, value: { projectRevision: 2 } }));
  await page.getByText('Decision retracted. Inspect again for the current history.').waitFor();
  assert.equal(await path.isDisabled(), false);
  await inspect('b.ts');
}, 60000);

hosted('a review that was still loading cannot end an outstanding retraction', async t => {
  const { page, path } = await mount(t, { deferCuration: true });
  await page.getByRole('button', { name: 'Review decisions', exact: true }).click();
  await page.getByText('Loading decision review…', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Retract decision 1' }).click();
  await page.getByRole('button', { name: 'Confirm retraction' }).click();
  const retry = page.getByRole('button', { name: 'Retry same retraction' });
  await retry.waitFor();

  // The retraction itself can make the review stale.
  await page.evaluate(() => window.replies.curation?.({ ok: true, value: { state: 'stale' } }));
  await page.evaluate(afterReply);
  assert.equal(await page.getByText('Loading decision review…', { exact: true }).count(), 0);
  assert.equal(await path.isDisabled(), true, 'the retraction still owns the inspection');
  await page.evaluate(() => window.replies.commands[0]?.resolve({ ok: false, code: 'deadline', uncertain: true }));
  await page.getByText(/Retraction status unknown/).waitFor();
  await retry.click();
  await page.waitForFunction(() => window.replies.commands.length === 2);
  const ids = await page.evaluate(() => window.replies.commands.map(command => command.commandId));
  assert.equal(ids[0], ids[1], 'the retry can recover the first receipt');
  await page.evaluate(() => window.replies.commands[1]?.resolve({ ok: true, value: { projectRevision: 2 } }));
  await page.getByText('Decision retracted. Inspect again for the current history.').waitFor();
  assert.equal(await path.isDisabled(), false);
}, 60000);
