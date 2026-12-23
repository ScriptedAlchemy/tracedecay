// Watches one test server for processes that map a native engine (Linux).
//   node loaded.mjs <server folder>
// Prints what it saw as JSON when its input closes.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const folder = resolve(process.argv[2]) + '/';
const engines = new Map();
function look() {
  for (const pid of readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
    let maps;
    // Other users' processes, and those that just ended, cannot be read.
    try { maps = readFileSync(`/proc/${pid}/maps`, 'utf8'); } catch { continue; }
    for (const row of maps.split('\n')) {
      const at = row.indexOf(folder);
      const file = at < 0 ? '' : row.slice(at).replace(/ \(deleted\)$/, '');
      if (!file.endsWith('engine.node') || engines.has(pid + file)) continue;
      let bytes;
      try { bytes = readFileSync(`/proc/${pid}/root${file}`); } catch { continue; }
      engines.set(pid + file, { pid: Number(pid), file: file.slice(folder.length),
        sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length,
        kind: bytes.readUInt32BE(0) === 0x7f454c46 ? `ELF machine 0x${bytes.readUInt16LE(18).toString(16)}` : 'not ELF' });
    }
  }
}
const timer = setInterval(look, 1000);
process.stdin.on('end', () => {
  clearInterval(timer);
  look();
  console.log(JSON.stringify({ engines: [...engines.values()] }));
}).resume();
