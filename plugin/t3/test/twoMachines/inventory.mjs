// Lists one companion as {web: [[path, sha256]], server: [path], engine: sha256 of the unpacked addon}.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { gunzipSync } from 'node:zlib';

const installed = join(process.argv[2], 'plugin-artifacts/installed');
const [inventory] = readdirSync(installed);
const root = join(installed, inventory, 'files');
const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
  .map(entry => relative(root, join(entry.parentPath, entry.name)));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const addon = files.find(file => file.endsWith('.node.gz'));
console.log(JSON.stringify({
  web: files.filter(file => file.startsWith('web/'))
    .map(file => [file, sha256(readFileSync(join(root, file)))]),
  server: files.filter(file => !file.startsWith('web/')),
  engine: sha256(gunzipSync(readFileSync(join(root, addon)))),
}));
