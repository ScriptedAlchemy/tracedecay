import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import type { FeatureProjectCollectionUpdate, FeatureProjectCollectionWatchOptions } from '@t3tools/plugin-api/feature-client';
import { openPanel, openTools } from '../openPanel.mjs';

type Scope = { environmentId: string; projectId: string; threadId: string };
type Operation = { localId: string; version: string };
type Citation = { type: string; threadId: string; messageId: string; quote: string; state?: string };
type Fact = { id: string; kind: string; statement: string; tags: string[]; citations: Citation[]; revision: number };
type FactCommand = { id?: string; memoryRevision: number } & (
  { recall: boolean } | Omit<Fact, 'id' | 'revision' | 'citations'> & { citations?: Citation[] } | { id: string }
);
type MemoryRead = { id?: string; query?: string; cursor?: { offset: number; memoryRevision: number; decisionRevision: number } };
type Memory = {
  revision: number;
  recall: boolean;
  commands: { domain: string; command: string; input: FactCommand; commandId: string; threadId: string }[];
  receipts: Map<string, boolean>;
  lose: boolean;
  refuse: boolean;
  unavailable: boolean;
  decisionRevision: number;
  decision: string;
  reads: MemoryRead[];
  watches: Map<string, FeatureProjectCollectionWatchOptions>;
  notify: (collection: string, type: FeatureProjectCollectionUpdate['type']) => void;
  facts: Fact[];
};

type Client = {
  availability?: (identity: unknown, operation: Operation) => { available: boolean };
  commandAvailability?: (identity: unknown, domain: string, command: Operation) => { available: boolean };
  projectCollectionAvailability: (identity: unknown, collection: string, scope: Scope) => { available: boolean };
  watchProjectCollection: (identity: unknown, collection: string, options: FeatureProjectCollectionWatchOptions) => Promise<void>;
  invoke: (identity: unknown, operation: Operation, input: MemoryRead, options: { scope: Scope }) => Promise<unknown>;
  command?: (identity: unknown, domain: string, command: Operation, input: FactCommand, options: { commandId: string; scope: Scope }) => Promise<unknown>;
};
declare const window: Window & {
  mount: (client: Client, props: {
    scope: Scope;
    activity: { subscribe: (refresh: () => void) => () => void };
    actions: { openRuntimeRequest?: () => Promise<{ status: 'completed' }>; openSource?: () => Promise<{ status: 'completed' }> };
  }) => Promise<void>;
  memory: Memory;
};

test.skipIf(!process.env.T3_ROOT)('emitted panel adds, finds, edits and forgets project facts and retries an unconfirmed change once', async t => {
    const page = await openPanel(t);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.evaluate(async () => {
      const scope = { environmentId: 'env', projectId: 'project', threadId: 'thread' };
      const long = 'Long fact '.repeat(100).trim();
      const citation = { type: 'message', threadId: 'other', messageId: 'm', quote: 'quoted words', state: 'other-thread' };
      const state: Memory = window.memory = { revision: 1, recall: false, commands: [], receipts: new Map(),
      lose: false, refuse: false, unavailable: false, decisionRevision: 1, decision: 'A file decision', reads: [], watches: new Map(),
      notify(collection, type) {
        const watch = state.watches.get(collection);
        if (!watch || !watch.signal || watch.signal.aborted) throw new Error('Collection is not being watched: ' + collection);
        if (watch.scope.projectId !== scope.projectId || !('threadId' in watch.scope) || watch.scope.threadId !== scope.threadId)
          throw new Error('Unexpected watch scope');
        const revision = collection === 'facts' ? state.revision : state.decisionRevision;
        const requestId = 'watch-' + collection;
        void watch.onUpdate(type === 'resync' ? { type, requestId, reason: 'expired' } :
          { type, requestId, cursor: String(revision), revision }, { signal: watch.signal });
      },
        facts: [{ id: 'a'.repeat(20), kind: 'note', tags: ['old'], statement: long, citations: [citation], revision: 1 }] };
      const show = (fact: Fact, full: boolean) => ({ type: 'fact', id: fact.id, kind: fact.kind, tags: fact.tags, supersededBy: null,
        feedback: { helpful: 0, unhelpful: 0, irrelevant: 0 }, text: full ? fact.statement : fact.statement.slice(0, 600),
        truncated: !full && fact.statement.length > 600, revision: fact.revision, threadId: 'thread',
        savedAt: '2026-12-12T00:00:00Z', citations: fact.citations });
      await window.mount({
        availability: (_identity, operation) => ({ available: operation.localId === 'memory-search' }),
        projectCollectionAvailability: (_identity, collection) => ({ available: ['facts', 'decisions'].includes(collection) }),
        watchProjectCollection(_identity, collection, options) {
          state.watches.set(collection, options);
          state.notify(collection, 'snapshot');
          return new Promise(resolve => options.signal?.addEventListener('abort', () => resolve(), { once: true }));
        },
        commandAvailability: (_identity, domain) => ({ available: domain === 'facts' }),
        async command(_identity, domain, command, input, { commandId, scope }) {
          state.commands.push({ domain, command: command.localId, input, commandId, threadId: scope.threadId });
          if (state.refuse) { state.refuse = false; return { ok: false, commandId, code: 'conflict' }; }
          if (input.id && !state.facts.some(fact => fact.id === input.id))
            return { ok: false, commandId, code: 'refused', pluginError: { reason: 'forgotten', message: 'Forgotten.' } };
          if (!state.receipts.has(commandId)) {
            state.revision++;
            state.receipts.set(commandId, true);
            if (command.localId === 'set-recall' && 'recall' in input) state.recall = input.recall;
            else {
              const id = input.id ?? String(state.revision).padStart(20, '0');
              state.facts = state.facts.filter(fact => fact.id !== id);
              if (command.localId !== 'forget-fact' && 'statement' in input) {
                const { id: _id, memoryRevision: _revision, ...content } = input;
                state.facts.unshift({ id, citations: [], ...content, revision: state.revision });
              }
            }
          }
          if (state.lose) { state.lose = false; return { ok: false, commandId, code: 'deadline', uncertain: true }; }
          return { ok: true, commandId, replayed: false, revision: 1, value: { memoryRevision: state.revision } };
        },
        async invoke(_identity, operation, input) {
          if (operation.localId === 'roster')
            return { ok: true, value: { revision: 1, state: 'ready', next: null, threads: [] } };
          if (operation.localId !== 'memory-search') return { ok: false, code: 'unavailable', retryable: false };
          state.reads.push(input);
          if (state.unavailable) { state.unavailable = false; return { ok: false, code: 'unavailable', retryable: false }; }
          if (input.cursor && (input.cursor.memoryRevision !== state.revision || input.cursor.decisionRevision !== state.decisionRevision))
            return { ok: false, code: 'plugin-error', retryable: false, pluginError: { reason: 'conflict' } };
          const facts = state.facts.filter(fact => input.id ? fact.id === input.id : fact.statement.includes(input.query ?? ''));
          const decision = { type: 'decision', text: state.decision, truncated: false, revision: state.decisionRevision, threadId: 'thread',
            savedAt: '2026-12-12T00:00:00Z', citations: [{ type: 'file', path: 'src/lib.rs', worktree: 'b'.repeat(64), digest: 'c'.repeat(64), state: 'changed' }] };
          const next = input.query === 'Planted' && !input.cursor && state.decision
            ? { offset: 1, memoryRevision: state.revision, decisionRevision: state.decisionRevision } : null;
          return { ok: true, value: { memoryRevision: state.revision, decisionRevision: state.decisionRevision, recall: state.recall, coverage: 'complete', unreadable: 0, next,
            items: [...(input.cursor ? [] : facts.map(fact => show(fact, !!input.id))),
              ...(state.decision && !input.id && (!input.query || (input.query === 'Planted' && input.cursor)) ? [decision] : [])] } };
        },
      }, {
        scope,
        activity: { subscribe() { return () => {}; } },
        actions: { async openRuntimeRequest() { return { status: 'completed' }; } },
      });
    });
    await openTools(page);
    await page.getByText('Project memory', { exact: true }).click();
    const results = page.getByRole('region', { name: 'Project memory results' });
    await results.getByText('A file decision').waitFor();
    assert.match(await results.innerText(), /src\/lib\.rs\s+the source changed/);
    assert.match(await results.innerText(), /quoted words.*cites another conversation/);
    const commands = () => page.evaluate(() => window.memory.commands);

    // The same change is retried under its own command ID, so it is saved once.
    await page.evaluate(() => { window.memory.lose = true; });
    await page.getByLabel('Add a fact for this project').fill('  Ledger uses Postgres ');
    await page.getByLabel('Tags, separated by commas').fill('billing, billing, , db');
    await page.getByRole('button', { name: 'Add fact' }).click();
    await page.getByText(/T3 did not confirm this change/).waitFor();
    assert.equal(await page.getByLabel('Add a fact for this project').isDisabled(), true);
    await page.getByRole('button', { name: 'Retry same change' }).click();
    await page.getByText('Fact saved for this project.').waitFor();
    const [first, second] = await commands();
    assert.ok(first);
    assert.deepEqual(first, second);
    assert.deepEqual([first.domain, first.command, first.threadId], ['facts', 'save-fact', 'thread']);
    assert.deepEqual(first.input, { kind: 'decision', statement: 'Ledger uses Postgres', tags: ['billing', 'db'], memoryRevision: 1 });
    assert.equal(await page.evaluate(() => window.memory.facts.length), 2);

    // A cut fact is read in full before editing, and its citation survives the edit.
    await page.getByLabel('Search project memory').fill('Long');
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    await results.getByText('Ledger uses Postgres').waitFor({ state: 'detached' });
    await results.getByRole('button', { name: 'Edit' }).click();
    const editor = page.getByLabel('Edit this fact');
    await editor.waitFor();
    const long = await editor.inputValue();
    assert.equal(long.length, 999);
    await editor.fill(long + ' corrected');
    await page.evaluate(() => { window.memory.refuse = true; });
    await page.getByRole('button', { name: 'Save changes' }).click();
    await page.getByText(/nothing was saved/).waitFor();
    assert.equal(await editor.inputValue(), long + ' corrected', 'a refused edit keeps the draft');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await page.getByText('Fact updated.').waitFor();
    const edit = (await commands()).at(-1);
    assert.ok(edit);
    assert.deepEqual(edit.input, { id: 'a'.repeat(20), kind: 'note', statement: long + ' corrected', tags: ['old'], memoryRevision: 2,
      citations: [{ type: 'message', threadId: 'other', messageId: 'm', quote: 'quoted words' }] });

    // Two Enter presses on Forget end on Cancel.
    await results.getByRole('button', { name: 'Forget' }).focus();
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: 'Forget fact' }).waitFor();
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: 'Forget fact' }).waitFor({ state: 'detached' });
    assert.equal((await commands()).length, 4);
    await results.getByRole('button', { name: 'Forget' }).click();
    const confirm = page.getByRole('group', { name: 'Confirm forget' });
    assert.match(await confirm.innerText(), /cannot be undone/);
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    assert.equal((await commands()).length, 4);
    await results.getByRole('button', { name: 'Forget' }).click();
    await confirm.getByRole('button', { name: 'Forget fact' }).click();
    await page.getByText('Fact forgotten.').waitFor();
    await results.getByText('Nothing saved matches.').waitFor();

    await page.getByRole('button', { name: 'Turn on automatic recall' }).click();
    await page.getByRole('button', { name: 'Turn off automatic recall' }).waitFor();
    assert.match(await page.locator('.td-world-tools-content').innerText(), /tracedecay recalled/);
    assert.deepEqual((await commands()).slice(-2).map(({ command, input }) => [command, input]), [
      ['forget-fact', { id: 'a'.repeat(20), memoryRevision: 3 }], ['set-recall', { recall: true, memoryRevision: 4 }],
    ]);

    // Another conversation forgets the fact while it is open here. The list, the draft and a late save all let go of it.
    const elsewhere = () => page.evaluate(() => { window.memory.facts = []; window.memory.revision++; });
    const plant = () => page.evaluate(() => { window.memory.revision++; window.memory.facts = [{ id: 'd'.repeat(20), kind: 'note', tags: [],
      statement: 'Planted fact', citations: [], revision: window.memory.revision }]; });
    const search = page.getByRole('button', { name: 'Search', exact: true });
    await page.getByLabel('Search project memory').fill('');
    await plant();
    await search.click();
    await results.getByRole('button', { name: 'Edit' }).click();
    await editor.fill('Planted fact, edited');
    // A decision-only update restarts the submitted query and preserves the fact draft.
    await page.getByLabel('Search project memory').fill('Planted');
    await search.click();
    await results.getByRole('button', { name: 'Next results' }).click();
    await results.getByText('A file decision').waitFor();
    await page.getByLabel('Search project memory').fill('Unsubmitted text');
    await page.evaluate(() => {
      window.memory.decision = 'Cross-thread decision';
      window.memory.decisionRevision++;
      window.memory.notify('decisions', 'update');
    });
    await results.getByText('Planted fact', { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.memory.reads.at(-1)), { query: 'Planted' });
    await results.getByRole('button', { name: 'Next results' }).click();
    await results.getByText('Cross-thread decision').waitFor();
    assert.equal(await editor.inputValue(), 'Planted fact, edited');

    // A click can also reach the server before the collection watch reports the change.
    await page.getByLabel('Search project memory').fill('Planted');
    await search.click();
    await results.getByText('Planted fact', { exact: true }).waitFor();
    const readStart = await page.evaluate(() => {
      window.memory.decisionRevision++;
      return window.memory.reads.length;
    });
    await results.getByRole('button', { name: 'Next results' }).click();
    await page.waitForFunction(start => window.memory.reads.length >= start + 2, readStart);
    assert.deepEqual(await page.evaluate(start => window.memory.reads.slice(start).map(read => [read.query, !!read.cursor]), readStart),
      [['Planted', true], ['Planted', false]]);

    // A search that fails leaves the earlier list, and its next page still belongs to the earlier search.
    await results.getByText('Planted fact', { exact: true }).waitFor();
    await page.evaluate(() => { window.memory.unavailable = true; });
    await page.getByLabel('Search project memory').fill('Elsewhere');
    await search.click();
    await page.getByText('Project memory is unavailable. Search again.').waitFor();
    await results.getByRole('button', { name: 'Next results' }).click();
    await page.waitForFunction(() => window.memory.reads.at(-1)?.cursor);
    assert.equal(await page.evaluate(() => window.memory.reads.at(-1)?.query), 'Planted');
    await results.getByText('Cross-thread decision').waitFor();
    await page.getByLabel('Search project memory').fill('Planted');
    await search.click();
    await results.getByText('Planted fact', { exact: true }).waitFor();
    await results.getByRole('button', { name: 'Next results' }).click();
    await results.getByText('Cross-thread decision').waitFor();

    await page.evaluate(() => {
      window.memory.decision = '';
      window.memory.decisionRevision++;
      window.memory.notify('decisions', 'resume');
    });
    await results.getByText('Cross-thread decision').waitFor({ state: 'detached' });
    assert.equal(await editor.inputValue(), 'Planted fact, edited');
    const readCount = await page.evaluate(() => {
      window.memory.notify('decisions', 'resume');
      window.dispatchEvent(new Event('focus'));
      return window.memory.reads.length;
    });
    await page.evaluate(() => {
      window.memory.decision = 'Decision after resync';
      window.memory.notify('decisions', 'resync');
    });
    await page.waitForFunction(count => window.memory.reads.length > count, readCount);
    assert.equal(await page.evaluate(() => window.memory.reads.length), readCount + 1);
    assert.deepEqual(await page.evaluate(() => window.memory.reads.at(-1)), { query: 'Planted' });
    await results.getByRole('button', { name: 'Next results' }).click();
    await results.getByText('Decision after resync').waitFor();
    assert.equal(await editor.inputValue(), 'Planted fact, edited');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await page.getByText('Fact updated.').waitFor();
    assert.equal((await commands()).at(-1)?.input.memoryRevision, 6);

    await page.getByLabel('Search project memory').fill('');
    await search.click();
    await results.getByRole('button', { name: 'Edit' }).click();
    await editor.fill('Draft to drop');
    await elsewhere();
    await page.evaluate(() => window.memory.notify('facts', 'update'));
    await page.getByText(/forgotten or superseded elsewhere/).waitFor();
    await results.getByText('Planted fact').waitFor({ state: 'detached' });
    assert.equal(await editor.count(), 0);
    assert.equal(await page.getByLabel('Add a fact for this project').inputValue(), '');

    await plant();
    await search.click();
    await results.getByRole('button', { name: 'Edit' }).click();
    await editor.fill('Planted fact, edited');
    await elsewhere();
    await page.getByRole('button', { name: 'Save changes' }).click();
    await page.getByText(/forgotten or superseded elsewhere/).waitFor();
    await results.getByText('Planted fact').waitFor({ state: 'detached' });
    assert.deepEqual(await page.evaluate(() => window.memory.facts), []);
    assert.equal(await editor.count(), 0);
    await page.getByText('Project memory', { exact: true }).click();
    await results.waitFor({ state: 'detached' });
    // React can remove the panel before it runs the subscription effect's cleanup.
    await page.waitForFunction(() => [...window.memory.watches.values()].every(watch => watch.signal?.aborted));
    assert.deepEqual(await page.evaluate(() => [...window.memory.watches.values()].map(watch => watch.signal?.aborted)), [true, true]);
    assert.deepEqual(errors, []);
  }, 60000);
