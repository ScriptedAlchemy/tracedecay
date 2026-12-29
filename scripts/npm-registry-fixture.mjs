// npm for tests, and a loopback registry that keeps packages in memory, accepts
// `npm publish`, and refuses to replace a version, as npm does.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readdir, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

// npm prints nothing while it unpacks. When a time limit stops it, report what
// it wrote under its working directory, so a slow install and a stuck one differ.
export async function runNpm(args, options) {
  try {
    return await run(process.execPath, args, options);
  } catch (error) {
    if (!error.killed) throw error;
    const stopped = Date.now();
    const entries = await readdir(options.cwd, { recursive: true, withFileTypes: true });
    const times = await Promise.all(entries.filter(entry => entry.isFile())
      .map(async entry => (await stat(join(entry.parentPath, entry.name))).mtimeMs));
    error.message += `\nStopped after ${options.timeout} ms with ${times.length} files in ${options.cwd}. `
      + `The last was written ${Math.round(stopped - Math.max(...times))} ms earlier.`;
    throw error;
  }
}

export async function startRegistry() {
  const registry = { packages: new Map(), requests: [], writes: [], fail: undefined, stale: new Map(), read: undefined };
  const server = createServer(async (request, response) => {
    const reply = (status, body) => response.writeHead(status, { 'content-type': 'application/json' })
      .end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
    const path = decodeURIComponent(new URL(request.url, registry.url).pathname).slice(1);
    registry.requests.push(`${request.method} ${path}`);
    const [name, file] = path.split('/-/');
    const found = registry.packages.get(name);
    if (request.method === 'GET') {
      if ((await registry.read?.(name)) === false) return reply(503, { error: 'Unavailable in the test' });
      if (!found) return reply(404, { error: 'Not found' });
      if (!file) return reply(200, registry.stale.get(name) ?? found.document);
      const tarball = found.tarballs.get(file);
      return tarball ? reply(200, tarball) : reply(404, { error: 'Not found' });
    }
    if (request.method !== 'PUT') return reply(404, { error: 'Not found' });
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const [version] = Object.keys(body.versions);
    if (registry.fail?.(name, version)) return reply(403, { error: 'Refused by the test' });
    if (found?.document.versions[version]) return reply(403, { error: 'You cannot publish over the previously published versions' });
    const [[attached, { data }]] = Object.entries(body._attachments);
    registry.add(body.versions[version], Buffer.from(data, 'base64'), Object.keys(body['dist-tags']), attached.split('/').at(-1));
    registry.writes.push(`${name}@${version}`);
    return reply(201, { ok: true });
  });
  registry.add = (manifest, bytes, tags, file = `${manifest.name.split('/').at(-1)}-${manifest.version}.tgz`) => {
    const { name, version } = manifest;
    if (!registry.packages.has(name))
      registry.packages.set(name, { document: { name, 'dist-tags': { latest: version }, versions: {} }, tarballs: new Map() });
    const { document, tarballs } = registry.packages.get(name);
    tarballs.set(file, bytes);
    document.versions[version] = { ...manifest, dist: { tarball: `${registry.url}${name}/-/${file}`,
      integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64'),
      shasum: createHash('sha1').update(bytes).digest('hex') } };
    for (const tag of tags) document['dist-tags'][tag] = version;
  };
  registry.close = () => { server.closeAllConnections(); server.close(); };
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  registry.url = `http://127.0.0.1:${server.address().port}/`;
  return registry;
}

// npm settings that reach only this registry and only this directory.
export const npmEnvironment = (registry, home) => ({
  npm_config_registry: registry.url, npm_config_cache: `${home}/npm-cache`, npm_config_userconfig: `${home}/npmrc`,
  npm_config_globalconfig: `${home}/npmrc-global`, npm_config_update_notifier: 'false', npm_config_fetch_retries: '0',
  npm_config_audit: 'false', npm_config_fund: 'false',
});
