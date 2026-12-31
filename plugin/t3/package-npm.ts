#!/usr/bin/env node
// Turn one tested standalone tarball into the npm packages for its platform:
// `@tracedecay/standalone-<os>-<cpu>[-<abi>]` holds the same files, and the small
// `@tracedecay/standalone` selects it. The names follow NAPI-RS, so a musl build
// can be added beside the glibc one. Uses Node built-ins and npm only.
import { execFile } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { npmCli } from './companion-release.ts';

const run = promisify(execFile);
const plugin = import.meta.dirname;
const checkout = resolve(plugin, '../..');
const bin = 'plugin/t3/standalone.mjs';
const abi: Readonly<Record<string, string>> = { linux: '-gnu', win32: '-msvc' };

const [tarball, output, ...rest] = process.argv.slice(2);
if (!tarball || !output || rest.length)
  throw new Error('Usage: node plugin/t3/package-npm.ts <tracedecay-standalone.tgz> <new-directory>');

/** What is read of the tested package. It was built for one system and one processor. */
type Application = {
  readonly bin: object; readonly name: string; readonly version: string; readonly description: string; readonly license: string;
  readonly engines: object; readonly os: readonly [string]; readonly cpu: readonly [string];
};

const json = async (file: string) => JSON.parse(await readFile(file, 'utf8'));
const writeManifest = (directory: string, manifest: object) =>
  writeFile(join(directory, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');

// npm checks this address against the workflow that publishes the package.
const published = {
  homepage: 'https://github.com/ScriptedAlchemy/tracedecay#readme',
  repository: { type: 'git', url: 'git+https://github.com/ScriptedAlchemy/tracedecay.git' },
  publishConfig: { access: 'public' },
};

await mkdir(output);
const stage = await mkdtemp(join(tmpdir(), 'td-npm-'));
try {
  // Relative paths keep a Windows drive letter from reading as a remote host.
  await copyFile(tarball, join(stage, 'standalone.tgz'));
  await run('tar', ['-xzf', 'standalone.tgz'], { cwd: stage });
  const platform = join(stage, 'package');
  const { bin: _bin, ...application }: Application = await json(join(platform, 'package.json'));
  const { name, version, license, engines, os, cpu } = application;
  await writeManifest(platform, { ...application, ...published, name: `${name}-${os[0]}-${cpu[0]}${abi[os[0]] ?? ''}`,
    description: `TraceDecay for ${os[0]} ${cpu[0]}. Install ${name} instead.` });

  const main = join(stage, 'main');
  await mkdir(join(main, dirname(bin)), { recursive: true });
  await writeFile(join(main, bin), stripTypeScriptTypes(await readFile(join(plugin, 'npm/launcher.ts'), 'utf8')));
  await chmod(join(main, bin), 0o755);
  await copyFile(join(plugin, 'npm/README.md'), join(main, 'README.md'));
  await copyFile(join(checkout, 'LICENSE'), join(main, 'LICENSE'));
  const { include }: { readonly include: readonly { readonly npm: readonly string[] }[] } = await json(join(checkout, '.github/release-targets.json'));
  const platforms = include.flatMap(target => target.npm).map(item => '@tracedecay/' + item).filter(item => item !== name);
  await writeManifest(main, { name, version, description: application.description, license, ...published, type: 'module',
    bin: { tracedecay: bin }, engines, files: [bin],
    optionalDependencies: Object.fromEntries(platforms.sort().map(item => [item, version])) });

  // Named from another directory, npm leaves out the bundled dependencies.
  for (const cwd of [platform, main])
    await run(process.execPath, [npmCli, 'pack', '--ignore-scripts', '--offline', '--silent',
      '--pack-destination', resolve(output)], { cwd });
} catch (error) {
  await rm(output, { recursive: true, force: true });
  throw error;
} finally {
  await rm(stage, { recursive: true, force: true });
}
console.log((await readdir(output)).map(file => join(output, basename(file))).join('\n'));
