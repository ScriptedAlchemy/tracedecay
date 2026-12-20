import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { deadlineState } from './deadline.ts';
import { queryFrameBytes } from './queryFrame.ts';

export async function startDashboard(client, history) {
  const directory = dirname(createRequire(import.meta.url).resolve('@tracedecay/dashboard/asset-manifest.json'));
  const asset = name => readFile(join(directory, name), 'utf8');
  const assets = new Map([
    ['/', ['text/html', (await asset('standalone.html')).replace('data-history="disabled"',
      history ? 'data-history="enabled"' : 'data-history="disabled"')]],
    ['/standalone.js', ['text/javascript', await asset('standalone.js')]],
    ['/standalone.css', ['text/css', await asset('standalone.css')]],
  ]);
  const token = randomBytes(32).toString('base64url');
  const server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    const reply = (code, value) => response.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    const { method, url, headers } = request;
    if (headers.host !== host) return reply(403, { state: 'denied' });
    if (method === 'GET' && assets.has(url)) {
      const [type, body] = assets.get(url);
      return response.writeHead(200, { 'Content-Type': type + '; charset=utf-8' }).end(body);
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
      if (error.reason) return reply(error.reason === 'invalid-input' ? 400 : 409, { state: error.reason });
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
