#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { bundleWorker } from './bundleWorker.mjs';
import { stageEffectRuntime } from './stageEffectRuntime.mjs';
import { captureModules, unconfiguredHookModules } from './test/hookModules.mjs';

const plugin = import.meta.dirname;
const checkout = resolve(plugin, '../..');
const dashboard = createRequire(join(checkout, 'dashboard/package.json'));
const bin = 'plugin/t3/standalone.mjs';
// standalone.mjs starts hook.mjs alone for a hook and application.mjs for any other command.
// hook.mjs starts hookCapture.mjs when there is a history to write.
const entries = ['standalone', 'hook', 'hookCapture', 'application'];
const worker = 'plugin/t3/engine.mjs';
const addonPath = 'bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node';
const run = promisify(execFile);

async function buildEntry(directory, version, resources) {
  const { rspack } = dashboard('@rsbuild/core');
  const separate = new Set(['engine', ...entries].map(name => `./${name}.mjs`));
  await new Promise((done, fail) => {
    rspack.rspack({
      context: plugin,
      entry: Object.fromEntries(entries.map(name => [name, `./${name}.mjs`])),
      mode: 'none',
      target: 'node',
      devtool: false,
      experiments: { outputModule: true },
      resolve: { modules: [] },
      externalsType: 'module',
      // An entry is built once. Another module that imports it, or the engine worker, loads that file at run time.
      externals: ['effect', /^effect\//, ({ request, contextInfo }, callback) =>
        callback(undefined, contextInfo.issuer && separate.has(request) ? request : undefined)],
      module: {
        parser: { javascript: { importMeta: false, url: false } },
        rules: [{
          test: /\.ts$/,
          loader: 'builtin:swc-loader',
          options: { jsc: { parser: { syntax: 'typescript' }, target: 'es2024' } },
        }],
      },
      plugins: [
        new rspack.DefinePlugin({ __TRACEDECAY_STANDALONE_VERSION__: JSON.stringify(version) }),
        new rspack.BannerPlugin({ banner: '#!/usr/bin/env node', raw: true, entryOnly: true, include: 'standalone.mjs' }),
      ],
      output: { path: directory, filename: '[name].mjs', module: true, library: { type: 'module' } },
    }, (error, stats) => {
      if (error) fail(error);
      else if (stats.hasErrors()) fail(new Error(stats.toString({ all: false, errors: true })));
      else {
        const { assets, chunks, modules } = stats.toJson({ all: false, assets: true, chunks: true, modules: true, ids: true });
        // A lazy import would emit a file the package leaves out.
        const emitted = assets.map(asset => asset.name).sort();
        if (emitted.join() !== entries.map(name => `${name}.mjs`).sort().join())
          return fail(new Error(`The standalone build emitted ${emitted.join(', ')}, but the package ships only its entries.`));
        // A hook loads these bundles alone, so they hold only the agreed modules.
        for (const [name, allowed] of [['hook', unconfiguredHookModules], ['hookCapture', captureModules]]) {
          const { id } = chunks.find(chunk => chunk.names.includes(name));
          const inlined = modules.filter(module => module.chunks?.includes(id) && module.nameForCondition)
            .map(module => relative(plugin, module.nameForCondition).split(sep).join('/')).sort();
          if (inlined.join() !== [...allowed].sort().join())
            return fail(new Error(`${name}.mjs holds ${inlined.join(', ')}. test/hookModules.mjs lists the modules a hook may load.`));
        }
        resources.push(...modules.map(module => module.nameForCondition).filter(Boolean));
        done();
      }
    });
  });
}

// Names every npm package whose modules a bundle inlined, read from the
// package's own manifest. Release inventories are derived from this record.
async function bundledPackages(resources) {
  const roots = new Set();
  for (const resource of resources) {
    const parts = resource.split(/[\\/]/);
    const index = parts.lastIndexOf('node_modules');
    if (index < 0) continue;
    roots.add(parts.slice(0, index + (parts[index + 1].startsWith('@') ? 3 : 2)).join(sep));
  }
  const packages = await Promise.all([...roots].map(async root => {
    const { name, version, license } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    if (!name || !version || typeof license !== 'string')
      throw new Error(`Bundled package at ${root} lacks a name, version or license.`);
    return { name, version, license };
  }));
  const unique = new Map(packages.map(item => [`${item.name}@${item.version}`, item]));
  return [...unique.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

const { positionals, values } = parseArgs({ allowPositionals: true, options: {
  addon: { type: 'string' }, 'addon-sha256': { type: 'string' },
} });
const pin = values['addon-sha256'];
if (positionals.length !== 1 || (values.addon === undefined) !== (pin === undefined) ||
    (pin !== undefined && !/^[a-f0-9]{64}$/.test(pin))) {
  throw new Error('Usage: node plugin/t3/package-standalone.mjs <new-directory> [--addon <file> --addon-sha256 <pin>]');
}

const output = resolve(positionals[0]);
const binary = await readFile(values.addon ?? join(checkout, addonPath));
const addonSha256 = createHash('sha256').update(binary).digest('hex');
if (pin !== undefined && addonSha256 !== pin)
  throw new Error('The prebuilt addon differs from the trusted SHA-256 pin.');
const version = JSON.parse(await readFile(join(checkout, '.release-please-manifest.json'), 'utf8'))['.'];
const workspaceManifest = join(checkout, 'package.json');
const { devDependencies: { effect: effectVersion } } = JSON.parse(await readFile(workspaceManifest, 'utf8'));
const effectManifest = createRequire(workspaceManifest).resolve('effect/package.json');
const effectPackage = JSON.parse(await readFile(effectManifest, 'utf8'));
if (effectPackage.name !== 'effect' || effectPackage.version !== effectVersion ||
    Object.keys(effectPackage.dependencies ?? {}).length ||
    Object.keys(effectPackage.optionalDependencies ?? {}).length ||
    Object.keys(effectPackage.peerDependencies ?? {}).length) {
  throw new Error(`Expected self-contained effect@${effectVersion} from the workspace lockfile.`);
}

function linuxLibc() {
  const { header, sharedObjects } = process.report.getReport();
  if (header.glibcVersionRuntime) return 'glibc';
  if (sharedObjects.some(path => /\/(ld-musl-|libc\.musl-)/.test(path))) return 'musl';
  throw new Error('Cannot determine the C library required by the Linux package.');
}

await mkdir(output);
try {
  const addon = join(output, addonPath);
  const workerFile = join(output, worker);
  await mkdir(dirname(addon), { recursive: true });
  await writeFile(addon, binary, { mode: 0o644 });
  await mkdir(dirname(workerFile), { recursive: true });
  const resources = [];
  await writeFile(workerFile, await bundleWorker({ externalEffect: true, resources }));
  const verify = [
    "import { createRequire } from 'node:module';",
    'import { verifyEngineAddon } from ' + JSON.stringify(new URL('./src/core/verifyEngineAddon.mjs', import.meta.url).href) + ';',
    'verifyEngineAddon(createRequire(import.meta.url)(process.argv[1]));',
  ].join('\n');
  await run(process.execPath, ['--input-type=module', '-e', verify, addon], { timeout: 30_000 });
  await buildEntry(dirname(join(output, bin)), version, resources);
  await chmod(join(output, bin), 0o755);
  await copyFile(join(checkout, 'LICENSE'), join(output, 'LICENSE'));
  await copyFile(join(checkout, 'NOTICE'), join(output, 'NOTICE'));
  // The worker includes the TypeScript compiler used by the repository survey.
  await copyFile(join(plugin, 'LICENSE-APACHE-2.0'), join(output, 'LICENSE-APACHE-2.0'));
  const compiler = dashboard.resolve('typescript-compiler/package.json');
  await copyFile(join(dirname(compiler), 'ThirdPartyNoticeText.txt'), join(output, 'TypeScript-ThirdPartyNotices.txt'));
  await mkdir(join(output, 'node_modules'));
  await stageEffectRuntime(effectManifest, join(output, 'node_modules/effect'));
  await writeFile(join(output, 'package.json'), JSON.stringify({
    name: '@tracedecay/standalone',
    version,
    description: 'Local TraceDecay code analysis and history',
    license: 'MIT',
    bin: { tracedecay: bin },
    engines: { node: '>=26' },
    os: [process.platform],
    cpu: [process.arch],
    ...(process.platform === 'linux' ? { libc: linuxLibc() } : {}),
    dependencies: { effect: effectVersion },
    bundleDependencies: ['effect'],
    tracedecayStandalone: { addonSha256, bundledPackages: await bundledPackages(resources) },
    files: [bin, ...entries.slice(1).map(name => `plugin/t3/${name}.mjs`), worker, addonPath, 'NOTICE', 'LICENSE-APACHE-2.0', 'TypeScript-ThirdPartyNotices.txt'],
  }, null, 2) + '\n');
} catch (error) {
  await rm(output, { recursive: true, force: true });
  throw error;
}
console.log(output);
