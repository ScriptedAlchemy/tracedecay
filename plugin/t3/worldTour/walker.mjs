import { spread } from './record.mjs';

const keys = { up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight' };
const gate = '.td-walk[data-zone="Gate"]:not([data-follow="walking"])';
const addressOf = road => {
  try {
    const [kind, checkoutId, path] = JSON.parse(road);
    return kind === 'path' ? { checkoutId, path } : undefined;
  } catch { return undefined; }
};

/**
 * One player. Every move goes through a control the player has, and every
 * answer comes from the sign, the mounted scene or the room. Nothing here
 * knows how the land is laid out, so a new layout needs no change.
 */
export function player({ page, reads, errors, cdp }) {
  const walk = page.getByRole('group', { name: 'Walk Bramblewick' });
  const road = () => walk.getAttribute('data-road');
  const here = async () => addressOf(await road());
  const press = key => page.keyboard.press(keys[key]);
  async function hold(key, until) {
    await walk.focus();
    await page.keyboard.down(keys[key]);
    try { return await until(); } finally { await page.keyboard.up(keys[key]); }
  }
  /** With still motion the game finishes a guided walk at once instead of showing it. */
  const still = on => page.emulateMedia({ reducedMotion: on ? 'reduce' : 'no-preference' });
  const arrive = from => page.waitForFunction(({ gate, from }) => {
    const at = document.querySelector(gate)?.dataset.road;
    return at && at !== from && at;
  }, { gate, from }, { timeout: 60_000 }).then(handle => handle.jsonValue()).then(addressOf);

  /** Ask the game to walk to a file. It answers with the door, or with its own reason. */
  async function find(path) {
    // Fields of a closed box have no role yet.
    const form = walk.locator('details').filter({ has: page.locator('input[name="path"]') });
    if (!await form.count()) await walk.getByRole('button', { name: 'Return to square' }).click({ timeout: 5000 }).catch(() => {});
    if (!await form.evaluate(node => node.open)) await form.locator('summary').click();
    await form.locator('input[name="path"]').fill(path);
    await form.getByRole('button', { name: 'Walk to file' }).click();
    const answer = await page.waitForFunction(({ gate, path }) => {
      const at = document.querySelector(gate)?.dataset.road;
      if (at?.startsWith('["path"') && JSON.parse(at)[2] === path) return { arrived: true };
      const walk = document.querySelector('.td-walk'), reason = walk?.dataset.routeFailure;
      const asked = [...walk?.querySelectorAll('.td-walk-sign button') ?? []].some(button => button.textContent === 'Follow ' + path);
      return reason && asked && { reason };
    }, { gate, path }, { timeout: 90_000 }).then(handle => handle.jsonValue(), error => {
      if (error.name === 'TimeoutError') return { reason: 'no answer in 90 s' };
      throw error;
    });
    return answer;
  }

  /** Take one step to the next door on the road, with the arrow key. */
  async function next() {
    const from = await road();
    const door = walk.getByRole('button', { name: 'Walk to next door' });
    if (!await door.waitFor({ timeout: 8000 }).then(() => true, () => false)) return;
    await walk.focus();
    await press('right');
    return arrive(from);
  }

  /** What the player sees at this door. */
  async function look(path, checkoutId) {
    const problems = [];
    const seen = await page.waitForFunction(() => {
      const walk = document.querySelector('.td-walk'), sign = walk?.querySelector('.td-walk-sign strong');
      const place = window.tourPlace(walk?.dataset.road), gate = document.querySelector('.td-town canvas')?.dataset.gate;
      window.tourSeen = { road: walk?.dataset.road, key: sign?.title, text: sign?.textContent, place, gate, walker: window.tourWalker() };
      // The scene names a building when it next draws.
      return place && gate === walk.dataset.road && window.tourSeen;
    }, undefined, { timeout: 10_000 }).then(handle => handle.jsonValue(), () => page.evaluate(() => window.tourSeen));
    if (!seen.place) return { problems: ['no building at the door'] };
    const at = addressOf(seen.road);
    if (at?.path !== path || checkoutId && at.checkoutId !== checkoutId) problems.push('wrong address');
    if (seen.key !== seen.road || seen.text !== path) problems.push('wrong sign');
    if (seen.gate !== seen.road) problems.push('the scene shows another building');
    const { place, walker } = seen;
    const apart = walker && +Math.hypot(walker[0] - place[0], walker[2] - place[2]).toFixed(2);
    if (!(apart <= 8)) problems.push('not at the building');
    return { place, apart, sign: seen.text, problems };
  }

  /** Open the door, wait for the room and come back to the same door. A refused room gets one more try. */
  async function enter(path, inspect) {
    const first = await openRoom(path, inspect);
    if (!['refused', 'did not open'].includes(first.room.state)) return first;
    const again = await openRoom(path, inspect);
    again.room.refusedOnce = first.room.reason ?? first.room.state;
    return again;
  }
  async function openRoom(path, inspect) {
    const before = await road(), started = Date.now();
    await walk.focus();
    await page.keyboard.press('Enter');
    const room = await page.waitForFunction(() => {
      const room = document.querySelector('.td-walk .td-symbols');
      if (!room) return;
      const problem = [...room.querySelectorAll('[role="alert"]')].find(node => node.checkVisibility())?.textContent;
      if (problem) return { state: 'refused', reason: problem };
      const list = room.querySelector('.td-place-file'), summary = list?.querySelector('small')?.textContent;
      const title = room.querySelector('header')?.textContent;
      const empty = /\b0 declarations\b/.test(summary);
      if (room.dataset.interior) return room.dataset.model === 'ready' && list
        ? { state: empty ? 'empty room' : 'room', summary, title, ...(empty && { reason: list.querySelector('p')?.textContent }) } : undefined;
      if (list) return { state: 'directory only', summary, title, reason: list.querySelector('p')?.textContent };
      if (room.querySelector('[role="status"]')) return;
      const reason = room.querySelector('p')?.textContent;
      return reason && { state: 'no source', reason, title };
    }, undefined, { timeout: 60_000, polling: 50 }).then(handle => handle.jsonValue(), error => {
      if (error.name === 'TimeoutError') return { state: 'did not open' };
      throw error;
    });
    room.ms = Date.now() - started;
    await inspect?.();
    const problems = [];
    if (room.title && !room.title.includes(path)) problems.push('the room names another file');
    const inside = page.locator('.td-walk .td-symbols');
    if (await inside.count()) {
      await inside.getByRole('button', { name: 'Street', exact: true }).click();
      await inside.waitFor({ state: 'detached' });
    }
    if (await road() !== before) problems.push('left the room at another door');
    delete room.title;
    return { room, problems };
  }

  async function ready() {
    const start = page.getByRole('button', { name: 'Walk Bramblewick' });
    await walk.or(start).first().waitFor({ timeout: 120_000 });
    if (!await walk.count()) await start.click();
    await walk.waitFor({ timeout: 120_000 });
    // The first street has to be surveyed before a file can be found.
    await page.waitForFunction(() => [...document.querySelectorAll('[aria-label="Village footpath"] option')]
      .some(option => option.value.startsWith('["path"')), undefined, { timeout: 180_000 }).catch(error => {
      throw new Error('No street in 180 s. Reads: ' + JSON.stringify(reads.slice(-12).map(({ operationId, ms, ok, code }) =>
        [operationId, ms, ok ? 'ok' : code])), { cause: error });
    });
    // The walk is disabled until its coast stands. Keys pressed before that are dropped.
    await page.locator('.td-walk:not([aria-disabled="true"])').waitFor({ timeout: 120_000 });
    await walk.focus();
  }

  /** From the quay, choose the first street, hold the forward key to its first gate, then walk past folder gates to a file. */
  async function setOut(isFile = () => true) {
    const footpath = walk.getByRole('combobox', { name: 'Village footpath' });
    for (let i = 0; i < 400 && !(await footpath.inputValue()).startsWith('["path"'); i++) await press('right');
    await hold('up', () => page.locator('.td-walk[data-zone="Gate"]').waitFor({ timeout: 180_000 }));
    // A folder is a gate, never a building. Walk on to a file's door.
    for (let steps = 0; steps < 12; steps++) {
      const at = await here();
      if (at && isFile(at.path)) return at;
      if (!await next()) return;
    }
    const at = await here();
    return at && isFile(at.path) ? at : undefined;
  }

  async function memory() {
    await cdp.send('HeapProfiler.collectGarbage');
    const { usedSize } = await cdp.send('Runtime.getHeapUsage');
    return { heapMiB: +(usedSize / 2 ** 20).toFixed(1), ...await page.evaluate(() => window.tourGraphics()) };
  }
  const readTimes = (since = 0) => {
    const kinds = Map.groupBy(reads.filter(read => read.at >= since && read.ms !== undefined), read => read.operationId);
    return Object.fromEntries([...kinds].map(([kind, rows]) => [kind,
      { ...spread(rows.map(row => row.ms)), failed: rows.filter(row => !row.ok).length }]));
  };
  return { page, walk, reads, errors, cdp, road, here, press, hold, still, arrive, find, next, look, enter, ready, setOut, memory, readTimes };
}
