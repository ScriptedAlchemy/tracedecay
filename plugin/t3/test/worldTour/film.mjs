import { mkdir, readdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { player } from './walker.mjs';

/** Files with code from different neighbourhoods, spread from the shore inland by the game's own answer. */
export function route(paths, stops) {
  const byNeighbourhood = Map.groupBy(paths.filter(path => /\.(tsx?|mjs|jsx?|rs)$/.test(path) && path.includes('/')),
    path => path.split('/').slice(0, 2).join('/'));
  const named = [...byNeighbourhood].filter(([, files]) => files.length > 3).sort(([a], [b]) => a < b ? -1 : 1);
  return Array.from({ length: Math.min(stops, named.length) }, (_, i) => {
    const [, files] = named[Math.floor((i + .5) * named.length / Math.min(stops, named.length))];
    // A deep file shows the inland streets. Its directory has the longest path.
    return files.toSorted((a, b) => b.split('/').length - a.split('/').length || (a < b ? -1 : 1))[0];
  });
}

/** Record one walk: the harbour, inland streets of several neighbourhoods, rooms, the map and the way back. */
export async function film(world, { project, checkout, stops, output }) {
  const shots = join(output, 'film');
  await mkdir(shots, { recursive: true });
  const play = player(await world.open(world.first)), { page } = play;
  const began = Date.now(), scenes = [];
  const scene = async (name, detail = {}) => {
    const frame = `${project}-${String(scenes.length + 1).padStart(2, '0')}-${name.replaceAll(/\W+/g, '-').slice(0, 60)}.png`;
    await page.screenshot({ path: join(shots, frame) });
    scenes.push({ at: +((Date.now() - began) / 1000).toFixed(1), name, frame, ...detail });
  };
  const pause = ms => page.waitForTimeout(ms);
  const isFile = path => new Set(checkout.paths).has(path);
  await play.ready();
  await pause(1500);
  await scene('harbour square');
  const first = await play.setOut(isFile);
  if (first) await play.look(first.path);
  await scene('first door', { path: first?.path });
  for (let i = 0; i < 2; i++) {
    const door = await play.next();
    if (!door) break;
    await play.look(door.path);
  }
  await scene('along the first street');
  for (const path of route(checkout.paths, stops)) {
    const { arrived, reason } = await play.find(path);
    if (!arrived) {
      await scene('not reached', { path, reason });
      continue;
    }
    await pause(900);
    const seen = await play.look(path);
    await scene('door ' + dirname(path), { path, ...seen });
    const { room } = await play.enter(path, () => scene('room ' + path, { path }).then(() => pause(900)));
    scenes.at(-1).room = room;
    const closer = await play.next();
    if (closer) {
      await play.look(closer.path);
      await scene('next door', { path: closer.path });
    }
  }
  await play.walk.focus();
  await page.keyboard.press('m');
  await page.locator('canvas[data-view="map"]').waitFor();
  await pause(2500);
  await scene('map');
  await page.keyboard.press('m');
  await play.walk.waitFor();
  await play.walk.getByRole('button', { name: 'Return to square' }).click();
  await pause(1500);
  await scene('back at the harbour');
  const seconds = (Date.now() - began) / 1000;
  await page.context().close();
  const [video] = (await readdir(join(output, 'video'))).filter(name => name.endsWith('.webm') && !name.startsWith(project));
  if (video) await rename(join(output, 'video', video), join(output, 'video', project + '.webm'));
  await writeFile(join(output, project + '-film.json'), JSON.stringify({ project, revision: checkout.revision, seconds,
    renderer: world.renderer, scenes, errors: play.errors }, null, 1));
  console.log(`${project}: ${scenes.length} scenes in ${seconds.toFixed(0)} s`);
}
