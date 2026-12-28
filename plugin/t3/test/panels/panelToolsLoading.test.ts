import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { openPanel } from '../openPanel.mjs';

type Scope = { environmentId: string; projectId: string; threadId: string };
type Operation = { localId: string; version: string };

type Client = {
  availability?: (identity: unknown, operation: Operation) => { available: boolean };
  commandAvailability?: (identity: unknown, domain: string, command: Operation) => { available: boolean };
  invoke: (identity: unknown, operation: Operation, input: { path: string }, options: { scope: Scope }) => Promise<unknown>;
};
declare const window: Window & {
  mount: (client: Client, props: {
    scope: Scope;
    activity: { subscribe: (refresh: () => void) => () => void };
    actions: { openResource?: () => { status: 'completed' }; openSource?: () => Promise<{ status: 'completed' }> };
  }, kind?: 'navigation.page') => Promise<void>;
  mountThemePanel: () => Promise<void>;
  state: 'retrying' | 'ready';
  inspected: string[];
  refresh: () => void;
};

// #5574: Tools hung off the panel while the village loaded, then closed and lost the typed path.
test.skipIf(!process.env.T3_ROOT)('Tools opened while the village loads is usable and stays open when it appears', async t => {
    const page = await openPanel(t, { pageOptions: { reducedMotion: 'reduce' } });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.evaluate(async () => {
      window.state = 'retrying';
      window.inspected = [];
      const scope = { environmentId: 'env', projectId: 'project', threadId: 'thread' };
      const actor = JSON.stringify(['thread', 'thread']);
      await window.mount({
        commandAvailability: () => ({ available: true }),
        async invoke(identity, operation, input) {
          if (operation.localId === 'impact') window.inspected.push(input.path);
          if (operation.localId !== 'squad') return { ok: false, code: 'unavailable', retryable: true };
          if (window.state === 'retrying')
            return { ok: true, value: { revision: 1, state: 'retrying', next: null, threads: [] } };
          return { ok: true, value: { revision: 2, state: 'ready', next: null, threads: [{
            type: 'thread', threadId: 'thread', revision: 'opaque', watermark: 1, gaps: [], operations: [], requests: [],
            actors: [{ id: actor, name: 'Scout', provider: 'codex', status: 'running', parentId: null, link: 'root',
              startedAt: null, endedAt: null, files: [], work: [] }],
          }] } };
        },
      }, {
        scope,
        activity: { subscribe(refresh) { window.refresh = refresh; return () => {}; } },
        actions: { async openSource() { return { status: 'completed' }; } },
      });
    });
    const tools = page.locator('details.td-world-tools');
    const content = tools.locator('.td-world-tools-content');
    const path = page.getByLabel('Repository path');
    await page.locator('.td-project-world-loading').waitFor();
    await tools.locator(':scope > summary').click();
    await tools.getByText('Code impact and decisions', { exact: true }).click();
    await path.waitFor();
    for (const width of [320, 460, 900]) {
      await page.setViewportSize({ width, height: 840 });
      const box = await content.boundingBox();
      assert.ok(box);
      assert.ok(box.x >= 0 && box.x + box.width <= width && box.y >= 0 && box.y + box.height <= 840,
        `Tools fits a ${width}px panel: ${JSON.stringify(box)}`);
    }
    await page.setViewportSize({ width: 460, height: 840 });
    await path.fill('src/first.rs');
    await page.getByRole('button', { name: 'Inspect', exact: true }).click();
    await page.waitForFunction(() => window.inspected.includes('src/first.rs'));
    if (process.env.TD_TOOLS_SHOTS) await page.screenshot({ path: `${process.env.TD_TOOLS_SHOTS}/tools-loading.png` });

    await path.fill('src/typing.rs');
    await path.evaluate(element => (element as HTMLInputElement).setSelectionRange(4, 4));
    await page.evaluate(() => { window.state = 'ready'; window.refresh(); });
    await page.locator('.td-squad').waitFor();
    assert.equal(await tools.evaluate(element => (element as HTMLDetailsElement).open), true, 'Tools stays open');
    assert.equal(await path.inputValue(), 'src/typing.rs', 'the typed path is kept');
    await page.keyboard.type('new-');
    assert.equal(await path.inputValue(), 'src/new-typing.rs', 'typing goes on where it was');
    if (process.env.TD_TOOLS_SHOTS) await page.screenshot({ path: `${process.env.TD_TOOLS_SHOTS}/tools-village.png` });

    await page.keyboard.press('Escape');
    assert.equal(await tools.evaluate(element => (element as HTMLDetailsElement).open), false, 'Escape still closes Tools');
    assert.equal(await tools.locator(':scope > summary').evaluate(element => element === document.activeElement), true);
    const loom = page.getByRole('button', { name: 'Loom', exact: true });
    await loom.click();
    await page.locator('.td-thread-loom').waitFor();
    assert.equal(await tools.isVisible(), false, 'the Loom covers the toolbar');
    assert.deepEqual(errors, []);
  }, 60000);

test.skipIf(!process.env.T3_ROOT)('host palette updates both Bramblewick surfaces and keeps the open Tools form focused', async t => {
  const page = await openPanel(t, { pageOptions: { reducedMotion: 'reduce' } });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addStyleTag({ content: `
    :root {
      color-scheme: light;
      --toolbar-background: rgb(239 234 228);
      --toolbar-foreground: rgb(44 28 24);
      --toolbar-border: rgb(132 97 84);
      --toolbar-control: rgb(255 246 239);
      --toolbar-control-foreground: rgb(85 38 29);
      --toolbar-control-hover: rgb(250 229 212);
      --popover: rgb(255 252 244);
      --popover-foreground: rgb(52 30 27);
      --contrast-ring: rgb(118 30 57);
    }
    :root.dark {
      color-scheme: dark;
      --toolbar-background: rgb(24 29 42);
      --toolbar-foreground: rgb(221 231 250);
      --toolbar-control: rgb(45 52 67);
      --toolbar-control-foreground: rgb(222 234 246);
      --toolbar-control-hover: rgb(60 66 93);
      --popover: rgb(28 33 46);
      --popover-foreground: rgb(212 219 254);
      --contrast-ring: rgb(167 188 255);
    }
  ` });
  await page.evaluate(async () => {
    const scope = { environmentId: 'env', projectId: 'project', threadId: 'thread' };
    const client: Client = {
      commandAvailability: () => ({ available: false }),
      async invoke(_identity, operation) {
        if (operation.localId === 'squad')
          return { ok: true, value: { revision: 1, state: 'ready', next: null, threads: [] } };
        return { ok: false, code: 'unavailable', retryable: true };
      },
    };
    const projects = [{ projectId: scope.projectId, label: 'Library' }];
    const props = {
      scope,
      activity: { subscribe: () => () => {} },
      actions: {},
      projectNavigation: {
        getSnapshot: () => projects,
        subscribe: () => () => {},
        openProject: async () => ({ status: 'completed' }),
      },
    };
    await window.mount(client, props, 'navigation.page');
    window.mountThemePanel = () => window.mount(client, props);
  });
  const project = page.locator('.td-project-navigation-controls').getByRole('combobox');
  const visit = page.getByRole('button', { name: 'Visit project' });
  const loom = page.getByRole('button', { name: 'Loom', exact: true });
  await project.waitFor();
  assert.equal(await visit.isDisabled(), true);
  const colors = (element: Element) => {
    const { backgroundColor, color, colorScheme } = getComputedStyle(element);
    return [backgroundColor, color, colorScheme];
  };
  assert.deepEqual(await project.evaluate(colors), ['rgb(255, 246, 239)', 'rgb(85, 38, 29)', 'light']);
  // The walk takes focus on entry. Tab back from Loom past the disabled Visit button.
  await loom.press('Shift+Tab');
  assert.equal(await project.evaluate(element => element === document.activeElement), true);
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  assert.deepEqual(await project.evaluate(colors), ['rgb(45, 52, 67)', 'rgb(222, 234, 246)', 'dark']);
  assert.deepEqual(await project.evaluate(element => {
    const style = getComputedStyle(element);
    return [element === document.activeElement, style.outlineWidth, style.outlineColor];
  }), [true, '2px', 'rgb(167, 188, 255)']);
  assert.deepEqual(await project.locator('option').evaluate(colors), ['rgb(28, 33, 46)', 'rgb(212, 219, 254)', 'dark']);

  await page.evaluate(() => window.mountThemePanel());
  const tools = page.locator('.td-world-tools');
  const drawer = tools.locator('.td-world-tools-content');
  const summary = tools.locator(':scope > summary');
  await loom.hover();
  assert.deepEqual(await loom.evaluate(colors), ['rgb(60, 66, 93)', 'rgb(222, 234, 246)', 'dark']);
  await summary.click();
  await tools.getByText('Code impact and decisions', { exact: true }).click();
  const path = tools.getByLabel('Repository path');
  const inspect = tools.getByRole('button', { name: 'Inspect', exact: true });
  assert.equal(await inspect.isDisabled(), true);
  await path.fill('src/theme.ts');
  await path.evaluate(element => (element as HTMLInputElement).setSelectionRange(0, 0));
  const world = page.locator('.td-project-world');
  const worldColors = await world.evaluate(colors);
  await page.evaluate(() => document.documentElement.classList.remove('dark'));
  assert.deepEqual(await drawer.evaluate(colors), ['rgb(255, 252, 244)', 'rgb(52, 30, 27)', 'light']);
  assert.deepEqual((await world.evaluate(colors)).slice(0, 2), worldColors.slice(0, 2));
  assert.deepEqual(await path.evaluate(element => {
    const input = element as HTMLInputElement;
    return [input === document.activeElement, input.value, input.selectionStart, getComputedStyle(input).outlineColor];
  }), [true, 'src/theme.ts', 0, 'rgb(118, 30, 57)']);
  await page.emulateMedia({ forcedColors: 'active' });
  assert.deepEqual(await path.evaluate(element => {
    const style = getComputedStyle(element);
    return [element === document.activeElement, style.outlineWidth, style.outlineColor];
  }), [true, '2px', await page.evaluate(() => {
    // Resolve the system color of the browser's current high-contrast palette.
    const probe = document.createElement('span');
    probe.style.outlineColor = 'Highlight';
    document.body.append(probe);
    const color = getComputedStyle(probe).outlineColor;
    probe.remove();
    return color;
  })]);
  await path.fill('');
  assert.equal(await inspect.evaluate(element => getComputedStyle(element).opacity), '1');
  await page.keyboard.press('Escape');
  assert.equal(await tools.evaluate(element => (element as HTMLDetailsElement).open), false);
  assert.equal(await summary.evaluate(element => element === document.activeElement), true);
  assert.deepEqual(errors, []);
}, 60000);
