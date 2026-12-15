#!/usr/bin/env node
import { featureSdk } from "./sdk.mjs";
import { createRequire } from "node:module";
import { lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    prepare: { type: "boolean" }, engine: { type: "boolean" }, dist: { type: "string" },
    target: { type: "string" }, addon: { type: "string" }, "addon-sha256": { type: "string" },
  },
});
const { prepare: prepareOnly, engine: native = false } = values;
if (positionals.length !== 1 || (prepareOnly && (native || values.dist !== undefined)) ||
    (values.addon === undefined) !== (values["addon-sha256"] === undefined) ||
    (!native && (values.target !== undefined || values.addon !== undefined))) {
  throw new Error("Usage: node plugin/t3/build.mjs <t3-root> [--prepare | [--dist <new-directory>] [--engine [--target <target>] [--addon <file> --addon-sha256 <pin>]]]");
}
const t3Root = path.resolve(positionals[0]);
const dist = values.dist === undefined ? path.join(packageRoot, "dist") : path.resolve(values.dist);
const modules = path.join(packageRoot, "node_modules");

const { modules: hostLinkedNodeModules } = await featureSdk(t3Root);
const hostPackages = [
  "@t3tools/contracts",
  "@t3tools/plugin-api",
  "@module-federation/rsbuild-plugin",
  "@rslib/core",
  "effect",
  "react",
  "@types/react",
  "@types/node",
];

async function link(specifier, target) {
  const parent = path.join(modules, path.dirname(specifier));
  const link = path.join(modules, specifier);
  await mkdir(parent, { recursive: true });
  let current;
  try {
    current = await lstat(link);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (current?.isSymbolicLink()) {
    if (path.resolve(path.dirname(link), await readlink(link)) === target) return;
    await rm(link);
  } else if (current !== undefined) {
    throw new Error(`Refusing to replace ${link}: not a symlink this script created.`);
  }
  await symlink(target, link, "dir");
}

async function prepare() {
  await mkdir(modules, { recursive: true });
  for (const specifier of hostPackages) {
    let target;
    try {
      target = await realpath(path.join(hostLinkedNodeModules, specifier));
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "MODULE_NOT_FOUND")
        throw new Error(`T3 build root at ${t3Root} has not installed ${specifier}.`);
      throw error;
    }
    await link(specifier, target);
  }
  for (const specifier of hostPackages) {
    const manifest = JSON.parse(await readFile(path.join(modules, specifier, "package.json"), "utf8"));
    if (manifest.name !== specifier)
      throw new Error(`Linked '${specifier}' resolves to package '${manifest.name}'.`);
  }
}

async function bundleWorker() {
  const dashboard = path.resolve(packageRoot, "../../dashboard");
  const { rspack } = createRequire(path.join(dashboard, "package.json"))("@rsbuild/core");
  const output = await mkdtemp(path.join(tmpdir(), "tracedecay-worker-"));
  try {
    await new Promise((done, fail) => {
      rspack.rspack({
        context: packageRoot,
        entry: "./engine.mjs",
        mode: "none",
        target: "node",
        devtool: false,
        experiments: { outputModule: true },
        module: { parser: { javascript: { importMeta: false, url: false, dynamicImportMode: "eager" } } },
        output: { path: output, filename: "engine.mjs", module: true, library: { type: "module" } },
      }, (error, stats) => {
        if (error) fail(error);
        else if (stats.hasErrors()) fail(new Error(stats.toString({ all: false, errors: true })));
        else done();
      });
    });
    return await readFile(path.join(output, "engine.mjs"));
  } finally {
    await rm(output, { recursive: true, force: true });
  }
}

async function stageEngine() {
  const { featureResourceDirectory } = await import("@t3tools/plugin-api/feature-resources");
  const { identity } = await import("./src/schema.ts");
  const base = path.join(dist, "resources");
  const directory = path.join(base, featureResourceDirectory(identity.pluginId, identity.releaseId));
  if (!native) {
    await rm(directory, { recursive: true, force: true });
    return { resources: [] };
  }
  const { addonNapiLevel, hostTarget, nativeTarget, targetKey, readAddon } = await import("./distribution.mjs");
  const host = hostTarget();
  if (values.target !== undefined && values.target !== targetKey(host))
    throw new Error(`Requested ${values.target}, but the build process runs on ${targetKey(host)}.`);
  const addon = values.addon === undefined
    ? path.resolve(packageRoot, "../../bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node")
    : path.resolve(values.addon);
  const binary = await readAddon(addon);
  const binarySha256 = createHash("sha256").update(binary).digest("hex");
  if (values.addon !== undefined && binarySha256 !== values["addon-sha256"])
    throw new Error("The prebuilt addon differs from the trusted SHA-256 pin.");
  const target = { ...nativeTarget(binary), minNapi: await addonNapiLevel() };
  if (targetKey(target) !== targetKey(host) || !(target.minNapi <= host.napi))
    throw new Error(`Cannot load ${targetKey(target)} Node-API ${target.minNapi} on ${targetKey(host)} Node-API ${host.napi}.`);
  const { verifyEngineAddon } = await import("./engine.mjs");
  // Check exactly the bytes we compress even if Bazel replaces its output concurrently.
  const temporary = await mkdtemp(path.join(tmpdir(), "tracedecay-addon-"));
  try {
    const staged = path.join(temporary, "engine.node");
    await writeFile(staged, binary, { flag: "wx", mode: 0o400 });
    verifyEngineAddon(createRequire(import.meta.url)(staged));
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  await rm(directory, { recursive: true, force: true });
  const resources = [];
  await mkdir(directory, { recursive: true });
  for (const [localId, kind, name, bytes] of [
    ["engine", "node-worker", "engine.mjs", await bundleWorker()],
    ["addon", "data", "engine.node.gz", gzipSync(binary, { level: 4 })],
  ]) {
    if (bytes.length > 64 * 1024 * 1024) throw new Error("The addon exceeds the host resource limit.");
    await writeFile(path.join(directory, name), bytes, { mode: 0o400 });
    resources.push({
      localId, kind, path: name, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"),
      platforms: [target.platform], architectures: [target.architecture], maxInputBytes: 65536, maxFrameBytes: 65536,
      ...(kind === "node-worker" && { protocol: "query-v1" }),
      ...(kind === "data" && { gzip: { size: binary.length, sha256: binarySha256 } }),
    });
  }
  return { resources, target };
}

async function build() {
  const { resources, target: engineTarget } = await stageEngine();
  // The descriptor this bundle implements; packaging refuses a release that differs from it.
  const { releaseSnapshot, buildSnapshot } = await import("./distribution.mjs");
  const release = releaseSnapshot(resources);
  const { createRslib, loadConfig } = await import("@rslib/core");
  const targets = [
    ["rslib.node.config.ts", "node", "tracedecay_node", "./feature"],
    ["rslib.web.config.ts", "web", "tracedecay_web", "./ui"],
  ];
  for (const [config, target, container, expose] of targets) {
    const { content } = await loadConfig({ cwd: packageRoot, path: path.join(packageRoot, config) });
    if (values.dist !== undefined) {
      content.lib[0].output.distPath.root = path.join(dist, target);
      content.lib[0].output.cleanDistPath = false;
    }
    if (target === "node") content.source.define = { __TRACEDECAY_RESOURCES__: JSON.stringify(resources) };
    else content.source.define = { __TRACEDECAY_HAS_ENGINE__: JSON.stringify(native) };
    const rslib = await createRslib({ cwd: packageRoot, config: content });
    await rslib.build();
    await verify(target, container, expose);
  }
  await writeFile(path.join(dist, "resources.json"), JSON.stringify(resources));
  await writeFile(path.join(dist, "release.json"), release);
  if (native) await writeFile(path.join(dist, "native-build.json"), await buildSnapshot(dist, release, engineTarget));
}

async function verify(target, container, expose) {
  const directory = path.join(dist, target);
  const manifest = JSON.parse(await readFile(path.join(directory, "mf-manifest.json"), "utf8"));
  if (manifest.name !== container) throw new Error(`${target}: container is '${manifest.name}', expected '${container}'.`);
  const exposed = manifest.exposes.find((entry) => entry.path === expose);
  if (exposed === undefined) throw new Error(`${target}: manifest does not expose '${expose}'.`);
  for (const asset of [...exposed.assets.js.sync, ...exposed.assets.css.sync]) {
    const bytes = await readFile(path.join(directory, asset));
    if (bytes.length === 0) throw new Error(`${target}: '${asset}' is empty.`);
  }
  for (const share of manifest.shared) {
    if (!share.singleton) throw new Error(`${target}: share '${share.name}' is not a singleton.`);
    if (share.assets.js.sync.length + share.assets.js.async.length > 0)
      throw new Error(`${target}: share '${share.name}' bundles its own copy instead of using the host's.`);
  }
}

await prepare();
if (!prepareOnly) {
  if (values.dist !== undefined) await mkdir(dist);
  try {
    await build();
  } catch (error) {
    if (values.dist !== undefined) await rm(dist, { recursive: true, force: true });
    throw error;
  }
}
console.log(prepareOnly ? "prepared plugin/t3 imports" : `built ${dist}`);
