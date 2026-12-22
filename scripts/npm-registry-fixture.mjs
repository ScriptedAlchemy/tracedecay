// A loopback npm registry for tests. It keeps packages in memory, accepts
// `npm publish`, and refuses to replace a version, as npm does.
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';

export async function startRegistry() {
  const registry = { packages: new Map(), requests: [], writes: [], fail: undefined, stale: new Map() };
  const server = createServer(async (request, response) => {
    const reply = (status, body) => response.writeHead(status, { 'content-type': 'application/json' })
      .end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
    const path = decodeURIComponent(new URL(request.url, registry.url).pathname).slice(1);
    registry.requests.push(`${request.method} ${path}`);
    const [name, file] = path.split('/-/');
    const found = registry.packages.get(name);
    if (request.method === 'GET') {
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
