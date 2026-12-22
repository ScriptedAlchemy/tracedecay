import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, rename, rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { digest } from './workerSources.mjs';

// One current allocation per physical checkout. It names every path by digest,
// so it can answer for names in the new census and keep the lots of departed
// ones, but it cannot tell anyone what they were called.
const limit = 16 * 1024 * 1024;
const fileLimit = 4 * limit;
/** The project's own checkout and every repository T3 can list in it. */
const checkouts = 129;
const filename = 'bramblewick-land-v3.json';
// Its plan predates side avenues. Every checkout is planned once more.
const retired = 'bramblewick-land-v2.json';

export const landName = checkout => path => digest(checkout + path);

function snapshot(checkout, survey) {
  // A digest alone occupies 64 ASCII bytes. Refuse oversized hints before
  // encoding them, while leaving the complete live survey intact.
  const { parcels: doors, streets: lanes, gone, closed, freed, peak, next } = survey;
  if ((doors.size + lanes.size + gone.size + closed.size) * 64 > limit) throw new Error('District cache is full');
  const id = landName(checkout);
  const parcels = Array.from(doors, ([path, parcel]) => [id(path), parcel]);
  const streets = Array.from(lanes, ([prefix, street]) => [id(prefix), street]);
  // Earlier releases read the first three fields and plan without the rest.
  const text = JSON.stringify([next, parcels, streets, { gone: [...gone], closed: [...closed], freed, peak }]);
  return [checkout, digest(checkout + text), text];
}

function restore([, , text]) {
  const [next, parcels, streets, left] = JSON.parse(text);
  return { keyed: true, next, parcels: new Map(parcels), streets: new Map(streets),
    ...(left && { ...left, gone: new Map(left.gone), closed: new Map(left.closed) }) };
}

async function read(directory) {
  if (!(await lstat(directory)).isDirectory()) throw new Error('Invalid worker cache directory');
  const file = await open(join(directory, filename), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
  if (!file) return [];
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > fileLimit) throw new Error('Invalid district cache size');
    const rows = JSON.parse(await file.readFile('utf8'));
    if (!Array.isArray(rows) || rows.length > checkouts || !rows.every(([checkout, hash, text]) =>
      /^[a-f0-9]{64}$/.test(checkout) && typeof text === 'string' && hash === digest(checkout + text))) {
      throw new Error('Invalid district cache');
    }
    return rows;
  } finally {
    await file.close();
  }
}

async function publish(directory, text, signal) {
  if (!(await lstat(directory)).isDirectory()) throw new Error('Invalid worker cache directory');
  const temporary = join(directory, '.' + filename + '.' + randomUUID());
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(text, { signal });
    } finally {
      await file.close();
    }
    signal.throwIfAborted();
    await rename(temporary, join(directory, filename));
    await rm(join(directory, retired), { force: true });
  } finally {
    await rm(temporary, { force: true });
  }
}

// Only the host's derived worker cache permits writing files. The standalone
// dashboard supplies its own `lots` store and the name of its checkout there. Readers with neither share bounded,
// process-local allocation hints across reopenings.
const local = { rows: [] };

export function districtCache(cache) {
  if (cache?.lots) return {
    checkout: cache.checkout,
    async previous(checkout) {
      const row = await cache.lots.previous(checkout);
      return row && restore(row);
    },
    save: ({ checkout, survey }, signal) => cache.lots.save(snapshot(checkout, survey), signal),
  };
  const directory = cache?.retention === 'derived' && typeof cache.directory === 'string' && isAbsolute(cache.directory) ? cache.directory : undefined;
  const state = directory ? {} : local;
  return {
    async previous(checkout) {
      if (!state.rows) state.rows = await read(directory);
      const row = state.rows.find(([id]) => id === checkout);
      return row && restore(row);
    },
    async save({ checkout, survey, own }, signal) {
      const row = [...snapshot(checkout, survey), ...(own ? ['own'] : [])];
      const [newest] = state.rows ?? [];
      if (newest?.[1] === row[1] && newest.length === row.length) return;
      const rows = [row, ...(state.rows ?? []).filter(([id]) => id !== checkout)];
      const sizes = rows.map(row => JSON.stringify(row).length + 1);
      let size = sizes.reduce((sum, size) => sum + size, 1);
      // The ones opened longest ago leave first. The project's own checkout never does.
      for (let i = rows.length - 1; i > 0 && (rows.length > checkouts || size > fileLimit); i--) if (rows[i][3] !== 'own') {
        size -= sizes[i];
        rows.splice(i, 1);
      }
      const text = JSON.stringify(rows);
      if (text.length > fileLimit) throw new Error('District allocation exceeds cache capacity');
      if (directory) await publish(directory, text, signal);
      state.rows = rows;
    },
  };
}
