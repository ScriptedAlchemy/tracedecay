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
  let revision = 1, now = threads;
  return {
    request,
    read: ({ knownRevision }) => ({ ok: true, value: { revision, next: null,
      state: knownRevision === revision ? 'unchanged' : 'ready', threads: knownRevision === revision ? [] : now } }),
    ask(pending) {
      revision++;
      const last = threads.at(-1);
      now = [...threads.slice(0, -1), { ...last, revision: String(revision), watermark: revision, requests: pending ? [request] : [] }];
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

/** Hold the forward key inland, then take the next doors with the arrow key. */
async function walking(play, doors) {
  await clear(play.page);
  const started = Date.now();
  await play.setOut();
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

/** Ask for files all over the repository, twice, without showing the walk. */
async function streets(play, paths, count) {
  const chosen = Array.from({ length: count }, (_, i) => paths[Math.floor((i + .5) * paths.length / count)]);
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
  return { arriveMs: { first: times('first', 'ms'), again: times('again', 'ms') },
    roomMs: { first: times('first', 'roomMs'), again: times('again', 'roomMs') },
    failed: visits.filter(visit => visit.reason), readMs: play.readTimes(since) };
}

/** From a new request to a sign of it on screen, and the presses needed to open it. */
async function request(play, squad) {
  const { page } = play;
  const button = page.getByRole('button', { name: 'Requests', exact: true });
  const before = await button.textContent();
  const eventAt = await page.evaluate(() => performance.now());
  squad.ask(true);
  await page.evaluate(() => window.tourRefresh?.());
  const shown = await page.waitForFunction(before => {
    const visible = node => {
      if (!node?.checkVisibility()) return;
      const { x, y, width, height } = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(x + width / 2, y + height / 2)) && { width: Math.round(width), height: Math.round(height) };
    };
    const badge = [...document.querySelectorAll('button')].find(node => node.getAttribute('aria-label') === 'Requests');
    const size = badge?.textContent !== before && visible(badge);
    return size && { at: performance.now(), badge: { ...size, text: badge.textContent },
      lanterns: [...document.querySelectorAll('.td-town-request-landmark')].filter(visible).length };
  }, before, { timeout: 60_000 }).then(handle => handle.jsonValue());
  await button.click();
  const card = page.locator('.td-squad-request').filter({ has: page.getByText(squad.request.owner.requestId, { exact: true }) });
  await card.getByRole('button', { name: 'Open request', exact: true }).click();
  const [opened] = await page.waitForFunction(() => window.tourOpened.length && window.tourOpened).then(handle => handle.jsonValue());
  return { seenMs: shown.at - eventAt, badge: shown.badge, lanternsInView: shown.lanterns, presses: 2, scriptedOpenMs: opened.at - eventAt,
    right: opened.requestId === squad.request.owner.requestId };
}

/** Repeat one world's measurements and keep every run, with the machine's state around it. */
export async function measure(world, { project, checkout, runs, agents = 0, projects = 1, output }) {
  const survey = await world.invoke('project-map', '1', { directory: '', offset: 0, branches: false },
    { type: 'project', environmentId: world.environmentId, projectId: project });
  if (!survey.ok) throw new Error('The project could not be surveyed: ' + survey.code);
  const { checkoutId, branch } = survey.value;
  const code = checkout.paths.filter(path => /\.(tsx?|mjs|rs)$/.test(path));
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
    await part('walking', () => walking(play, 8));
    if (synthetic) await part('request', () => request(play, synthetic));
    else await part('streets', () => streets(play, checkout.paths, 8));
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
    drawnPerSecond: across(row => row.walking?.drawnPerSecond), restingCores: across(row => row.resting?.cores),
    arriveFirstMs: across(row => row.streets?.arriveMs.first.p50), arriveAgainMs: across(row => row.streets?.arriveMs.again.p50),
    heapMiB: across(row => row.memory?.heapMiB), browserMiB: across(row => row.memory?.browserMiB),
    requestSeenMs: across(row => row.request?.seenMs), failures: rows.reduce((sum, row) => sum + row.problems.length, 0),
  };
  const after = machine();
  // A busy machine measures its neighbours. This browser alone keeps the load below its share of the cores.
  const quiet = spread([before.load[0], ...rows.map(row => row.load)]).p50 <= .5 * before.cores;
  const file = join(output, `${project}-${agents}agents-${projects}projects-${Date.now()}.json`);
  await writeFile(file, JSON.stringify({ project, revision: checkout.revision, agents, projects, runs, quiet, settledMs: world.settledMs,
    renderer: world.renderer, chromium: world.chromium, release: world.release, seconds: (Date.now() - started) / 1000, before, after, summary, rows }, null, 1));
  console.log(JSON.stringify({ file, quiet, summary }));
}
