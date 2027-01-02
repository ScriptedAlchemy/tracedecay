import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { openPanel, openTools } from '../openPanel.mjs';

type Scope = { environmentId: string; projectId: string; threadId: string };
type Operation = { localId: string; version: string };
type ReviewInput = { verdict?: 'helpful' | 'unhelpful' | null; decisionRevision?: number };
type SummaryInput = { enabled: boolean; includeTools?: boolean };
type Command<Input = ReviewInput> = { domain: string; command: string; input: Input; commandId?: string; scope: Scope };
type ReviewState = {
  verdict: ReviewInput['verdict'];
  feedbackRevision: number;
  modelState: 'empty' | 'pending' | 'uncertain' | 'cancelled' | 'ready' | 'unavailable' | 'selection-unavailable' | 'refused' | 'stale';
  assist: boolean;
  dropFirstRequest: boolean;
  commands: Command[];
  modelReads: { scope: Scope; input: unknown }[];
  interruptAfterDispatch?: boolean;
  refusal?: string;
  retracted?: boolean;
};

type Client<Input> = {
  availability?: (identity: unknown, operation: Operation) => { available: boolean };
  commandAvailability?: (identity: unknown, domain: string, command: Operation) => { available: boolean };
  invoke: (identity: unknown, operation: Operation, input: { ordinal?: number; path?: string }, options: { scope: Scope }) => Promise<unknown>;
  command?: (identity: unknown, domain: string, command: Operation, input: Input, options: { commandId: string; scope: Scope }) => Promise<unknown>;
};
declare const window: Window & {
  mount: <Input>(client: Client<Input>, props: {
    scope: Scope;
    activity: { subscribe: (refresh: () => void) => () => void };
    actions: { openRuntimeRequest?: () => Promise<{ status: 'completed' }>; openSource?: () => Promise<{ status: 'completed' }> };
  }) => Promise<void>;
  s: ReviewState;
  summaryState: { enabled: boolean; reads: number; commands: Command<SummaryInput>[] };
  summaryConsent: { enabled: boolean; configuration?: SummaryInput; commands: Command<SummaryInput>[] };
  invalidate: () => void;
  lookups: { id: string; input: unknown; scope: Scope }[];
  withdrawn?: boolean;
};

test.skipIf(!process.env.T3_ROOT)('emitted assisted review is explicit, recovers a lost receipt, and hides on scope changes', async t => {
    const page = await openPanel(t);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    const scope = { environmentId: 'env', projectId: 'project', threadId: 'thread' };
    const binding = { path: 'src/lib.rs', digest: 'a'.repeat(64), worktree: 'b'.repeat(64) };
    const target = { ...binding, decisionRevision: 5, feedbackRevision: 1 };
    await page.evaluate(async ({ scope, binding }) => {
      const s: ReviewState = window.s = { verdict: 'unhelpful', feedbackRevision: 1, modelState: 'empty', assist: true,
        dropFirstRequest: true, commands: [], modelReads: [] };
      await window.mount<ReviewInput>({
        availability: (_identity, operation) =>
          ({ available: operation.localId === 'model-review' ? s.assist : true }),
        commandAvailability: () => ({ available: true }),
        async command(_identity, domain, command, input, { commandId, scope }) {
          s.commands.push({ domain, command: command.localId, input, commandId, scope });
          const ok = (value: unknown) => ({ ok: true, commandId, replayed: false, revision: s.commands.length, value });
          if (command.localId === 'decision-feedback') {
            s.verdict = input.verdict;
            s.feedbackRevision++;
            return ok({ decisionRevision: input.decisionRevision, feedbackRevision: s.feedbackRevision, verdict: s.verdict });
          }
          if (command.localId === 'request-review') {
            s.modelState = 'pending';
            if (s.dropFirstRequest) {
              s.dropFirstRequest = false;
              return { ok: false, commandId, code: 'deadline', uncertain: true };
            }
            return ok({ state: 'pending' });
          }
          if (command.localId === 'cancel-review') {
            s.modelState = s.interruptAfterDispatch ? 'uncertain' : 'cancelled';
            return ok({ state: 'cancelled' });
          }
          return { ok: false, commandId, code: 'unavailable', retryable: false };
        },
        async invoke(_identity, operation, input, { scope }) {
          if (operation.localId === 'roster') return { ok: true, value: {
            revision: 1, state: 'ready', threads: [], next: null,
          } };
          if (operation.localId === 'decision-curation' && s.retracted) return { ok: true, value: {
            state: 'ready', feedbackRevision: s.feedbackRevision, more: false,
            feedback: [{ decisionRevision: 3, verdict: null }], review: [],
          } };
          if (operation.localId === 'decision-curation') return { ok: true, value: {
            state: 'ready', feedbackRevision: s.feedbackRevision, more: false,
            feedback: [{ decisionRevision: 5, verdict: s.verdict }, { decisionRevision: 3, verdict: null }],
            review: s.verdict === 'unhelpful' ? [{ decisionRevision: 5, verdict: 'unhelpful' }] : [],
          } };
          if (operation.localId === 'generation-models') return { ok: true, value: [
            { instanceId: 'other', model: 'model-b', revision: 'other-account' },
            { instanceId: 'generator', model: 'model-a', revision: 'selected-account' },
          ] };
          if (operation.localId === 'model-review') {
            s.modelReads.push({ scope, input });
            return { ok: true, value: s.modelState === 'ready'
              ? { state: 'ready', recommendation: 'revise', explanation: 'The cited interface was replaced.' }
              : { state: s.modelState, ...(s.modelState === 'refused' && { reason: s.refusal }), ...(s.modelState === 'uncertain' && { attempt: 'previous-attempt' }),
                ...(s.modelState === 'cancelled' && { beforeDispatch: true }) } };
          }
          if (operation.localId !== 'impact') return { ok: false, code: 'unavailable', retryable: false };
          return { ok: true, value: { projectRevision: 5, more: false,
            decisions: [
              { ...binding, revision: 5, source: 'matching', note: 'Keep the public interface stable' },
              { ...binding, revision: 3, source: 'matching', note: 'Prefer small modules' },
            ].map(item => ({ ...item, authoredAt: '2026-12-12T00:00:00Z', threadId: scope.threadId })),
            analysis: { state: 'ready', ...binding, selection: 'file', generation: 'snapshot', head: null,
              sourceDigest: 'sanitized', reused: false, omitted: 0, symbols: [], callers: [], tests: [],
              coverage: { filesListed: 1, filesIndexed: 1, edgeAbstentions: 0, testProviderState: 'ready' } },
          } };
        },
      }, { scope, activity: { subscribe: () => () => {} }, actions: {} });
    }, { scope, binding });

    await openTools(page);
    const state = () => page.evaluate(() => window.s);
    const assistCount = () => page.evaluate(() =>
      [...document.querySelectorAll('summary')].filter(e => e.textContent === 'Assisted review (optional)').length);
    const disclosure = page.getByText('Code impact and decisions', { exact: true });
    const assisted = page.getByText('Assisted review (optional)', { exact: true });
    const feedback = page.getByRole('group', { name: 'Feedback for decision 5' });
    const recommendation = page.getByRole('region', { name: 'Model recommendation' });
    const reviewDecisions = page.getByRole('button', { name: 'Review decisions', exact: true });
    await disclosure.waitFor();
    await disclosure.click();
    await page.getByLabel('Repository path').fill(binding.path);
    await page.getByRole('button', { name: 'Inspect', exact: true }).click();
    await reviewDecisions.click();
    await feedback.waitFor();
    await page.getByRole('group', { name: 'Feedback for decision 3' }).waitFor();
    assert.equal(await assistCount(), 1, 'only the unhelpful verified decision offers assisted review');
    assert.deepEqual((await state()).modelReads, [], 'nothing is read or generated before the operator asks');

    await assisted.click();
    const request = page.getByRole('button', { name: 'Request review', exact: true });
    await request.waitFor();
    assert.deepEqual((await state()).modelReads, [{ scope, input: target }]);
    await page.getByText(/T3 leaves out the file path, contents, and chat history/).waitFor();
    await page.getByText(/provider may charge/).waitFor();
    await page.getByText(/T3 supplies no tools.*built-in tools/).waitFor();
    await page.getByText(/Nothing changes automatically/).waitFor();
    assert.equal((await state()).commands.length, 0);
    await page.getByLabel('Provider instance').selectOption('generator');
    const models = page.getByLabel('Model', { exact: true });
    await models.locator('option[value="model-a"]').waitFor({ state: 'attached' });
    assert.equal(await models.locator('option').count(), 2);
    await models.selectOption('model-a');
    await page.getByLabel('Provider instance').selectOption('other');
    assert.equal(await models.inputValue(), '');
    await models.selectOption('model-b');
    await page.getByLabel('Run with').selectOption('generator');
    await page.getByLabel('Generator instance ID').fill('generator');
    await page.getByLabel('Model name').fill('model-a');
    await page.getByLabel('Run with').selectOption('provider');
    assert.equal(await page.getByLabel('Provider instance').inputValue(), '');
    assert.equal(await models.inputValue(), '');
    await request.click();
    assert.deepEqual((await state()).commands, [], 'switching routes requires a fresh choice');
    await page.getByLabel('Provider instance').selectOption('generator');
    await models.selectOption('model-a');
    await request.click();
    await page.getByText(/Status unknown. Retry the same action/).first().waitFor();
    assert.equal(await feedback.getByRole('button', { name: 'Clear feedback' }).isDisabled(), true);
    assert.equal(await page.getByLabel('Repository path').isDisabled(), true);
    await page.getByRole('button', { name: 'Retry the same request' }).click();
    await page.getByText('A T3 model is reviewing this decision.').waitFor();
    let requests = (await state()).commands.filter(c => c.command === 'request-review');
    assert.equal(requests.length, 2);
    assert.ok(requests[0]);
    assert.deepEqual(requests[1], requests[0]);
    assert.deepEqual(requests[0], { domain: 'decision-review', command: 'request-review', commandId: requests[0].commandId,
      scope, input: { ...target, modelSelection: { instanceId: 'generator', model: 'model-a', source: 'provider', revision: 'selected-account' } } });
    assert.equal(await page.getByLabel('Repository path').isDisabled(), false);

    await page.getByRole('button', { name: 'Stop review' }).click();
    await request.waitFor();
    await page.getByText('Review stopped before sending the note.').waitFor();
    const cancel = (await state()).commands.at(-1);
    assert.ok(cancel);
    assert.equal(cancel.command, 'cancel-review');
    assert.deepEqual(cancel.input, target);
    assert.notEqual(cancel.commandId, requests[0].commandId);

    await page.evaluate(() => { window.s.modelState = 'unavailable'; });
    await page.getByRole('button', { name: 'Refresh assisted review' }).click();
    await page.getByText(/If an earlier request expired/).waitFor();
    assert.equal(await request.count(), 0);
    await page.getByRole('button', { name: 'Stop review' }).click();
    await request.waitFor();
    const expired = (await state()).commands.at(-1);
    assert.ok(expired);
    assert.equal(expired.command, 'cancel-review');
    assert.deepEqual(expired.input, target);

    await page.evaluate(() => { window.s.modelState = 'selection-unavailable'; });
    await page.getByRole('button', { name: 'Refresh assisted review' }).click();
    await page.getByText(/The note was not sent/).waitFor();
    await request.waitFor();
    assert.equal(await page.getByLabel('Provider instance').inputValue(), '');
    assert.equal((await state()).commands.filter(c => c.command === 'request-review').length, 2);

    for (const [reason, text] of [['background-off', /model use is off for TraceDecay.*Settings → Labs → Zack → Plugin model use/],
      ['daily-limit', /daily model call limit.*midnight on the T3 server/], ['not-started', /no record of sending the note/]] as const) {
      await page.evaluate(refusal => Object.assign(window.s, { modelState: 'refused', refusal }), reason);
      await page.getByRole('button', { name: 'Refresh assisted review' }).click();
      await page.getByText(text).waitFor();
      await request.waitFor();
      if (process.env.TD_PAUSE_SHOTS) await page.getByText(text).screenshot({ path: `${process.env.TD_PAUSE_SHOTS}/review-${reason}.png` });
    }

    await page.evaluate(() => { window.s.modelState = 'pending'; window.s.interruptAfterDispatch = true; });
    await page.getByRole('button', { name: 'Refresh assisted review' }).click();
    await page.getByRole('button', { name: 'Stop review' }).click();
    await page.getByText(/The provider may have processed it and charged for it/).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Stop review' }).count(), 0);
    await page.getByLabel('Provider instance').selectOption('generator');
    await models.selectOption('model-a');
    const requestAnother = page.getByRole('button', { name: 'Request another review' });
    await requestAnother.click();
    assert.equal((await state()).commands.filter(c => c.command === 'request-review').length, 2);
    await page.getByRole('checkbox', { name: /a new review may incur another charge/ }).check();
    await requestAnother.click();
    await page.getByText('A T3 model is reviewing this decision.').waitFor();
    const again = (await state()).commands.at(-1);
    assert.ok(again);
    assert.deepEqual(again.input, { ...requests[0].input, confirmUncertainAttempt: 'previous-attempt' });
    assert.notEqual(again.commandId, requests[0].commandId);

    await page.evaluate(() => { window.s.modelState = 'ready'; });
    await page.getByRole('button', { name: 'Refresh assisted review' }).click();
    await recommendation.getByText('Recommendation · Revise').waitFor();
    await recommendation.getByText('The cited interface was replaced.').waitFor();

    await disclosure.click();
    await disclosure.click();
    assert.equal(await recommendation.count(), 0, 'closing the panel hides the recommendation');
    await reviewDecisions.click();
    await assisted.click();
    await recommendation.waitFor();
    await page.evaluate(() => { window.s.modelState = 'stale'; });
    await page.getByRole('button', { name: 'Refresh assisted review' }).click();
    await page.getByText(/The decision or its feedback changed/).waitFor();
    assert.equal(await recommendation.count(), 0);

    assert.equal(await page.getByText('Keep the public interface stable', { exact: true }).count(), 0);
    await page.getByRole('button', { name: 'Inspect', exact: true }).click();
    await reviewDecisions.click();
    await feedback.waitFor();
    await page.evaluate(() => { window.s.assist = false; });
    await page.getByRole('button', { name: 'Refresh decision review' }).click();
    await page.waitForFunction(() => ![...document.querySelectorAll('summary')]
      .some(e => e.textContent === 'Assisted review (optional)'));
    await page.evaluate(() => { window.s.assist = true; });
    await feedback.getByRole('button', { name: 'Clear feedback' }).click();
    await page.getByText('Feedback cleared.', { exact: true }).waitFor();
    assert.equal(await assistCount(), 0, 'changed feedback hides assisted review');
    await page.evaluate(() => { window.s.retracted = true; });
    await page.getByRole('button', { name: 'Refresh decision review' }).click();
    await page.getByText(/The review is out of date/).waitFor();
    assert.equal(await page.getByText('Keep the public interface stable', { exact: true }).count(), 0);
    assert.equal(await feedback.count(), 0);
    const final = await state();
    assert.deepEqual(final.commands.at(-1)?.input, { ...binding, decisionRevision: 5, feedbackRevision: 1, verdict: null });
    assert.equal(final.commands.filter(c => c.command === 'request-review').length, 3);
    for (const read of final.modelReads) assert.deepEqual(read, { scope, input: target });
    assert.deepEqual(errors, []);
  }, 60000);
