import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { population } from '../population.mjs';
import { machine, residentBytes } from './session.mjs';
import { spread } from './record.mjs';
import { player } from './walker.mjs';

const seconds = count => new Promise(resolve => setTimeout(resolve, 1000 * count));

/** Residents are synthetic. Their files, streets and checkout are the repository's own. */
function squad(size, options) {
  const { threads, request } = population(size, options);
  for (const thread of threads) thread.requests = [];
  let revision = 1, now = threads;
  return {
    request,
    read: ({ knownRevision }) => ({ ok: true, value: { revision, next: null,
      state: knownRevision === revision ? 'unchanged' : 'ready', threads: knownRevision === revision ? [] : now } }),
    ask() {
      revision++;
      const last = threads.at(-1);
      now = [...threads.slice(0, -1), { ...last, revision: String(revision), watermark: revision, requests: [request] }];
    },
  };
}

/** From mounting the page to the first drawn world and the first click it answers. */
async function opening(play) {
  const { page } = play;
  const button = page.getByRole('button', { name: 'Map overview' });
  await button.waitFor({ timeout: 120_000 });
  const controlsAt = await page.evaluate(() => performance.now());
  const box = await button.boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  const answeredAt = await page.waitForFunction(() => document.querySelector('canvas[data-view="map"]') && performance.now(),
    undefined, { timeout: 120_000 }).then(handle => handle.jsonValue());
  const { mountAt, draws: [firstDraw], clicks: [clickAt] } = await page.evaluate(() => window.tourLog);
  await page.keyboard.press('m');
  await play.walk.waitFor();
  await play.ready();
  const readyAt = await page.evaluate(() => performance.now());
  return { firstFrameMs: firstDraw - mountAt, controlsMs: controlsAt - mountAt, clickToAnswerMs: answeredAt - clickAt,
    firstAnswerMs: answeredAt - mountAt, streetReadyMs: readyAt - mountAt };
}

const clear = page => page.evaluate(() => { window.tourLog.frames.length = window.tourLog.draws.length = 0; });

/** Hold the forward key inland to a file, then take the next doors with the arrow key. */
async function walking(play, doors, isFile) {
  await clear(play.page);
  const started = Date.now();
  await play.setOut(isFile);
  const approachMs = Date.now() - started;
  let walked = 0;
  while (walked < doors && await play.next()) walked++;
  const { frames, draws } = await play.page.evaluate(() => window.tourLog);
  return { approachMs, doors: walked, seconds: (Date.now() - started) / 1000, frameMs: spread(frames),
    over50: frames.filter(ms => ms > 50).length / frames.length, drawnPerSecond: draws.length / ((Date.now() - started) / 1000) };
}

/** Processor time of the whole browser while the player stands still. */
async function resting(world, play, length) {
  await seconds(3);
  await clear(play.page);
  const total = rows => rows.reduce((sum, row) => sum + row.cpuTime, 0);
  const before = await world.processes(), started = Date.now();
  await seconds(length);
  const after = await world.processes(), elapsed = (Date.now() - started) / 1000;
  const draws = await play.page.evaluate(() => window.tourLog.draws.length);
  return { cores: +((total(after) - total(before)) / elapsed).toFixed(3), drawnPerSecond: +(draws / elapsed).toFixed(1) };
}

const spaced = (paths, count) => Array.from({ length: count }, (_, i) => paths[Math.floor((i + .5) * paths.length / count)]);

/** Ask for each file twice, without showing the walk. */
async function streets(play, chosen) {
  await play.still(true);
  const visits = [];
  const since = Date.now();
  for (const pass of ['first', 'again']) for (const path of chosen) {
    const started = Date.now(), { arrived, reason } = await play.find(path);
    const ms = Date.now() - started;
    if (!arrived) {
      visits.push({ pass, path, reason });
      continue;
    }
    const { room } = await play.enter(path);
    visits.push({ pass, path, ms, roomMs: room.ms, room: room.state });
  }
  const times = (pass, key) => spread(visits.filter(visit => visit.pass === pass).map(visit => visit[key]));
  return { visits, arriveMs: { first: times('first', 'ms'), again: times('again', 'ms') },
    roomMs: { first: times('first', 'roomMs'), again: times('again', 'roomMs') },
    failed: visits.filter(visit => visit.reason), readMs: play.readTimes(since) };
}

/** Anything on screen that says an agent is waiting. The page reads its agents every five seconds. */
const sign = (page, ms) => page.waitForFunction(() => {
  const shown = node => {
    if (!node.checkVisibility()) return false;
    const { x, y, width, height } = node.getBoundingClientRect();
    return node.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  };
  const what = [['lantern', '.td-town-request-landmark'], ['button', 'button[aria-label="Requests"][data-attention="true"]'], ['resident', '[data-character]']]
    .flatMap(([kind, selector]) => [...document.querySelectorAll(selector)].filter(shown)
      .filter(node => kind !== 'resident' || /\d request/.test(node.textContent)).map(node => {
        const { width, height } = node.getBoundingClientRect();
        return { kind, text: node.textContent.trim(), width: Math.round(width), height: Math.round(height) };
      }));
  return what.length && { at: performance.now(), what };
}, undefined, { timeout: ms }).then(handle => handle.jsonValue(), () => undefined);

/** Ask while the player is on foot. If nothing shows it, look at the map, then open the request. */
async function request(play, squad) {
  const { page, walk } = play, { requestId } = squad.request.owner;
  const eventAt = await page.evaluate(() => performance.now());
  squad.ask();
  const onFoot = await sign(page, 16_000);
  await walk.focus();
  await page.keyboard.press('m');
  const mapAt = await page.evaluate(() => performance.now());
  const onMap = await sign(page, 16_000);
  const openingAt = await page.evaluate(() => performance.now());
  await page.keyboard.press('m');
  await walk.getByRole('button', { name: 'Requests', exact: true }).click();
  const card = page.locator('.td-squad-request').filter({ has: page.getByText(requestId, { exact: true }) });
  await card.getByRole('button', { name: 'Open request', exact: true }).click();
  const [opened] = await page.waitForFunction(() => window.tourOpened.length && window.tourOpened).then(handle => handle.jsonValue());
  return { onFootMs: onFoot ? onFoot.at - eventAt : null, onFoot: onFoot?.what ?? 'nothing in 16 s', mapToSignMs: onMap ? onMap.at - mapAt : null,
    onMap: onMap?.what.slice(0, 6) ?? 'nothing in 16 s', scriptedOpenMs: opened.at - openingAt, right: opened.requestId === requestId };
}

/** Repeat one world's measurements and keep every run, with the machine's state around it. */
export async function measure(world, { project, checkout, runs, agents = 0, projects = 1, files = spaced(checkout.paths, 8), output }) {
  const survey = await world.invoke('project-map', '1', { directory: '', offset: 0, branches: false },
    { type: 'project', environmentId: world.environmentId, projectId: project });
  if (!survey.ok) throw new Error('The project could not be surveyed: ' + survey.code);
  const { checkoutId, branch } = survey.value;
  const code = checkout.paths.filter(path => /\.(tsx?|mjs|rs)$/.test(path));
  const known = new Set(checkout.paths), isFile = path => known.has(path);
  const rows = [], started = Date.now(), before = machine();
  for (let run = 0; run < runs; run++) {
    const row = { run, load: machine().load[0], problems: [] };
    const synthetic = agents && squad(agents, { environmentId: world.environmentId, projectId: project,
      checkout: { id: checkoutId, name: project, branch }, paths: code.filter((_, i) => i % Math.ceil(code.length / 40) === 0) });
    const page = run ? await world.another() : world.first;
    const play = player(await world.open(page, synthetic?.read));
    const part = async (name, work) => {
      try { row[name] = await work(); } catch (error) {
        row.problems.push(name + ': ' + error.message.split('\n')[0]);
        await page.screenshot({ path: join(output, `${project}-${agents}a-${projects}p-${run}-${name}.png`) }).catch(() => {});
      }
    };
    await mkdir(output, { recursive: true });
    await part('opening', () => opening(play));
    await part('resting', () => resting(world, play, 8));
    await part('walking', () => walking(play, 8, isFile));
    await part('restingInland', () => resting(world, play, 8));
    if (synthetic) await part('request', () => request(play, synthetic));
    else await part('streets', () => streets(play, files));
    await part('memory', async () => ({ ...await play.memory(), browserMiB: Math.round(residentBytes((await world.processes()).map(row => row.id)) / 2 ** 20) }));
    row.errors = play.errors;
    rows.push(row);
    console.log(JSON.stringify(row));
    if (page !== world.first) await page.close();
    else await page.evaluate(() => window.unmount());
  }
  const across = pick => spread(rows.map(pick));
  const summary = {
    firstFrameMs: across(row => row.opening?.firstFrameMs), firstAnswerMs: across(row => row.opening?.firstAnswerMs),
    clickToAnswerMs: across(row => row.opening?.clickToAnswerMs), streetReadyMs: across(row => row.opening?.streetReadyMs),
    walkingFrameP50: across(row => row.walking?.frameMs.p50), walkingFrameP95: across(row => row.walking?.frameMs.p95),
    drawnPerSecond: across(row => row.walking?.drawnPerSecond), restingCores: across(row => row.resting?.cores), restingInlandCores: across(row => row.restingInland?.cores),
    arriveFirstMs: across(row => row.streets?.arriveMs.first.p50), arriveAgainMs: across(row => row.streets?.arriveMs.again.p50),
    heapMiB: across(row => row.memory?.heapMiB), browserMiB: across(row => row.memory?.browserMiB),
    requestOnFootMs: across(row => row.request?.onFootMs), requestOnMapMs: across(row => row.request?.mapToSignMs), failures: rows.reduce((sum, row) => sum + row.problems.length, 0),
  };
  const after = machine();
  // A busy machine measures its neighbours. This browser alone keeps the load below its share of the cores.
  const quiet = spread([before.load[0], ...rows.map(row => row.load)]).p50 <= .5 * before.cores;
  const file = join(output, `${project}-${agents}agents-${projects}projects-${Date.now()}.json`);
  await writeFile(file, JSON.stringify({ project, revision: checkout.revision, agents, projects, runs, quiet, settledMs: world.settledMs,
    renderer: world.renderer, chromium: world.chromium, release: world.release, seconds: (Date.now() - started) / 1000, before, after, summary, rows }, null, 1));
  console.log(JSON.stringify({ file, quiet, summary }));
}
