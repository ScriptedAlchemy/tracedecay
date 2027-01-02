import type { TestContext } from '@rstest/core';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { withVillageHost } from '../installedVillageHost.mjs';
import { lookRecorder } from '../look.mjs';
import { hostFixture, openPanel } from '../openPanel.mjs';
import { ownProcessTest } from '../ownProcess.mjs';

type Scope = { environmentId: string; projectId: string; threadId: string };
type Release = {
  pluginId: string; releaseId: string; hostApiVersion: string;
  artifacts: { web: { entry: string } };
  operations: { localId: string; scope: string }[];
};
type Host = {
  scope: Scope; workspaceRoot: string; otherProjectRoot: string; destination: string; release: Release; entry: unknown;
  read(localId: string, input: unknown): Promise<unknown>;
  advance(): Promise<void>;
  readProjection(): Promise<unknown>;
  permissions: string[];
  readFileAt(input: unknown): Promise<unknown>;
};
/** What T3 answers the world: its reads, a lost connection, or a refusal. */
type Access = 'open' | 'offline' | 'denied';

declare const window: Window & typeof globalThis & {
  startVillage(options: unknown): Promise<void>;
  updateOwner(projection: unknown): [string, string][];
};

const touch = process.env.TOUCH === '1';
const square = 'Market square';

async function configureHost({ web, require, root }: { web: string; require: NodeJS.Require; root: string }) {
  const { pluginReact }: { pluginReact: () => unknown } = await import(require.resolve('@rsbuild/plugin-react'));
  const { pluginQueryImports }: { pluginQueryImports: () => unknown } = await import(join(web, 'rsbuild/assets.ts'));
  const fixture = await hostFixture(root, 'installedVillageWeb.mjs');
  const services = new Set([
    '~/connection/runtime', '~/state/entities', '~/state/server', '~/state/threads', '~/state/session',
    '~/threadPopoutStore', '@t3tools/client-runtime/state/runtime',
  ]);
  return {
    plugins: [pluginReact(), pluginQueryImports()],
    resolve: {
      alias: {
        '~': join(web, 'src'),
        '@pierre/words/core$': join(web, 'node_modules/@pierre/words/dist/core.js'),
        '@pierre/words/wasm$': join(web, 'node_modules/@pierre/words/dist/words.wasm.mjs'),
      },
      dedupe: ['react', 'react-dom'],
    },
    source: { preEntry: [fixture] },
    output: { minify: false },
    performance: { printFileSize: false },
    tools: {
      rspack(
        config: { resolve: { modules: string[] }; plugins: unknown[] },
        { rspack }: { rspack: { NormalModuleReplacementPlugin: new (
          pattern: RegExp, replace: (resource: { context: string; request: string }) => void,
        ) => unknown } },
      ) {
        config.resolve.modules = ['node_modules', join(web, 'node_modules')];
        config.plugins.push(new rspack.NormalModuleReplacementPlugin(/^(~|@t3tools)\//, resource => {
          if (resource.context === join(web, 'src/components/plugins') && services.has(resource.request))
            resource.request = fixture;
        }));
      },
    },
  };
}

/** The thread's panel as T3 docks it: the project row, the thread's tools and the world. */
async function openLook(t: TestContext, host: Host, access: () => Access) {
  const { scope, release, entry, workspaceRoot, permissions } = host;
  const remote = dirname(join(host.destination, 'public', release.artifacts.web.entry));
  const page: Page = await openPanel(t, { remote, configureHost, pageOptions: {
    viewport: touch ? { width: 390, height: 844 } : { width: 1300, height: 900 }, hasTouch: touch, reducedMotion: 'reduce',
  } });
  // As a person finds it: the menu shut, and the first visit's line not yet put away.
  await page.evaluate(() => {
    localStorage.removeItem('tracedecay.walk.menu');
    localStorage.removeItem('tracedecay.world.welcomed');
  });
  const errors: string[] = [];
  page.on('pageerror', error => { errors.push(error.message); console.log('Page error', error.stack ?? error.message); });
  page.on('console', message => { if (message.type() === 'error') console.log('Console error', message.text().slice(0, 500)); });
  await page.exposeFunction('villageRpc', (_tag: string, input: { relativePath?: string }) =>
    input.relativePath === undefined ? host.readProjection() : host.readFileAt(input));
  await page.exposeFunction('villageRead', async (_identity: unknown, id: string, input: unknown) => {
    const state = access();
    if (state === 'offline') return { ok: false, code: 'unavailable', retryable: true };
    if (state === 'denied') return { ok: false, code: 'forbidden', retryable: false };
    return { ok: true, value: await host.read(id, input) };
  });
  await page.evaluate(options => window.startVillage(options), {
    scope, workspaceRoot, permissions, projection: await host.readProjection(), entry,
    projects: [
      { environmentId: scope.environmentId, id: scope.projectId, workspaceRoot },
      { environmentId: scope.environmentId, id: 'other', workspaceRoot: host.otherProjectRoot },
    ],
    listed: [{ projectId: scope.projectId, label: 'Library' }, { projectId: 'other', label: 'Other project' }],
  });
  return { page, errors };
}

const lookTest = (name: string, run: (t: TestContext) => Promise<void>) =>
  ownProcessTest(import.meta.filename, name, { skip: !process.env.T3_ROOT, timeout: 0 }, run);

lookTest('what lies over the world keeps to T3’s type, heights and corners at the docked, full and phone widths', async t => {
  await withVillageHost(t, async (host: Host) => {
    let access: Access = 'open';
    const { page, errors } = await openLook(t, host, () => access);
    // Docked beside a chat the panel is about 540 px wide. Acting at that width proves its controls can be reached.
    const look = lookRecorder(page, { touch, widths: touch ? [390] : [1300, 540], height: touch ? 844 : 900 });
    const choose = (control: Locator) => touch ? control.tap() : control.click();
    const button = (name: string | RegExp, parent: Page | Locator = page) => parent.getByRole('button', { name, exact: true });
    const walk = page.locator('.td-walk');
    const zone = (name: string) => page.locator(`.td-walk[data-zone="${name}"]:not([aria-disabled="true"])`);
    const world = page.locator('.td-town[data-ready="true"] canvas');
    // A picture is worth taking once the world has drawn the place at this size. Without a GPU that takes seconds,
    // and until then the canvas holds its last frame. A frame that never comes is the picture's loss, not a failure.
    const settle = async () => {
      await world.waitFor({ timeout: 90_000 });
      await page.waitForFunction(() => {
        const canvas = document.querySelector<HTMLCanvasElement>('.td-town-viewport canvas');
        if (!canvas?.clientWidth || !canvas.height) return false;
        const sized = Math.abs(canvas.width / canvas.height - canvas.clientWidth / canvas.clientHeight) < .03;
        const gate = document.querySelector<HTMLElement>('.td-walk[data-zone="Gate"]:not([data-follow="walking"])');
        return canvas.style.visibility !== 'hidden' && sized && (!gate || canvas.dataset.gate === gate.dataset.road);
      }, null, { timeout: 45_000 }).catch(() => console.log('The world had not drawn this place when its picture was taken.'));
    };
    // A baseline shows an earlier revision as far as it can be driven. Anything else must reach every state.
    const baseline = process.env.TD_LOOK_BASELINE === '1';
    const record = async (state: string, reach: () => Promise<unknown>, leave?: () => Promise<unknown>, ready = settle) => {
      try {
        await reach();
        await look.at(state, ready);
      } catch (error) {
        if (!baseline) throw error;
        console.log('Could not record', state, String(error).slice(0, 600));
      }
      await leave?.().catch(error => {
        if (!baseline) throw error;
        console.log('Could not leave', state, String(error).slice(0, 600));
      });
    };

    // Hold a direction until the walk reaches a zone.
    async function hold(key: 'ArrowUp' | 'ArrowDown', until: Locator) {
      await walk.focus();
      let release: () => Promise<unknown>;
      if (touch) {
        const box = (await button(key === 'ArrowUp' ? 'Walk forward' : 'Walk back', walk).boundingBox())!;
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart',
          touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2, id: 1 }] });
        release = async () => {
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          await cdp.detach();
        };
      } else {
        await page.keyboard.down(key);
        release = () => page.keyboard.up(key);
      }
      try {
        await until.waitFor({ timeout: 35_000 });
      } finally {
        await release();
      }
    }
    // A docked panel keeps what is not needed at every step in one menu.
    const more = walk.locator('.td-walk-more');
    const fromMenu = async (control: Locator) => {
      const opened = !await control.isVisible() && await more.isVisible();
      if (opened) await choose(more);
      await choose(control);
      // The menu stays open until it is put away. Later pictures show the walk as it is without it.
      if (opened && await more.getAttribute('aria-expanded') === 'true') await choose(more);
    };
    const stopped = (other?: string | null) => page.waitForFunction(from => {
      const walk = document.querySelector<HTMLElement>('.td-walk[data-zone="Gate"]:not([data-follow="walking"])');
      return walk && walk.dataset.road !== from;
    }, other ?? '', { timeout: 35_000 });

    try {
      const start = button('Walk Bramblewick');
      await walk.or(start).first().waitFor({ timeout: 90_000 });
      if (!await walk.count()) await choose(start);
      await zone(square).waitFor({ timeout: 90_000 });
      // A first visitor gets one line about moving and about what stands here. It goes for good when put away.
      const hello = page.locator('.td-town-hello');
      await record('first-visit', () => hello.waitFor(), async () => {
        await choose(hello.getByRole('button'));
        await hello.waitFor({ state: 'detached' });
      });
      await record('walk-square', settle);
      // Beside a chat the walk keeps in view only what every step needs: the project and the thread's two tools in
      // one row, where you are, what needs you, the menu, the four movement keys and the map. A real run counted 26.
      const narrow = touch ? 390 : 540;
      if (!baseline) assert.ok(look.controls('walk-square', narrow)! <= 13, `${look.controls('walk-square', narrow)} controls in a ${narrow} px panel`);
      if (await more.isVisible()) await record('walk-menu', async () => {
        await choose(more);
        await walk.locator('.td-walk-menu').waitFor();
      }, () => choose(more));

      // Walk up to the folder's gate, then on to the first file inside.
      await record('walk-gate', async () => {
        const footpath = walk.getByLabel('Choose a road');
        // The folder's road joins the list once its street is read.
        const road = await footpath.evaluateHandle((list: HTMLSelectElement) => new Promise<string>(found => {
          const look = () => {
            const value = [...list.options].map(option => option.value).find(value => {
              try {
                const [kind, , entry] = JSON.parse(value) as [string, string, string];
                return kind === 'path' && entry === 'src';
              } catch {
                return false;
              }
            });
            if (value) found(value);
            else setTimeout(look, 100);
          };
          look();
        })).then(handle => handle.jsonValue());
        await footpath.selectOption(road);
        await hold('ArrowUp', zone('Gate'));
        await walk.getByRole('region', { name: 'Neighbourhood entrance' }).waitFor();
      });
      const inspect = button('Inspect file', walk);
      await record('walk-door', async () => {
        for (let steps = 0; !await inspect.count(); steps++) {
          assert.ok(steps < 12, 'a file stands inside src');
          const from = await walk.getAttribute('data-road');
          await choose(button('Walk to next door', walk));
          await stopped(from);
        }
        await inspect.waitFor();
      });
      // Inside the building: the file's declarations beside it.
      await record('walk-file', async () => {
        await choose(button('Enter building', walk));
        await page.locator('.td-symbols').waitFor({ timeout: 35_000 });
      }, async () => {
        await choose(button('Street', walk));
        await page.locator('.td-symbols').waitFor({ state: 'detached' });
      });
      // The door's one primary action opens the thread's tools on this file.
      const drawer = page.locator('details.td-world-tools');
      await record('walk-inspect', async () => {
        await choose(inspect);
        await page.waitForFunction(() => document.querySelector<HTMLDetailsElement>('details.td-world-tools')?.open);
      }, async () => {
        await choose(drawer.locator(':scope > summary'));
        assert.equal(await drawer.evaluate((element: HTMLDetailsElement) => element.open), false);
      });

      // The Guild hall, where the other projects are reached.
      await record('walk-hall', async () => {
        await fromMenu(button('Projects', walk));
        await page.locator('.td-walk[data-zone="Gate"][data-road="hall"]:not([aria-disabled="true"])').waitFor({ timeout: 35_000 });
      });

      // Two requests wait, one of them with a delegate's delegate. The walker follows its thread to the file it edits.
      await host.advance();
      await page.evaluate(owner => window.updateOwner(owner), await host.readProjection());
      await record('walk-needs-you', async () => {
        await walk.locator('button[aria-label="Requests"] b').waitFor({ timeout: 30_000 });
        await stopped();
      });

      const details = page.locator('.td-squad-drawer');
      const closeDrawer = async () => {
        for (let closes = 0; closes < 3 && await details.count(); closes++) await choose(button('Close details'));
        await details.waitFor({ state: 'detached' });
      };
      await record('requests', async () => {
        await choose(button('Requests', walk));
        await page.locator('.td-squad-request').first().waitFor();
      }, closeDrawer);
      await record('agents', async () => {
        await fromMenu(button('Agents', walk));
        await page.locator('.td-squad-roster').waitFor();
      });
      await record('agent-details', async () => {
        await choose(page.locator('.td-squad-roster [data-resident-id]').first());
        await page.locator('.td-squad-inspector').waitFor();
      }, closeDrawer);

      const tools = drawer;
      await record('tools', async () => {
        await choose(tools.locator(':scope > summary'));
        await tools.locator('.td-impact').first().waitFor();
      });
      await record('tools-open', async () => {
        // Each section opens its form. Opening one moves the next, so they are opened where they stand.
        await tools.locator('.td-world-tools-content > details').evaluateAll(sections => {
          for (const section of sections) (section as HTMLDetailsElement).open = true;
        });
      }, async () => {
        await choose(tools.locator(':scope > summary'));
        assert.equal(await tools.evaluate((element: HTMLDetailsElement) => element.open), false);
      });

      // The Loom takes the world's place while it is open.
      const loom = page.locator('.td-thread-loom');
      await record('loom', async () => {
        await choose(page.locator('.td-world-toolbar > button').first());
        await loom.waitFor();
      }, async () => {
        await choose(loom.locator('header button').first());
        await loom.waitFor({ state: 'detached' });
      }, () => loom.locator('canvas').first().waitFor());

      // The map of the whole village.
      await record('map', async () => {
        await choose(button('Map overview', walk));
        await page.locator('.td-town-title').waitFor();
      });
      await record('map-explore', async () => {
        await choose(button('Explore'));
        await page.locator('.td-town-explore').waitFor();
      }, () => choose(button('Close Explore')));
      await record('map-resident', async () => {
        // The thread in hand may already be the one chosen.
        const caption = page.locator('.td-town-caption');
        if (!await caption.isVisible()) await choose(page.locator('button.td-town-label').first());
        await caption.waitFor();
      });

      // T3 stops answering, and then refuses the project.
      const notice = page.locator('.td-project-world-notice');
      access = 'offline';
      await record('notice-offline', () => notice.waitFor({ timeout: 90_000 }));
      access = 'denied';
      await record('notice-refused', () =>
        page.getByText('T3 did not allow this project to be read.').first().waitFor({ timeout: 90_000 }),
      undefined, () => notice.waitFor());
    } finally {
      await look.finish();
    }
    assert.deepEqual(errors, []);
  });
});
