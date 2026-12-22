#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const usage = `Walk the whole installed world and measure it. See README.md beside this file.

  cli.mjs install --t3 T3 --addon ENGINE.node --install DIR
  cli.mjs tour    --t3 T3 --install DIR --repo REPO --out DIR [--shard 1/4] [--pages 4] [--foot 0.25] [--limit N] [--seconds S]
  cli.mjs report  --repo REPO --out DIR [RECORD.jsonl ...]
  cli.mjs film    --t3 T3 --install DIR --repo REPO --out DIR [--stops N]
  cli.mjs measure --t3 T3 --install DIR --repo REPO --out DIR [--runs 5] [--agents 0,10,50,200] [--projects 1,20,177] [--files a.ts,b.ts]

Every command takes --gpu nvidia|metal|software. Without it the browser chooses and the report names the renderer.`;

const { positionals: [command, ...rest], values } = parseArgs({ allowPositionals: true, options: {
  t3: { type: 'string' }, addon: { type: 'string' }, install: { type: 'string' }, repo: { type: 'string' }, out: { type: 'string' },
  name: { type: 'string' }, shard: { type: 'string', default: '1/1' }, pages: { type: 'string', default: '1' }, foot: { type: 'string', default: '1' },
  files: { type: 'string' }, limit: { type: 'string' }, seconds: { type: 'string' }, runs: { type: 'string', default: '5' }, agents: { type: 'string', default: '0' },
  projects: { type: 'string', default: '1' }, stops: { type: 'string', default: '6' }, gpu: { type: 'string' }, size: { type: 'string', default: '1200x800' },
} });
const need = (...names) => { for (const name of names) if (!values[name]) throw new Error(`--${name} is required.\n\n${usage}`); };
const number = name => values[name] === undefined ? undefined : Number(values[name]);
const source = join(import.meta.dirname, '../..');

/** Run in a process with its own home, so no tool finds the operator's profile. */
async function apart(file, args, extra = {}) {
  const { scratch } = await import('./scratch.mjs');
  return scratch(async home => {
    const browsers = process.env.PLAYWRIGHT_BROWSERS_PATH ??
      join(homedir(), process.platform === 'darwin' ? 'Library/Caches/ms-playwright' : '.cache/ms-playwright');
    const env = { PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: home, TMPDIR: join(home, 'tmp'), CODEX_HOME: join(home, 'codex'),
      CLAUDE_CONFIG_DIR: join(home, 'claude'), XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'),
      XDG_CACHE_HOME: join(home, 'cache'), XDG_STATE_HOME: join(home, 'state'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      PLAYWRIGHT_BROWSERS_PATH: browsers, ...extra };
    await mkdir(env.TMPDIR);
    const child = spawn(process.execPath, [file, ...args], { env, stdio: 'inherit' });
    const forward = signal => child.kill(signal);
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, forward);
    const [code, signal] = await new Promise(done => child.on('exit', (...result) => done(result)));
    if (code) throw new Error(`${basename(file)} ${args[0] ?? ''} exited with ${code ?? signal}.`);
  });
}

function installed() {
  need('t3', 'install');
  const root = resolve(values.install), artifacts = join(root, 'installed/plugin-artifacts');
  if (!existsSync(join(artifacts, 'selection.json'))) throw new Error(`No installed plugin in ${root}. Run install first.`);
  return { T3_ROOT: resolve(values.t3), T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE: artifacts, TD_BUILD_DIST: join(root, 'dist'),
    TD_QUALIFY_SHA256: createHash('sha256').update(readFileSync(join(root, 'seed/federation-artifacts.json'))).digest('hex'),
    ...(values.gpu && { TRACEDECAY_TEST_WEBGL: values.gpu }) };
}

async function install() {
  need('t3', 'addon', 'install');
  const t3 = resolve(values.t3), addon = resolve(values.addon), root = resolve(values.install), env = { T3_ROOT: t3 };
  const pin = file => createHash('sha256').update(readFileSync(file)).digest('hex');
  await mkdir(root, { recursive: true });
  await apart(join(source, 'build.mjs'), [t3, '--engine', '--dist', join(root, 'dist'), '--addon', addon, '--addon-sha256', pin(addon)], env);
  await apart(join(source, 'package.mjs'), [t3, join(root, 'seed'), '--dist', join(root, 'dist')], env);
  await apart(join(source, 'distribution.mjs'), ['install', t3, join(root, 'installed'), pin(join(root, 'seed/federation-artifacts.json')), join(root, 'seed')], env);
}

async function report() {
  need('repo', 'out');
  const { merge, parse } = await import('./record.mjs');
  const { checkout } = await import('./checkout.mjs');
  const directory = resolve(values.out), name = values.name ?? basename(resolve(values.repo));
  const files = rest.length ? rest : (await readdir(directory)).filter(file => file.startsWith(name + '-') && file.endsWith('.jsonl'))
    .map(file => join(directory, file));
  const records = await Promise.all(files.map(async file => parse(await readFile(file, 'utf8'), file)));
  const summary = merge(records, checkout(resolve(values.repo)).paths);
  await writeFile(join(directory, name + '-report.json'), JSON.stringify(summary, null, 1) + '\n');
  console.log(JSON.stringify(summary, null, 1));
}

/** One world per process. The parent only lists the worlds. */
async function play() {
  need('repo', 'out');
  const [width, height] = values.size.split('x').map(Number);
  const shared = { command, repo: resolve(values.repo), out: resolve(values.out), name: values.name ?? basename(resolve(values.repo)),
    viewport: { width, height }, pages: number('pages'), foot: number('foot'), limit: number('limit'), seconds: number('seconds'),
    runs: number('runs'), stops: number('stops'), files: values.files?.split(','), shard: (([index, count]) => ({ index: index - 1, count }))(values.shard.split('/').map(Number)) };
  await mkdir(shared.out, { recursive: true });
  const worlds = command !== 'measure' ? [{}] : [
    ...values.agents.split(',').map(count => ({ agents: Number(count), projects: 1 })),
    ...values.projects.split(',').filter(count => count !== '1').map(count => ({ agents: 0, projects: Number(count) }))];
  for (const world of worlds) await apart(join(import.meta.dirname, 'play.mjs'), [JSON.stringify({ ...shared, ...world })], installed());
}

const commands = { install, report, tour: play, film: play, measure: play };
if (!commands[command]) {
  console.error(usage);
  process.exitCode = 2;
} else await commands[command]().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
