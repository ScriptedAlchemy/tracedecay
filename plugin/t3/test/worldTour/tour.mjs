import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { machine } from './session.mjs';
import { openRecord, portion } from './record.mjs';
import { player } from './walker.mjs';

const strides = 4;

/** Visit every file of the first project that this machine was given. */
export async function tour(world, { project, checkout, shard, pages = 1, output, foot = 1, limit = Infinity, seconds = Infinity, log = console.log }) {
  const name = `${project}-${shard.index + 1}of${shard.count}`;
  const shots = join(output, 'shots');
  await mkdir(shots, { recursive: true });
  const record = await openRecord(join(output, name + '.jsonl'), { project, revision: checkout.revision, files: checkout.paths.length,
    release: world.release, renderer: world.renderer });
  const mine = portion(checkout.paths, shard);
  const waiting = new Set(mine.flat());
  for (const { path } of record.rows) waiting.delete(path);
  log(`${name}: ${waiting.size} files to visit, ${record.rows.length} already visited, ${pages} players`);
  const queue = mine.filter(stretch => stretch.some(path => waiting.has(path)));
  const started = Date.now(), before = machine(), kinds = new Map(), health = [];
  let visits = 0, checkoutId;
  let stop = false;
  const halt = () => { stop = true; };
  // A terminal and the parent can both send the same stop.
  process.on('SIGINT', halt);
  process.on('SIGTERM', halt);
  const spent = () => stop || visits >= limit || Date.now() - started > 1000 * seconds;

  async function lane(id) {
    let play;
    async function enterWorld() {
      if (play) await play.page.close();
      play = player(await world.open(id === 0 && !play ? world.first : await world.another()));
      await play.ready();
      if (foot > 0) {
        const door = await play.setOut();
        if (door && waiting.has(door.path)) await visit(door.path, 'held key', Date.now());
      }
    }
    async function capture(kind) {
      const seen = kinds.get(kind) ?? 0;
      kinds.set(kind, seen + 1);
      if (seen < 4) await play.page.screenshot({ path: join(shots, `${name}-${kind.replaceAll(/\W+/g, '-')}-${seen + 1}.png`) });
    }
    async function visit(path, how, since) {
      waiting.delete(path);
      const ms = Date.now() - since;
      const at = await play.look(path, checkoutId);
      checkoutId ??= (await play.here())?.checkoutId;
      const { room, problems } = await play.enter(path);
      const row = { path, how, ms, place: at.place, apart: at.apart, room, problems: [...at.problems, ...problems] };
      await record.append(row);
      for (const problem of row.problems) await capture(problem);
      if (!room.state.endsWith('room')) await capture('room ' + room.state);
      if (++visits % 100 === 0) {
        await capture('sample');
        health.push({ visits, player: id, minutes: +((Date.now() - started) / 60_000).toFixed(1), ...await play.memory() });
        log(`${name}: ${visits} visited, ${waiting.size} left, ${((Date.now() - started) / visits / 1000).toFixed(2)} s each`);
      }
    }
    let animated = 0;
    // Walk past at most a few doors that belong to someone else before asking for the next file.
    async function along() {
      for (let passed = 0; passed < strides && !spent();) {
        const shown = foot >= 1 || (animated = (animated + foot) % 1) < foot;
        await play.still(!shown);
        const since = Date.now(), door = await play.next();
        if (!door) return;
        if (waiting.has(door.path)) {
          passed = 0;
          await visit(door.path, shown ? 'arrow key' : 'arrow key, still motion', since);
        } else passed++;
      }
    }
    await enterWorld();
    for (let failures = 0; queue.length && !spent();) {
      const path = queue[0].find(path => waiting.has(path));
      if (!path) {
        queue.shift();
        continue;
      }
      // Leave the rest of this stretch to the others while walking through it.
      const stretch = queue.shift();
      waiting.delete(path);
      try {
        await play.still(true);
        const since = Date.now(), { arrived, reason } = await play.find(path);
        if (arrived) {
          await visit(path, 'find file', since);
          await along();
        } else {
          await record.append({ path, unreachable: reason, ms: Date.now() - since });
          visits++;
          await capture('unreachable ' + reason);
        }
        failures = 0;
      } catch (error) {
        log(`${name}: player ${id} stopped at ${path}: ${error.message.split('\n')[0]}`);
        await capture('stopped').catch(() => {});
        // The first failure may be the page's. A second one at the same file is the file's.
        if (++failures > 1) {
          await record.append({ path, unreachable: 'the game stopped answering', detail: error.message.split('\n')[0] });
          failures = 0;
        } else waiting.add(path);
        await enterWorld();
      }
      if (stretch.some(path => waiting.has(path))) queue.unshift(stretch);
    }
    return { reads: play.readTimes(), errors: [...new Set(play.errors)] };
  }
  const lanes = await Promise.all(Array.from({ length: pages }, (_, id) => lane(id)));
  await record.settled();
  const elapsed = Math.round((Date.now() - started) / 1000);
  const report = { name, visits, left: waiting.size, seconds: elapsed, renderer: world.renderer, chromium: world.chromium,
    before, after: machine(), lanes, health };
  await writeFile(join(output, `${name}-run-${Date.now()}.json`), JSON.stringify(report, null, 1));
  log(`${name}: ${visits} visited in ${elapsed} s, ${waiting.size} left`);
  return report;
}
