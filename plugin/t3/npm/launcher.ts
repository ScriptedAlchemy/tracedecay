#!/usr/bin/env node
// Entry of the npm package `@tracedecay/standalone`. npm installs the matching
// platform package beside it, which holds the application and its engine. This
// file finds that package, or says why there is none, and runs it in process.
// A hook loads the package's hook.mjs alone, as its standalone.mjs does.
// package-npm.ts ships this file with its types stripped, so it must stay
// erasable TypeScript and run far enough on an older Node.js to refuse it.
import type * as applicationModule from '../application.ts';
import type * as hookModule from '../hook.ts';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** What is read of this package's manifest, as package-npm.ts writes it. */
type Manifest = {
  readonly name: string; readonly version: string;
  readonly optionalDependencies: Readonly<Record<string, string>>; readonly engines: { readonly node: string };
};
/** The package's standalone.mjs exports these. */
type Application = typeof applicationModule;

const require = createRequire(import.meta.url);
const { name, version, optionalDependencies, engines }: Manifest = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
const install = `npm install --global ${name}@${version}`;

function linuxWithoutGlibc() {
  if (process.platform !== 'linux') return false;
  // T3's Node.js types lack excludeNetwork.
  const diagnostics = process.report as typeof process.report & { excludeNetwork: boolean };
  diagnostics.excludeNetwork = true;
  const report = diagnostics.getReport() as { readonly header: { readonly glibcVersionRuntime?: string } };
  return !report.header.glibcVersionRuntime;
}

function findApplication() {
  const target = `${process.platform}-${process.arch}${({ linux: '-gnu', win32: '-msvc' } as Partial<Record<NodeJS.Platform, string>>)[process.platform] ?? ''}`;
  const dependency = `${name}-${target}`;
  const minimum = Number(engines.node.replace('>=', ''));
  if (Number(process.versions.node.split('.')[0]) < minimum)
    throw new Error(`TraceDecay needs Node.js ${minimum} or newer. This is ${process.version}.`);
  if (!Object.hasOwn(optionalDependencies, dependency) || linuxWithoutGlibc()) {
    const targets = Object.keys(optionalDependencies).map(item => item.slice(name.length + 1));
    throw new Error(`TraceDecay has no build for ${process.platform}-${process.arch}${linuxWithoutGlibc() ? ' without glibc' : ''}. `
      + `It supports ${targets.join(', ')}. Linux builds need glibc.`);
  }
  let manifest;
  try {
    manifest = require.resolve(`${dependency}/package.json`);
  } catch (cause) {
    throw new Error(`The TraceDecay engine package ${dependency}@${version} is not installed. npm skips it when optional `
      + `dependencies are turned off (--omit=optional) or when node_modules came from another machine. `
      + `Reinstall with: ${install} --include=optional`, { cause });
  }
  const installed = JSON.parse(readFileSync(manifest, 'utf8')).version;
  if (installed !== version)
    throw new Error(`${name} is ${version}, but its engine package ${dependency} is ${installed}. Reinstall with: ${install}`);
  return (name: string) => pathToFileURL(join(dirname(manifest), 'plugin/t3', name)).href;
}

// Older Node versions leave `import.meta.main` undefined.
const command = import.meta.main ?? true;
const args = process.argv.slice(2);
const hookFlag = (argument: string) => argument === '--hook' || argument.startsWith('--hook=');
async function load<Module>(name: string): Promise<Module> {
  try {
    return await import(findApplication()(name));
  } catch (error) {
    if (!command) throw error;
    console.error(`tracedecay: ${(error as Error).message}`);
    process.exit(1);
  }
}
const hook = command && args.some(hookFlag) ? await load<typeof hookModule>('hook.mjs') : undefined;
const hooked = hook !== undefined && await hook.runHookCommand(args);
const application = hooked ? undefined : await load<Application>('standalone.mjs');

const exported: Partial<Application> = application ?? {};
export const {
  checkoutSessions, createClient, openStandaloneQueries, standalone, standaloneAutomation, standaloneConversation,
  standaloneDecisions,
} = exported;

if (command && application) await application.runCommand();
