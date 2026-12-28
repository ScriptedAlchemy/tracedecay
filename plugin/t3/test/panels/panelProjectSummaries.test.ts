import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { openPanel, openTools } from '../openPanel.mjs';

type MountScope = { environmentId: string; projectId?: string; threadId?: string };
type RequestScope = MountScope & { type: string };
type Operation = { localId: string; scope: string };
type Model = { instanceId: string; model: string; revision: string };
type EnabledSettings = { enabled: true; modelSelection: Model; hourlyLimit: number };
type SettingsInput = EnabledSettings | { enabled: false } | { ids: string[]; enabled?: never };
type Settings = Omit<EnabledSettings, 'enabled'> & {
  enabled: boolean;
  since: string;
  changedAt: string;
  optIn: number;
  stopped?: { reason: 'too-slow' | 'model-use-off'; at: string };
};
type ReadyReport = {
  state: 'ready';
  settings: Settings | null;
  sentLastHour: number;
  calls: number;
  medianMs: number | null;
  skipped: number;
  saved: number;
  orphans: string[];
  models: Model[] | null;
};
type SettingsState = {
  commands: { domain: string; command: string; input: SettingsInput; commandId: string; scope: RequestScope }[];
  lose: boolean;
  writable: boolean;
  report: ReadyReport | { state: 'unavailable' };
};
type SearchInput = { query?: string; source?: number; offset?: number };
type SearchAnswer = null | { state: 'off' | 'source-changed' | 'unavailable' | 'not-found' };
type EarlierTurnsInput = { optIn: number; turns: { runId: string; completedAt: string }[] };
type SearchState = {
  commands: { command: string; input: EarlierTurnsInput; threadId: string | undefined }[];
  reads: { operation: string; input: SearchInput }[];
  answer?: SearchAnswer | undefined;
};
type Client<ReadInput, CommandInput> = {
  availability: () => { available: boolean };
  commandAvailability: (identity: unknown, domain: string, command: Operation, scope: RequestScope) => { available: boolean };
  invoke: (identity: unknown, operation: Operation, input: ReadInput, options: { scope: RequestScope }) => Promise<unknown>;
  command: (identity: unknown, domain: string, command: Operation, input: CommandInput, options: {
    commandId: string;
    scope: RequestScope;
  }) => Promise<unknown>;
};

declare const window: Window & {
  summaries: SettingsState;
  summarySearch: SearchState;
  mount: <ReadInput, CommandInput>(client: Client<ReadInput, CommandInput>, props: {
    scope: MountScope;
    activity?: { subscribe: () => () => void };
    actions?: { openResource: () => { status: 'completed' } };
  }, kind?: 'settings.page') => Promise<void>;
};

const options = { timeout: 60_000 };
const id = 'a'.repeat(64);

test.skipIf(!process.env.T3_ROOT)('the settings page turns summaries on only with a chosen model and shows why they stopped', options, async t => {
  const page = await openPanel(t);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const mount = (scope: MountScope) => page.evaluate(async scope => {
    const state: SettingsState = window.summaries ??= { commands: [], lose: false, writable: true, report: {
      state: 'ready', settings: null, sentLastHour: 0, calls: 0, medianMs: null, skipped: 0, saved: 0, orphans: [],
      models: [{ instanceId: 'local', model: 'small', revision: 'r1' }, { instanceId: 'cloud', model: 'large', revision: 'r2' }],
    } };
    await window.mount<unknown, SettingsInput>({
      availability: () => ({ available: true }),
      commandAvailability: (_identity, _domain, command, scope) => ({ available: state.writable && command.scope === 'project' && scope.type === 'project' }),
      async invoke(_identity, operation, _input, { scope }) {
        if (operation.localId !== 'project-summary-settings' || scope.type !== 'project') throw new Error('unexpected read');
        return { ok: true, value: structuredClone(state.report) };
      },
      async command(_identity, domain, command, input, { commandId, scope }) {
        state.commands.push({ domain, command: command.localId, input, commandId, scope });
        if (state.lose) { state.lose = false; return { ok: false, commandId, code: 'deadline', uncertain: true, retryable: true }; }
        if (state.report.state !== 'ready') throw new Error('unexpected write');
        if (command.localId === 'delete-project-summaries') state.report.orphans = [];
        else if (!input.enabled) {
          if (!state.report.settings) throw new Error('missing settings to turn off');
          state.report.settings = { ...state.report.settings, enabled: false };
        }
        else state.report.settings = { ...input, since: '2026-12-26T00:00:00.000Z', changedAt: '2026-12-26T00:00:00.000Z', optIn: 1 };
        return { ok: true, commandId, value: {}, revision: 1, replayed: false };
      },
    }, { scope }, 'settings.page');
  }, scope);
  const report = (change: Partial<ReadyReport>) => page.evaluate(change => {
    Object.assign(window.summaries.report, change);
  }, change);
  const commands = () => page.evaluate(() => window.summaries.commands);

  await mount({ environmentId: 'env' });
  await page.getByText(/Choose one project at the top of Settings/).waitFor();
  await mount({ environmentId: 'env', projectId: 'project' });
  await page.getByText('Summaries are off for this project. Nothing runs and no model is called.').waitFor();
  await page.getByText('Your provider settings determine whether requests use subscription quota or incur API charges.').waitFor();
  const on = page.getByRole('button', { name: 'Turn on summaries' });
  assert.equal(await on.isDisabled(), true, 'no model is preselected');
  assert.equal(await page.getByLabel('Requests per hour, at most').inputValue(), '20');
  assert.deepEqual(await page.getByLabel('Model').locator('option').allInnerTexts(), ['Choose a model', 'local / small', 'cloud / large']);
  await page.getByLabel('Model').selectOption({ label: 'local / small' });
  await page.getByLabel('Requests per hour, at most').fill('0');
  assert.equal(await on.isDisabled(), true);
  const limitError = page.getByRole('alert').filter({ hasText: 'Requests per hour must be a whole number from 1 to 50.' });
  await limitError.waitFor();
  await page.getByLabel('Requests per hour, at most').fill('5');
  assert.equal(await limitError.count(), 0);

  // T3 does not say whether it allows model calls, so the page reports the choice and never that summaries work.
  const configured = page.getByText(/You turned on summaries for this project, using local \/ small\. They run only while Background model calls is on\s+in T3 too/);

  // An unconfirmed change is repeated under its own ID.
  await page.evaluate(() => { window.summaries.lose = true; });
  await on.click();
  await page.getByText(/T3 has not confirmed the change/).waitFor();
  assert.equal(await on.isDisabled(), true);
  await page.getByRole('button', { name: 'Retry the same change' }).click();
  await configured.waitFor();
  const [first, second, ...others] = await commands();
  assert.deepEqual([first, others], [second, []]);
  assert.ok(first);
  assert.deepEqual([first.domain, first.command, first.scope], ['project-summaries', 'set-project-summaries', { type: 'project', environmentId: 'env', projectId: 'project' }]);
  assert.deepEqual(first.input, { enabled: true, modelSelection: { instanceId: 'local', model: 'small', revision: 'r1' }, hourlyLimit: 5 });

  // The page shows the measurements, the stop and its reason. The same model needs one click to go on.
  const currentReport = await page.evaluate(() => window.summaries.report);
  assert.equal(currentReport.state, 'ready');
  const { settings } = currentReport;
  assert.ok(settings);
  await report({ settings: { ...settings, stopped: { reason: 'too-slow', at: '2026-12-26T01:00:00.000Z' } },
    sentLastHour: 4, calls: 12, medianMs: 8_250, skipped: 3, saved: 7, orphans: [id] });
  await page.getByRole('button', { name: 'Refresh' }).click();
  await page.getByText(/The model took too long three times in a row/).waitFor();
  await page.getByText(/7 summaries saved\. 4 requests in the last hour\. Half of the last 12 requests took 8\.3 seconds or less\. 3 turns were skipped/).waitFor();
  await page.getByRole('button', { name: 'Delete it' }).click();
  await page.getByText(/belongs to deleted threads/).waitFor({ state: 'detached' });
  assert.deepEqual((await commands()).at(-1)?.input, { ids: [id] });
  await page.getByRole('button', { name: 'Try again' }).click();
  await configured.waitFor();

  // A stop for T3's switch says what was true then and how to go on. The switch may be on by now.
  await report({ settings: { ...settings, stopped: { reason: 'model-use-off', at: '2026-12-26T01:00:00.000Z' } } });
  await page.getByRole('button', { name: 'Refresh' }).click();
  await page.getByText(/At that time, T3 did not let TraceDecay call models\./).waitFor();
  await page.getByText(/choose All projects .* turn it on\..*choose this project again and select Try again/).waitFor();
  assert.equal(await configured.count(), 0);
  await page.getByRole('button', { name: 'Try again' }).click();
  await configured.waitFor();
  const notOffered = page.getByText(/T3 does not offer local \/ small right now/);
  assert.equal(await notOffered.count(), 0);

  // A changed account gives the model a new revision. The page asks again and picks nothing by itself.
  const beforeRefresh = await commands();
  await report({ models: [{ instanceId: 'local', model: 'small', revision: 'r9' }] });
  await page.getByRole('button', { name: 'Refresh' }).click();
  await page.getByLabel('Model').locator('option', { hasText: 'cloud' }).waitFor({ state: 'detached' });
  assert.equal(await page.getByLabel('Model').inputValue(), '');
  assert.equal(await page.getByRole('button', { name: 'Save changes' }).isDisabled(), true);
  await notOffered.waitFor();
  const off = page.getByRole('button', { name: 'Turn off summaries' });
  await report({ models: [] });
  await page.getByRole('button', { name: 'Refresh' }).click();
  await page.getByText(/A model you use for chat may be unavailable here/).waitFor();
  assert.equal(await page.getByLabel('Model').count(), 0);
  assert.equal(await off.isEnabled(), true);
  await report({ models: null });
  await page.getByRole('button', { name: 'Refresh' }).click();
  await page.getByText(/T3 could not list its models/).waitFor();
  assert.equal(await page.getByLabel('Model').count(), 0);
  assert.deepEqual(await commands(), beforeRefresh);
  await off.click();
  await page.getByText(/Summaries are off for this project/).waitFor();
  assert.deepEqual((await commands()).at(-1)?.input, { enabled: false });

  await page.evaluate(() => { window.summaries.report = { state: 'unavailable' }; });
  await page.getByRole('button', { name: 'Refresh' }).click();
  await page.getByText(/The settings could not be read/).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Refresh' }).isEnabled(), true);
  assert.equal(await page.getByLabel('Model').count(), 0);
  assert.deepEqual(errors, []);
});

test.skipIf(!process.env.T3_ROOT)('the panel searches summaries, opens the original messages and names the cost of earlier turns', options, async t => {
  const page = await openPanel(t);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.evaluate(async id => {
    const state: SearchState = window.summarySearch = { commands: [], reads: [] };
    const listed = { id, threadId: 'other', threadTitle: 'Ledger design', turn: 3, completedAt: '2026-12-26T00:00:00.000Z' };
    const values: Record<string, (input: SearchInput) => unknown> = {
      squad: () => ({ revision: 1, state: 'ready', next: null, threads: [] }),
      'project-summaries': ({ query }) => ({ state: 'ready', enabled: true, coverage: 'complete', hidden: 1, next: null,
        summaries: query === 'nothing' ? [] : [{ ...listed, excerpt: 'The ledger uses Postgres.', truncated: false }] }),
      'project-summary': ({ source, offset }) => state.answer !== undefined ? state.answer : ({ state: 'ready', ...listed, model: 'local / small', statements: [{ text: 'The ledger uses Postgres.', sources: [1, 2] }],
        sources: [{ source: 1, role: 'user', messageId: 'q', characters: 8, whole: true }, { source: 2, role: 'assistant', messageId: 'a', characters: 12, whole: true }],
        originals: source === 1 ? [{ source: 1, offset: 0, text: 'Which DB' }, { source: 2, offset: 0, text: 'Postgr' }] : [{ source: 2, offset, text: 'es, now' }],
        next: source === 1 ? { source: 2, offset: 6 } : null }),
      'earlier-turns': () => ({ state: 'ready', optIn: 4, total: 11, turns: [2, 1].map(ordinal => ({ runId: 'run-' + ordinal, ordinal, completedAt: '2026-12-25T00:00:00.000Z' })) }),
    };
    await window.mount<SearchInput, EarlierTurnsInput>({
      availability: () => ({ available: true }), commandAvailability: () => ({ available: true }),
      async invoke(_identity, operation, input) {
        state.reads.push({ operation: operation.localId, input });
        const value = values[operation.localId]?.(input);
        return value ? { ok: true, value } : { ok: false, code: 'unavailable', retryable: false };
      },
      async command(_identity, _domain, command, input, { commandId, scope }) {
        state.commands.push({ command: command.localId, input, threadId: scope.threadId });
        return { ok: true, commandId, value: { queued: input.turns.length }, revision: 1, replayed: false };
      },
    }, { scope: { environmentId: 'env', projectId: 'project', threadId: 'thread' }, activity: { subscribe() { return () => {}; } },
      actions: { openResource() { return { status: 'completed' }; } } });
  }, id);
  await openTools(page);
  await page.getByText('Project summaries', { exact: true }).click();
  await page.getByText(/old thread format can’t be read/).waitFor();
  await page.getByLabel(/Search the summaries/).fill('ledger');
  await page.getByRole('button', { name: 'Search summaries' }).click();
  await page.getByText('Ledger design').waitFor();
  await page.getByText('One summary is hidden because a message changed or the thread is archived or deleted.').waitFor();
  // A read that failed says nothing about the messages. A changed message hides the text.
  const text = page.getByText('The ledger uses Postgres.');
  const show = page.getByRole('button', { name: 'Show the original messages' });
  const answer = (value: SearchAnswer | undefined) =>
    page.evaluate(value => { window.summarySearch.answer = value; }, value);
  const failed = page.getByText('The messages could not be checked. Try again.');
  const off = page.getByText(/Summaries are off for this project/);
  const gone = page.getByText('A message changed or is no longer available, so this summary is hidden.');
  for (const [value, notice, shown] of [[null, failed, 1], [{ state: 'off' }, off, 0], [{ state: 'source-changed' }, gone, 0], [{ state: 'unavailable' }, failed, 0], [{ state: 'not-found' }, gone, 0]] as const) {
    await answer(value);
    await show.click();
    await notice.waitFor();
    assert.equal(await text.count(), shown, JSON.stringify(value));
  }
  await answer(undefined);
  await show.click();
  await page.getByText('Which DB').waitFor();
  assert.equal(await text.count(), 1);
  await answer({ state: 'unavailable' });
  await page.getByRole('button', { name: 'Show more' }).click();
  await failed.waitFor();
  assert.equal(await page.getByText('Which DB').count(), 1, 'a failed read hides nothing');
  await answer(undefined);
  await page.getByRole('button', { name: 'Show more' }).click();
  await page.getByText('es, now').waitFor();
  assert.equal(await page.getByText(/Postgr$/).count(), 1, 'the first part stays');

  const commands = () => page.evaluate(() => window.summarySearch.commands);
  await page.getByRole('button', { name: 'Check this thread’s earlier turns' }).click();
  await page.getByText(/11 earlier turns have no summary\. Starting the next 2 sends\s+up to 2 model requests/).waitFor();
  assert.deepEqual(await commands(), [], 'the amount is shown before anything starts');
  await page.getByRole('button', { name: 'Summarize the next 2' }).click();
  await page.getByText('2 turns are queued.').waitFor();
  assert.deepEqual(await commands(), [{ command: 'summarize-earlier-turns', threadId: 'thread',
    input: { optIn: 4, turns: ['run-2', 'run-1'].map(runId => ({ runId, completedAt: '2026-12-25T00:00:00.000Z' })) } }]);
  assert.deepEqual(errors, []);
});
