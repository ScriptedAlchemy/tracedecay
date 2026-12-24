// Sends the client's browser to the host, then checks what each machine loaded.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { quote } from './machines.mjs';

const scripts = 'td/plugin/t3/test/twoMachines';
// How ELF, 64-bit and universal Mach-O files start.
const native = ['7f454c46', 'cffaedfe', 'cafebabe'];

export async function visit({ there, client, out, port, world, name, first = false, companion }) {
  const folder = `run/browser-${name}`;
  const request = { url: `http://127.0.0.1:${port}`, directory: folder, first, ...world };
  const code = await there.pairingCode('two-machine browser');
  const watch = there.machine.start(`node ${scripts}/loaded.mjs ${there.base}`, ['pipe', 'pipe', 'inherit']);
  const watched = text(watch.stdout);
  const { steps, sockets } = JSON.parse(await client.run(`mkdir -p run; node ${scripts}/browser.mjs ${quote(JSON.stringify(request))}`,
    { input: code, timeout: 420_000 }).finally(() => watch.stdin.end()));
  const { engines } = JSON.parse(await watched);
  const captures = join(out, 'browser-' + name);
  mkdirSync(captures, { recursive: true });
  const copy = client.start(`tar -cf - -C ${folder} .`, ['ignore', 'pipe', 'inherit']);
  const unpack = spawn('tar', ['-xf', '-', '-C', captures], { stdio: ['pipe', 'inherit', 'inherit'] });
  copy.stdout.pipe(unpack.stdin);
  assert.equal((await once(unpack, 'close'))[0], 0);
  await client.run(`rm -rf ${folder}`);
  writeFileSync(join(captures, 'steps.json'), JSON.stringify(steps, null, 2));
  assert.equal(steps.failed, undefined, JSON.stringify(steps, null, 2));

  // Every plugin file the browser received is a web file of the installed release, byte for byte.
  const received = JSON.parse(readFileSync(join(captures, 'received.json'), 'utf8'));
  const remote = received.filter(row => row.status === 200 && new URL(row.url).pathname.startsWith('/federation/installed/'));
  assert.ok(remote.length > 0, 'the browser loaded no plugin file');
  const listed = JSON.parse(await there.machine.run(`node ${scripts}/inventory.mjs ${companion}`));
  const web = new Map(listed.web);
  // One file can load on several pages. Each must have been read whole at least once.
  const whole = remote.filter(row => row.sha256);
  assert.deepEqual(new Set(whole.map(row => row.url)), new Set(remote.map(row => row.url)), 'a plugin file never arrived whole');
  for (const row of whole) {
    const file = decodeURIComponent(new URL(row.url).pathname.split('/').slice(4).join('/'));
    assert.ok(file.startsWith('web/'), `${row.url} is not a web file`);
    assert.equal(row.sha256, web.get(file), `${file} differs from the installed release`);
  }
  assert.deepEqual(received.filter(row => native.includes(row.starts) || /\.node(\.gz)?$|engine\.mjs/.test(new URL(row.url).pathname)), [],
    'the browser received a native file');
  const origins = [...new Set(received.map(row => new URL(row.url)).filter(url => /^https?:$/.test(url.protocol)).map(url => url.origin))];

  // Asking for the server's files by name gives nothing either.
  const base = new URL(remote[0].url).pathname.split('/').slice(0, 4).join('/');
  const denied = JSON.parse(await client.run(`node -e ${quote(`Promise.all(JSON.parse(process.argv[1]).map(url =>
    fetch(url).then(r => r.status))).then(rows => console.log(JSON.stringify(rows)))`)} ${quote(JSON.stringify(
    listed.server.map(file => `http://127.0.0.1:${port}${base}/${file}`)))}`));
  assert.ok(denied.length > 0 && denied.every(status => status === 404), `server files answered ${denied}`);

  // The engine ran on the host, as the bytes the installed release declares.
  assert.ok(engines.length > 0, 'no process on the host loaded the native engine');
  for (const engine of engines) {
    assert.match(engine.kind, /^ELF/);
    assert.equal(engine.sha256, listed.engine, 'the host loaded another engine');
  }
  const pluginFiles = [...new Map(whole.map(({ url, bytes, sha256 }) =>
    [url, { file: new URL(url).pathname.split('/').slice(4).join('/'), bytes, sha256 }])).values()];
  return { summary: { ...steps, pluginFiles: pluginFiles.length, serverFilesRefused: denied.length, engine: engines[0].kind }, steps, sockets, origins,
    pluginFiles, refused: listed.server, hostEngine: engines };
}
