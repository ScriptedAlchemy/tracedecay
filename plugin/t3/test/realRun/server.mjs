// One disposable T3 server on this machine, driven only through the T3 command line.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, openSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const files = {
  'src/library.ts': 'export class Writer {\n  run() { return "write"; }\n}\n\nexport class Reader {\n  run() { return "read"; }\n}\n',
  'src/consumer.ts': 'import { Reader } from "./library";\nexport function read() { return new Reader().run(); }\n',
  'app/index.ts': 'import { read } from "../src/consumer";\nexport function check() { return read(); }\n',
  'test/reach.test.ts': 'import { check } from "../app/index";\nexport function reaches() { check(); }\n',
  'package.json': '{ "name": "synthetic-library", "private": true, "type": "module" }\n',
};

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  server.close();
  await once(server, 'close');
  return /** @type {import('node:net').AddressInfo} */ (address).port;
}

/**
 * Creates the profile, a Git repository and the scripted agent's provider, then enables the companion by its manifest
 * digest, as DISTRIBUTION.md tells a user to. Nothing of the caller's T3, Git or provider settings is inherited.
 * @param {{ folder: string, t3: string, companion: string, sha256: string }} options
 */
export async function prepareServer({ folder, t3, companion, sha256 }) {
  const profile = join(folder, 'profile'), repository = join(folder, 'repository'), tmp = join(folder, 'tmp');
  const agent = join(folder, 'agent'), home = join(folder, 'home');
  const env = { HOME: home, TMPDIR: tmp, LANG: 'C.UTF-8', USER: process.env.USER, GIT_CONFIG_NOSYSTEM: '1',
    XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), XDG_DATA_HOME: join(home, '.data'),
    CODEX_HOME: join(home, '.codex'), CLAUDE_CONFIG_DIR: join(home, '.claude'), PATH: `${dirname(process.execPath)}:/usr/bin:/bin` };
  for (const path of [home, tmp, agent, join(profile, 'userdata')]) await mkdir(path, { recursive: true, mode: 0o700 });
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(repository, path)), { recursive: true });
    await writeFile(join(repository, path), text);
  }
  const git = async (/** @type {string[]} */ ...args) => (await run('git', args, { cwd: repository, env })).stdout;
  await git('init', '-qb', 'main', '--template=');
  await git('add', '.');
  await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Synthetic files');
  await writeFile(join(profile, 'userdata/settings.json'), JSON.stringify({
    environmentName: 'Real run',
    // The agent asks only where a test tells it to, and then T3 asks the person.
    defaultRuntimeMode: 'approval-required',
    providerInstances: { scripted: { driver: 'acpRegistry', displayName: 'Scripted agent', enabled: true, config: {
      source: 'local', commandPath: process.execPath, commandArgs: [join(import.meta.dirname, 'agent.mjs'), agent] } } },
  }));

  const bin = join(t3, 'apps/server/src/bin.ts');
  const cli = async (/** @type {string[]} */ ...args) =>
    (await run(process.execPath, [bin, ...args, '--base-dir', profile], { cwd: repository, env, timeout: 90_000 })).stdout;
  await cli('plugins', 'feature', 'enable', companion, '--manifest-sha256', sha256);

  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const log = join(folder, 'server.log');
  /** @type {import('node:child_process').ChildProcess | undefined} */
  let server;
  return {
    url, repository, git, log, folder, session: join(agent, 'session.json'),
    /** Resolves with T3's environment ID once the server answers. */
    async start() {
      const output = openSync(log, 'a');
      // Its own process group lets `stop` end what it started, too.
      server = spawn(process.execPath, [bin, 'serve', '--base-dir', profile, '--host', '127.0.0.1', '--port', String(port), '--no-browser', repository],
        { cwd: repository, env, detached: true, stdio: ['ignore', output, output] });
      closeSync(output);
      for (const deadline = Date.now() + 90_000; Date.now() < deadline; await sleep(250)) {
        assert.equal(server.exitCode, null, 'T3 ended while it was starting');
        const answer = await fetch(url + '/.well-known/t3/environment').catch(() => undefined);
        if (answer?.ok) return /** @type {string} */ ((await answer.json()).environmentId);
      }
      throw new Error('T3 did not answer in 90 seconds');
    },
    async stop() {
      const pid = server?.pid;
      if (!server || pid === undefined) return;
      const ended = server.exitCode !== null || server.signalCode !== null ? undefined : once(server, 'exit');
      server.kill('SIGTERM');
      await Promise.race([ended, sleep(20_000, undefined, { ref: false })]);
      try { process.kill(-pid, 'SIGKILL'); } catch { /* Nothing of the group is left. */ }
      await ended;
    },
    async addProject() {
      const id = /Added project ([0-9a-f-]+)/.exec(await cli('project', 'add', repository, '--title', 'Synthetic library'))?.[1];
      assert.ok(id, 'T3 added no project');
      return id;
    },
    /** T3 lists the agent's model after its first probe of the provider. Until then it refuses the thread. */
    async startThread(/** @type {string} */ message) {
      for (const deadline = Date.now() + 60_000; ; await sleep(500)) {
        try {
          const started = JSON.parse(await cli('thread', 'start', repository, message, '--provider', 'scripted', '--model', 'scripted', '--json'));
          return /** @type {string} */ (started.threadId);
        } catch (error) {
          if (Date.now() > deadline || !String(/** @type {{ stderr?: string }} */ (error).stderr).includes('not advertised')) throw error;
        }
      }
    },
    /** The thread's next turn. */
    async send(/** @type {string} */ threadId, /** @type {string} */ message) { await cli('thread', 'send', threadId, message); },
    async pairingCode() {
      return /** @type {string} */ (JSON.parse(await cli('auth', 'pairing', 'create', '--ttl', '5m', '--label', 'Real run', '--json')).credential);
    },
  };
}

export const digest = (/** @type {string | Buffer} */ data) => createHash('sha256').update(data).digest('hex');
/** The SHA-256 of a file's current bytes. @param {string} path */
export const digestOf = async path => digest(await readFile(path));
