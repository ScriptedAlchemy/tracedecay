import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openPanel, openTools } from './openPanel.mjs';

test('emitted panel adds, finds, edits and forgets project facts and retries an unconfirmed change once',
  { skip: !process.env.T3_ROOT, timeout: 60000 }, async t => {
    const page = await openPanel(t);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.evaluate(async () => {
      const scope = { environmentId: 'env', projectId: 'project', threadId: 'thread' };
      const long = 'Long fact '.repeat(100).trim();
      const citation = { type: 'message', threadId: 'other', messageId: 'm', quote: 'quoted words', state: 'other-thread' };
      const state = window.memory = { revision: 1, recall: false, commands: [], receipts: new Map(), lose: false, refuse: false,
        facts: [{ id: 'a'.repeat(20), kind: 'note', tags: ['old'], statement: long, citations: [citation], revision: 1 }] };
      const show = (fact, full) => ({ type: 'fact', id: fact.id, kind: fact.kind, tags: fact.tags, supersededBy: null,
        feedback: { helpful: 0, unhelpful: 0, irrelevant: 0 }, text: full ? fact.statement : fact.statement.slice(0, 600),
        truncated: !full && fact.statement.length > 600, revision: fact.revision, threadId: 'thread',
        savedAt: '2026-12-12T00:00:00Z', citations: fact.citations });
      await window.mount({
        availability: (_identity, operation) => ({ available: operation.localId === 'memory-search' }),
        commandAvailability: (_identity, domain) => ({ available: domain === 'facts' }),
        async command(_identity, domain, command, input, { commandId, scope }) {
          state.commands.push({ domain, command: command.localId, input, commandId, threadId: scope.threadId });
          if (state.refuse) { state.refuse = false; return { ok: false, commandId, code: 'conflict' }; }
          if (input.id && !state.facts.some(fact => fact.id === input.id))
            return { ok: false, commandId, code: 'refused', pluginError: { reason: 'forgotten', message: 'Forgotten.' } };
          if (!state.receipts.has(commandId)) {
            state.revision++;
            state.receipts.set(commandId, true);
            const { id = String(state.revision).padStart(20, '0'), memoryRevision: _revision, ...content } = input;
            if (command.localId === 'set-recall') state.recall = input.recall;
            else {
              state.facts = state.facts.filter(fact => fact.id !== id);
              if (command.localId !== 'forget-fact')
                state.facts.unshift({ id, citations: [], ...content, revision: state.revision });
            }
          }
          if (state.lose) { state.lose = false; return { ok: false, commandId, code: 'deadline', uncertain: true }; }
          return { ok: true, commandId, replayed: false, revision: 1, value: { memoryRevision: state.revision } };
        },
        async invoke(_identity, operation, input) {
          if (operation.localId === 'squad')
            return { ok: true, value: { revision: 1, state: 'ready', next: null, threads: [] } };
          if (operation.localId !== 'memory-search') return { ok: false, code: 'unavailable', retryable: false };
          const facts = state.facts.filter(fact => input.id ? fact.id === input.id : fact.statement.includes(input.query ?? ''));
          const decision = { type: 'decision', text: 'A file decision', truncated: false, revision: 1, threadId: 'thread',
            savedAt: '2026-12-12T00:00:00Z', citations: [{ type: 'file', path: 'src/lib.rs', worktree: 'b'.repeat(64), digest: 'c'.repeat(64), state: 'changed' }] };
          return { ok: true, value: { memoryRevision: state.revision, recall: state.recall, coverage: 'complete', unreadable: 0, next: null,
            items: [...facts.map(fact => show(fact, !!input.id)), ...(input.id || input.query ? [] : [decision])] } };
        },
      }, {
        scope,
        activity: { subscribe() { return () => {}; } },
        actions: { openResource() { return { status: 'completed' }; } },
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
    await elsewhere();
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
    assert.deepEqual(errors, []);
  });
