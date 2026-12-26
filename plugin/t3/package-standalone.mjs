#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { captureModules, unconfiguredHookModules } from './test/hookModules.mjs';

const plugin = import.meta.dirname;
const checkout = resolve(plugin, '../..');
const dashboard = createRequire(join(checkout, 'dashboard/package.json'));
const { rspack } = dashboard('@rsbuild/core');
const bin = 'plugin/t3/standalone.mjs';
// standalone.mjs starts hook.mjs alone for a hook and application.mjs for any other command.
// application.mjs holds the engine and Effect, and loads compiler.mjs when a map needs it.
const entries = ['standalone', 'hook', 'hookCapture', 'application', 'compiler'];
const addonPath = 'bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node';
const run = promisify(execFile);

// Bundles the named entries and returns the path of every module they hold.
async function bundle(directory, version, names, options) {
  const separate = new Set(entries.map(name => `./${name}.mjs`));
  const stats = await new Promise((done, fail) => {
    rspack.rspack({
      context: plugin,
      entry: Object.fromEntries(names.map(name => [name, `./${name}.mjs`])),
      mode: 'none',
      target: 'node',
      devtool: false,
      experiments: { outputModule: true },
      externalsType: 'module',
      ...options,
      // An entry is built once. Another module that imports it loads that file at run time.
      externals: [({ request, contextInfo }, callback) =>
        callback(undefined, !contextInfo.issuer ? undefined : separate.has(request) ? request
          : names.includes('application') && /\/bramblewick-index\/(analyze|structure)\.mjs$/.test(request) ? 'import ./compiler.mjs' : undefined)],
      module: {
        parser: { javascript: { importMeta: false, url: false, dynamicImportMode: 'eager' } },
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
    }, (error, result) => {
      if (error) fail(error);
      else if (result.hasErrors()) fail(new Error(result.toString({ all: false, errors: true })));
      else done(result.toJson({ all: false, assets: true, modules: true, orphanModules: true }));
    });
  });
  // A lazy import would emit a file the package leaves out.
  const emitted = stats.assets.map(asset => asset.name).sort();
  if (emitted.join() !== names.map(name => `${name}.mjs`).sort().join())
    throw new Error(`The standalone build emitted ${emitted.join(', ')}, but the package ships only its entries.`);
  return [...new Set(stats.modules.map(module => module.nameForCondition).filter(Boolean))];
}

// Reading Effect's modules one by one took most of a command's start, so a
// bundle holds the parts it uses. The application and the engine exchange Effect
// values, so one bundle holds both and its only copy. That also keeps a server on
// its own engine when an update replaces the package under it. A hook shares none.
// Function and class names stay, so a reported stack still names its source.
// Node prints the whole source line before the stack of a crash, so only the
// small hook bundles give up their line breaks.
const optimization = minify => ({
  providedExports: true, usedExports: true, sideEffects: true, innerGraph: true, concatenateModules: true,
  splitChunks: false, minimize: true,
  minimizer: [new rspack.SwcJsMinimizerRspackPlugin({ extractComments: false, minimizerOptions: {
    minify, compress: true, mangle: { keep_classnames: true, keep_fnames: true }, format: { comments: false },
  } })],
});

async function buildEntries(directory, version, effectRoot) {
  // The host SDK can put a different Effect beside the plugin. Use the CLI's verified copy.
  const effect = dirname(effectRoot);
  const resources = await bundle(directory, version, ['standalone', 'application'],
    { optimization: optimization(false), resolve: { modules: [effect] } });
  resources.push(...await bundle(directory, version, ['compiler'], { optimization: optimization(false) }));
  // Refusing an unconfigured hook must not load Effect. Only capture bundles its used exports.
  for (const [name, allowed] of [['hook', unconfiguredHookModules], ['hookCapture', captureModules]]) {
    const capture = name === 'hookCapture';
    const modules = await bundle(directory, version, [name],
      capture ? { optimization: optimization(true), resolve: { modules: [effect] } } : { resolve: { modules: [] } });
    const local = modules.filter(resource => !capture || !resource.startsWith(effectRoot));
    const inlined = local.map(resource => relative(plugin, resource).split(sep).join('/')).sort();
    if (inlined.join() !== [...allowed].sort().join())
      throw new Error(`${name}.mjs holds ${inlined.join(', ')}. test/hookModules.mjs lists the modules a hook may load.`);
    resources.push(...modules);
  }
  return resources;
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
  await mkdir(dirname(addon), { recursive: true });
  await writeFile(addon, binary, { mode: 0o644 });
  const verify = [
    "import { createRequire } from 'node:module';",
    'import { verifyEngineAddon } from ' + JSON.stringify(new URL('./src/core/verifyEngineAddon.mjs', import.meta.url).href) + ';',
    'verifyEngineAddon(createRequire(import.meta.url)(process.argv[1]));',
  ].join('\n');
  await run(process.execPath, ['--input-type=module', '-e', verify, addon], { timeout: 30_000 });
  const resources = await buildEntries(dirname(join(output, bin)), version, dirname(effectManifest) + sep);
  await chmod(join(output, bin), 0o755);
  await copyFile(join(checkout, 'LICENSE'), join(output, 'LICENSE'));
  await copyFile(join(checkout, 'NOTICE'), join(output, 'NOTICE'));
  // The bundles include Effect and the TypeScript compiler used by the repository survey.
  await copyFile(join(plugin, 'LICENSE-APACHE-2.0'), join(output, 'LICENSE-APACHE-2.0'));
  const compiler = dashboard.resolve('typescript-compiler/package.json');
  await copyFile(join(dirname(compiler), 'ThirdPartyNoticeText.txt'), join(output, 'TypeScript-ThirdPartyNotices.txt'));
  await copyFile(join(dirname(effectManifest), 'LICENSE'), join(output, 'Effect-LICENSE'));
  await copyFile(join(dirname(effectManifest), 'THIRD_PARTY_NOTICES.md'), join(output, 'Effect-ThirdPartyNotices.md'));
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
    tracedecayStandalone: { addonSha256, bundledPackages: await bundledPackages(resources) },
    files: [...entries.map(name => `plugin/t3/${name}.mjs`), addonPath, 'NOTICE', 'LICENSE-APACHE-2.0',
      'TypeScript-ThirdPartyNotices.txt', 'Effect-LICENSE', 'Effect-ThirdPartyNotices.md'],
  }, null, 2) + '\n');
} catch (error) {
  await rm(output, { recursive: true, force: true });
  throw error;
}
console.log(output);
