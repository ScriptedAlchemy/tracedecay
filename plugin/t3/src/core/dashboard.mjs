import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { deadlineState } from './deadline.ts';
import { queryFrameBytes } from './queryFrame.ts';
import { standaloneServerInfo } from './standaloneServerInfo.ts';

export class DashboardPackageError extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

// Every file the page needs, by name. A new packed model must be named here,
// or every installed dashboard is refused. `//dashboard:standalone_files_test`
// checks the real build against this list.
const named = ['gate.glb.pack', 'index.html', 'standalone.css', 'standalone.js', 'streets.glb.pack', 'workshop.glb.pack'];
const chunk = name => typeof name === 'string' && (/^world-[a-z0-9]+\.js(?:\.LICENSE\.txt)?$/.test(name) ||
  /^static\/css\/async\/[a-z0-9]+\.[a-f0-9]{10}\.css$/.test(name));

function servedFiles({ allFiles, gzip }) {
  const sources = [...new Set([...named, ...allFiles.filter(chunk)])].sort();
  const pairs = sources.filter(name => Object.hasOwn(gzip, name)).map(name => [name, name + '.gz']);
  return { sources, pairs, files: [...sources, ...pairs.map(([, encoded]) => encoded)].sort() };
}

/**
 * The names in a built dashboard's `asset-manifest.json` that make the
 * standalone reader refuse it: a file it would not serve, a file it serves
 * that the build lacks, a compressed copy mapped to the wrong file, and a name
 * listed twice or out of order. The reader accepts the manifest only when
 * this is empty.
 */
export function refusedDashboardFiles(manifest) {
  const { pairs, files } = servedFiles(manifest);
  const { allFiles, gzip } = manifest;
  const expected = new Set(files), listed = new Set(allFiles), compressed = Object.fromEntries(pairs);
  return [...new Set([
    ...allFiles.filter(name => !expected.has(name)),
    ...files.filter(name => !listed.has(name)),
    ...Object.keys(gzip).filter(name => gzip[name] !== compressed[name]),
    ...allFiles.filter((name, index) => index && !(allFiles[index - 1] < name)),
  ].map(String))].sort();
}

// Match scripts/check-dashboard-bundle.py on the bytes we will serve.
async function readDashboard() {
  const file = createRequire(import.meta.url).resolve('@tracedecay/dashboard/package.json');
  const { version, tracedecayDashboard: bundle } = JSON.parse(await readFile(file, 'utf8'));
  if (bundle?.formatVersion !== 1 || (standaloneServerInfo.version !== 'development' && version !== standaloneServerInfo.version))
    throw new DashboardPackageError('incompatible');
  const directory = join(dirname(file), 'app-dist');
  const manifest = JSON.parse(await readFile(join(directory, 'asset-manifest.json'), 'utf8'));
  if (refusedDashboardFiles(manifest).length) throw new DashboardPackageError('invalid-record');
  const { sources, pairs, files } = servedFiles(manifest);
  const digest = createHash('sha256').update('tracedecay-dashboard-bundle-v1\0');
  const size = n => {
    const encoded = Buffer.alloc(8);
    encoded.writeBigUInt64LE(BigInt(n));
    digest.update(encoded);
  };
  const entry = (name, bytes) => {
    digest.update(name + '\0');
    size(bytes.length);
    digest.update(bytes);
  };
  const contents = new Map();
  for (const name of files) {
    const bytes = await readFile(join(directory, name));
    entry(name, bytes);
    if (sources.includes(name)) contents.set(name, bytes);
  }
  if (pairs.length) {
    digest.update('\0tracedecay-dashboard-gzip-v1\0');
    size(pairs.length);
    for (const [name, encoded] of pairs) entry(name, Buffer.from(encoded));
  }
  if (digest.digest('hex') !== bundle.bundleSha256) throw new DashboardPackageError('invalid-record');
  return contents;
}

export async function startDashboard(client, history) {
  const contents = await readDashboard();
  const assets = new Map();
  for (const [name, bytes] of contents) {
    if (name === 'index.html') {
      assets.set('/', ['text/html; charset=utf-8', bytes.toString('utf8').replace('data-history="disabled"',
        history ? 'data-history="enabled"' : 'data-history="disabled"')]);
    } else {
      const type = name.endsWith('.js') ? 'text/javascript; charset=utf-8' :
        name.endsWith('.css') ? 'text/css; charset=utf-8' :
        name.endsWith('.txt') ? 'text/plain; charset=utf-8' : 'application/octet-stream';
      assets.set('/' + name, [type, bytes]);
    }
  }
  const token = randomBytes(32).toString('base64url');
  const server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    // Building models carry their textures inside them, and three.js reads each one through a blob address.
    response.setHeader('Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    const reply = (code, value) => response.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    const { method, url, headers } = request;
    if (headers.host !== host) return reply(403, { state: 'denied' });
    if (method === 'GET' && assets.has(url)) {
      const [type, body] = assets.get(url);
      return response.writeHead(200, { 'Content-Type': type }).end(body);
    }
    const name = url.slice('/api/'.length);
    if (method !== 'POST' || !url.startsWith('/api/') || !Object.hasOwn(client, name))
      return reply(404, { state: 'unsupported' });
    if (headers.origin !== origin || headers.authorization !== 'Bearer ' + token ||
        headers['content-type'] !== 'application/json') return reply(403, { state: 'denied' });
    const length = Number(headers['content-length']);
    if (!Number.isSafeInteger(length) || length < 1 || length > queryFrameBytes)
      return reply(400, { state: 'invalid-input' });
    const controller = new AbortController();
    response.once('close', () => controller.abort());
    let input;
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      input = JSON.parse(Buffer.concat(chunks).toString());
    } catch {
      return reply(400, { state: 'invalid-input' });
    }
    try {
      reply(200, await client[name](input, controller.signal));
    } catch (error) {
      const deadline = deadlineState(error);
      if (deadline) return reply(408, deadline);
      if (error.reason) return reply(error.reason === 'invalid-input' ? 400 : error.reason === 'denied' ? 403 : 409,
        { state: error.reason });
      reply(500, { state: 'internal-error' });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const host = '127.0.0.1:' + server.address().port;
  const origin = 'http://' + host;
  return {
    url: origin + '/#' + token,
    close() {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      return closed;
    },
  };
}
