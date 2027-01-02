import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { digest } from './server.mjs';

/** What a companion carries: the name of its inventory and the digest of its native engine. @param {string} companion */
export async function shipped(companion) {
  const installed = join(companion, 'plugin-artifacts/installed');
  const [inventory] = await readdir(installed);
  const root = join(installed, String(inventory), 'files');
  const addon = (await readdir(root, { recursive: true })).find(file => file.endsWith('.node.gz'));
  return { inventory: String(inventory), engine: digest(gunzipSync(await readFile(join(root, String(addon))))) };
}

/** The digests of the engines that processes have mapped from files under `folder`, read from Linux's /proc. @param {string} folder */
export async function loadedEngines(folder) {
  const engines = new Set();
  for (const pid of (await readdir('/proc')).filter(name => /^\d+$/.test(name))) {
    // Other users' processes, and those that just ended, cannot be read.
    const maps = await readFile(`/proc/${pid}/maps`, 'utf8').catch(() => '');
    for (const row of new Set(maps.split('\n').map(line => line.slice(line.indexOf('/'))))) {
      if (!row.startsWith(folder + '/') || !/engine\.node(?: \(deleted\))?$/.test(row)) continue;
      const bytes = await readFile(`/proc/${pid}/root${row.replace(/ \(deleted\)$/, '')}`).catch(() => undefined);
      if (bytes) engines.add(digest(bytes));
    }
  }
  return [...engines];
}
