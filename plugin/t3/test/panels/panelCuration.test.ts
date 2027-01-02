import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { openPanel, openTools } from '../openPanel.mjs';

type Scope = { environmentId: string; projectId: string; threadId: string };
type Operation = { localId: string; version: string };
type ReadInput = { path: string; digest?: string; worktree?: string; projectRevision?: number };
type VoteInput = { path: string; digest: string; worktree: string; decisionRevision: number; feedbackRevision: number; verdict: 'helpful' | 'unhelpful' | null };
type Read<Input = ReadInput> = { scope: Scope; input: Input };

type Client = {
  availability?: (identity: unknown, operation: Operation) => { available: boolean };
  commandAvailability?: (identity: unknown, domain: string, command: Operation) => { available: boolean };
  invoke: (identity: unknown, operation: Operation, input: ReadInput, options: { scope: Scope }) => Promise<unknown>;
  command?: (identity: unknown, domain: string, command: Operation, input: VoteInput, options: { commandId: string; scope: Scope }) => Promise<unknown>;
};
declare const window: Window & {
  mount: (client: Client, props: {
    scope: Scope;
    activity: { subscribe: (refresh: () => void) => () => void };
    actions: { openRuntimeRequest?: () => Promise<{ status: 'completed' }>; openSource?: () => Promise<{ status: 'completed' }> };
  }) => Promise<void>;
  curationReads: Read[];
  feedbackCommands: (Read<VoteInput> & { domain: string; command: string; commandId: string })[];
  reviewState: 'disabled' | 'ready' | 'stale';
  feedbackEnabled: boolean;
  releaseReceipt: () => void;
  vote: Read<VoteInput>;
  read: Read;
  removed?: boolean;
  changed?: boolean;
};

test.skipIf(!process.env.T3_ROOT)('emitted decision review recovers a lost feedback receipt and withholds stale results', async t => {
    const page = await openPanel(t);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    const scope = { environmentId: 'env', projectId: 'project', threadId: 'thread' };
    const binding = { path: 'src/lib.rs', digest: 'a'.repeat(64), worktree: 'b'.repeat(64) };
    await page.evaluate(async ({ scope, binding }) => {
      window.curationReads = [];
      window.feedbackCommands = [];
      window.reviewState = 'disabled';
      window.feedbackEnabled = true;
      let verdict: VoteInput['verdict'] = null;
      let feedbackRevision = 0;
      await window.mount({
        availability: () => ({ available: window.reviewState !== 'disabled' }),
        commandAvailability: (_identity, _domain, command) =>
          ({ available: command.localId === 'decision-feedback' && window.feedbackEnabled }),
        async command(_identity, domain, command, input, { commandId, scope }) {
          const replayed = window.feedbackCommands.some(request => request.commandId === commandId);
          window.feedbackCommands.push({ domain, command: command.localId, input, commandId, scope });
          if (!replayed) {
            verdict = input.verdict;
            feedbackRevision++;
            if (verdict === 'unhelpful') return { ok: false, commandId, code: 'deadline', uncertain: true };
          } else {
            await new Promise<void>(resolve => { window.releaseReceipt = resolve; });
          }
          return { ok: true, commandId, replayed, revision: feedbackRevision,
            value: { decisionRevision: input.decisionRevision, feedbackRevision, verdict } };
        },
        async invoke(_identity, operation, input, { scope }) {
          if (operation.localId === 'roster') return { ok: true, value: {
            revision: 1, state: 'ready', threads: [], next: null,
          } };
          if (operation.localId === 'decision-curation') {
            window.curationReads.push({ scope, input });
            return { ok: true, value: window.reviewState !== 'ready' ? { state: window.reviewState } : {
              state: 'ready', feedbackRevision, more: false,
              feedback: [{ decisionRevision: 5, verdict }],
              review: [{ decisionRevision: 4, verdict: 'unhelpful' },
                ...(verdict === 'unhelpful' ? [{ decisionRevision: 5, verdict }] : [])],
            } };
          }
          if (operation.localId !== 'impact') return { ok: false, code: 'unavailable', retryable: false };
          return { ok: true, value: { projectRevision: 5, more: false,
            decisions: [
              { ...binding, revision: 5, source: 'matching', note: 'Keep the public interface stable' },
              { ...binding, digest: 'c'.repeat(64), revision: 4, source: 'changed', note: 'Previous snapshot' },
              { ...binding, revision: 3, source: 'matching', note: 'Old inspection only' },
            ].map(item => ({ ...item, authoredAt: '2026-12-12T00:00:00Z', threadId: scope.threadId })),
            analysis: { state: 'ready', ...binding, selection: 'file', generation: 'snapshot', head: null,
              sourceDigest: 'sanitized', reused: false, omitted: 0, symbols: [], callers: [], tests: [],
              coverage: { filesListed: 1, filesIndexed: 1, edgeAbstentions: 0, testProviderState: 'ready' } },
          } };
        },
      }, { scope, activity: { subscribe: () => () => {} }, actions: {} });
    }, { scope, binding });

    await openTools(page);
    const disclosure = page.getByText('Code impact and decisions', { exact: true });
    const queue = page.getByRole('region', { name: 'Decisions to review' });
    const feedback = page.getByRole('group', { name: 'Feedback for decision 5' });
    const inspect = page.getByRole('button', { name: 'Inspect', exact: true });
    const review = page.getByRole('button', { name: 'Review decisions', exact: true });
    await disclosure.waitFor();
    assert.deepEqual(await page.evaluate(() => window.curationReads), []);
    await disclosure.click();
    await page.getByLabel('Repository path').fill(binding.path);
    await inspect.click();
    await page.getByText('Keep the public interface stable').waitFor();
    assert.equal(await review.count(), 0);
    await page.evaluate(() => { window.reviewState = 'ready'; });
    await inspect.click();
    await review.waitFor();
    assert.deepEqual(await page.evaluate(() => window.curationReads), []);
    await review.click();
    await feedback.getByRole('button', { name: 'Unhelpful', exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.curationReads), [{ scope, input: binding }]);
    assert.equal(await page.getByRole('group', { name: 'Feedback for decision 4' }).count(), 0);
    assert.equal(await page.getByRole('group', { name: 'Feedback for decision 3' }).count(), 0);
    assert.equal(await queue.getByText('Previous snapshot').count(), 0);

    await feedback.getByRole('button', { name: 'Unhelpful', exact: true }).click();
    await page.getByText(/Feedback status unknown/).waitFor();
    assert.equal(await queue.count(), 0);
    assert.equal(await page.getByLabel('Repository path').isDisabled(), true);
    await page.getByRole('button', { name: 'Retry same feedback' }).click();
    await page.waitForFunction(() => Boolean(window.releaseReceipt));
    await disclosure.click();
    assert.equal(await page.locator('.td-impact').first().evaluate(element => (element as HTMLDetailsElement).open), false);
    await page.evaluate(() => window.releaseReceipt());
    await page.waitForFunction(() => document.querySelector<HTMLFieldSetElement>('.td-impact fieldset')?.disabled === false);
    await disclosure.click();
    await review.waitFor();
    assert.equal(await page.evaluate(() => window.curationReads.length), 1);
    assert.equal(await queue.count(), 0);
    const commands = await page.evaluate(() => window.feedbackCommands);
    assert.equal(commands.length, 2);
    assert.ok(commands[0]?.commandId);
    assert.deepEqual(commands[1], commands[0]);
    assert.deepEqual(commands[0].input, { ...binding, decisionRevision: 5, feedbackRevision: 0, verdict: 'unhelpful' });

    await review.click();
    await queue.getByText('Keep the public interface stable').waitFor();
    assert.equal(await feedback.getByRole('button', { name: 'Unhelpful', exact: true }).getAttribute('aria-pressed'), 'true');
    await feedback.getByRole('button', { name: 'Clear feedback' }).click();
    await page.getByText('Feedback cleared.', { exact: true }).waitFor();
    await queue.getByText('No flagged decisions in this inspection.').waitFor();
    const clear = await page.evaluate(() => window.feedbackCommands.at(-1));
    assert.ok(clear);
    assert.notEqual(clear.commandId, commands[0].commandId);
    assert.deepEqual(clear.input, { ...binding, decisionRevision: 5, feedbackRevision: 1, verdict: null });

    await page.evaluate(() => { window.reviewState = 'stale'; });
    await page.getByRole('button', { name: 'Refresh decision review' }).click();
    await page.getByText(/The review is out of date. Inspect the file again/).waitFor();
    assert.equal(await queue.count(), 0);
    assert.equal(await feedback.count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Clear feedback' }).count(), 0);
    assert.equal(await page.getByText('Keep the public interface stable').count(), 0);
    assert.deepEqual(errors, []);
  }, 60000);

test.skipIf(!process.env.T3_ROOT)('review reaches a matching decision behind four newer decisions from another worktree', async t => {
    const page = await openPanel(t);
    const scope = { environmentId: 'env', projectId: 'project', threadId: 'thread' };
    const binding = { path: 'src/lib.rs', digest: 'a'.repeat(64), worktree: 'b'.repeat(64) };
    await page.evaluate(async ({ scope, binding }) => {
      const decision = { ...binding, revision: 1, source: 'matching', note: 'Preserve the fallback',
        authoredAt: '2026-12-12T00:00:00Z', threadId: 'author' };
      let verdict: VoteInput['verdict'] = 'unhelpful';
      let feedbackRevision = 1;
      await window.mount({
        availability: (_identity, operation) => ({ available: operation.localId === 'decision-curation' }),
        commandAvailability: (_identity, _domain, command) => ({ available: command.localId === 'decision-feedback' }),
        async command(_identity, domain, command, input, { commandId, scope }) {
          window.vote = { scope, input };
          verdict = input.verdict;
          feedbackRevision++;
          return { ok: true, commandId, replayed: false, revision: feedbackRevision,
            value: { decisionRevision: input.decisionRevision, feedbackRevision, verdict } };
        },
        async invoke(_identity, operation, input, { scope }) {
          if (operation.localId === 'roster') return { ok: true, value: {
            revision: 1, state: 'ready', threads: [], next: null,
          } };
          if (operation.localId === 'decision-curation') {
            window.read = { scope, input };
            if (window.removed) return { ok: true, value: {
              state: 'ready', feedbackRevision, more: false, feedback: [], review: [], matches: [],
            } };
            const row = { decisionRevision: 1, verdict };
            return { ok: true, value: {
              state: 'ready', feedbackRevision, more: false, feedback: [row], review: verdict ? [row] : [],
              matches: [window.changed ? { ...decision, digest: 'd'.repeat(64) } : decision],
            } };
          }
          if (operation.localId !== 'impact') return { ok: false, code: 'unavailable', retryable: false };
          return { ok: true, value: { projectRevision: 5, more: true,
            decisions: [5, 4, 3, 2].map(revision => window.removed && revision === 2
              ? { ...decision, revision }
              : { ...decision, revision, worktree: 'c'.repeat(64), source: 'other-worktree', note: 'Other checkout ' + revision }),
            analysis: { state: 'ready', ...binding, selection: 'file', generation: 'snapshot', head: null,
              sourceDigest: 'sanitized', reused: false, omitted: 0, symbols: [], callers: [], tests: [],
              coverage: { filesListed: 1, filesIndexed: 1, edgeAbstentions: 0, testProviderState: 'ready' } },
          } };
        },
      }, { scope, activity: { subscribe: () => () => {} }, actions: {} });
    }, { scope, binding });

    await openTools(page);
    await page.getByText('Code impact and decisions', { exact: true }).click();
    await page.getByLabel('Repository path').fill(binding.path);
    await page.getByRole('button', { name: 'Inspect', exact: true }).click();
    await page.getByText('Other checkout 5').waitFor();
    assert.equal(await page.getByText('Preserve the fallback').count(), 0);
    await page.getByRole('button', { name: 'Review decisions', exact: true }).click();
    const queue = page.getByRole('region', { name: 'Decisions to review' });
    await queue.getByText('Preserve the fallback').waitFor();
    assert.deepEqual(await page.evaluate(() => window.read), { scope, input: { ...binding, projectRevision: 5 } });
    assert.equal(await page.getByText(/^Other checkout/).count(), 4);
    assert.equal(await page.getByRole('group', { name: /Feedback for decision/ }).count(), 1);
    await queue.getByRole('button', { name: 'Clear feedback' }).click();
    await queue.getByText('No flagged decisions in this inspection.').waitFor();
    assert.deepEqual(await page.evaluate(() => window.vote), {
      scope, input: { ...binding, decisionRevision: 1, feedbackRevision: 1, verdict: null },
    });
    assert.equal(await page.getByText('Preserve the fallback').count(), 1);
    await page.evaluate(() => { window.changed = true; });
    await page.getByRole('button', { name: 'Refresh decision review' }).click();
    await page.getByText(/The review is out of date/).waitFor();
    assert.equal(await page.getByText('Preserve the fallback').count(), 0);

    // A previously visible matching revision must still be present in the worktree read.
    await page.evaluate(() => { window.removed = true; });
    await page.getByRole('button', { name: 'Inspect', exact: true }).click();
    await page.getByText('Preserve the fallback').waitFor();
    await page.getByRole('button', { name: 'Review decisions', exact: true }).click();
    await page.getByText(/The review is out of date/).waitFor();
    assert.equal(await page.getByText('Preserve the fallback').count(), 0);
  }, 60000);
