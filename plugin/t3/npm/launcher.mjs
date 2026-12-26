#!/usr/bin/env node
// Entry of the npm package `@tracedecay/standalone`. npm installs the matching
// platform package beside it, which holds the application and its engine. This
// file finds that package, or says why there is none, and runs it in process.
// A hook loads the package's hook.mjs alone, as its standalone.mjs does.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const { name, version, optionalDependencies, engines } = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
const install = `npm install --global ${name}@${version}`;

function linuxWithoutGlibc() {
  if (process.platform !== 'linux') return false;
  process.report.excludeNetwork = true;
  return !process.report.getReport().header.glibcVersionRuntime;
}

function findApplication() {
  const target = `${process.platform}-${process.arch}${{ linux: '-gnu', win32: '-msvc' }[process.platform] ?? ''}`;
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
  return name => pathToFileURL(join(dirname(manifest), 'plugin/t3', name)).href;
}

// Older Node versions leave `import.meta.main` undefined.
const command = import.meta.main ?? true;
const args = process.argv.slice(2);
const hookFlag = argument => argument === '--hook' || argument.startsWith('--hook=');
async function load(name) {
  try {
    return await import(findApplication()(name));
  } catch (error) {
    if (!command) throw error;
    console.error(`tracedecay: ${error.message}`);
    process.exit(1);
  }
}
const hook = command && args.some(hookFlag) ? await load('hook.mjs') : undefined;
const hooked = hook !== undefined && await hook.runHookCommand(args);
const application = hooked ? undefined : await load('standalone.mjs');

export const {
  adoptHistory, checkoutSessions, createClient, openStandaloneQueries, standalone, standaloneAutomation, standaloneConversation,
  standaloneDecisions,
} = application ?? {};

if (command && application) await application.runCommand();
