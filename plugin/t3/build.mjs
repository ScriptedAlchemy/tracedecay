#!/usr/bin/env node
import { createRequire } from "node:module";
import { lstat, mkdir, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import path from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
const prepareOnly = args.includes("--prepare");
const native = args.includes("--engine");
const positional = args.filter((arg) => arg !== "--engine" && arg !== "--prepare");
if (positional.length !== 1) {
  console.error("usage: node plugin/t3/build.mjs <t3-root> [--prepare] [--engine]");
  process.exit(2);
}
const t3Root = path.resolve(positional[0]);
const modules = path.join(packageRoot, "node_modules");

const hostLinkedNodeModules = path.join(t3Root, "packages", "plugin-thread-context", "node_modules");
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
        throw new Error(`T3 checkout at ${t3Root} has not installed ${specifier}.`);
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

async function stageEngine() {
  const { featureResourceDirectory } = await import("@t3tools/plugin-api/feature-resources");
  const { identity } = await import("./src/schema.ts");
  const base = path.join(packageRoot, "dist/resources");
  const directory = path.join(base, featureResourceDirectory(identity.pluginId, identity.releaseId));
  await rm(directory, { recursive: true, force: true });
  if (!native) return [];
  if (!["darwin", "linux"].includes(process.platform) || !["x64", "arm64"].includes(process.arch))
    throw new Error("The isolated addon is supported on macOS and Linux x64/arm64 only.");
  const addon = path.resolve(packageRoot, "../../bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node");
  const { verifyEngineAddon } = await import("./engine.mjs");
  verifyEngineAddon(createRequire(import.meta.url)(addon));
  const binary = await readFile(addon);
  if (binary.length > 192 * 1024 * 1024) throw new Error("The addon exceeds the extraction budget.");
  const resources = [];
  await mkdir(directory, { recursive: true });
  for (const [localId, kind, name, bytes] of [
    ["engine", "node-worker", "engine.mjs", await readFile(path.join(packageRoot, "engine.mjs"))],
    ["addon", "data", "engine.node.gz", gzipSync(binary, { level: 4 })],
  ]) {
    if (bytes.length > 64 * 1024 * 1024) throw new Error("The addon exceeds the host resource limit.");
    await writeFile(path.join(directory, name), bytes, { mode: 0o400 });
    resources.push({
      localId, kind, path: name, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"),
      platforms: [process.platform], architectures: [process.arch], maxInputBytes: 65536, maxFrameBytes: 65536,
      ...(kind === "node-worker" && { protocol: "query-v1" }),
    });
  }
  return resources;
}

async function build() {
  const resources = await stageEngine();
  // The descriptor this bundle implements; packaging refuses a release that differs from it.
  const { releaseSnapshot } = await import("./distribution.mjs");
  const release = releaseSnapshot(resources);
  const { createRslib, loadConfig } = await import("@rslib/core");
  const targets = [
    ["rslib.node.config.ts", "node", "tracedecay_node", "./feature"],
    ["rslib.web.config.ts", "web", "tracedecay_web", "./ui"],
  ];
  for (const [config, target, container, expose] of targets) {
    const { content } = await loadConfig({ cwd: packageRoot, path: path.join(packageRoot, config) });
    if (target === "node") content.source.define = { __TRACEDECAY_RESOURCES__: JSON.stringify(resources) };
    else content.source.define = { __TRACEDECAY_HAS_ENGINE__: JSON.stringify(native) };
    const rslib = await createRslib({ cwd: packageRoot, config: content });
    await rslib.build();
    await verify(target, container, expose);
  }
  await writeFile(path.join(packageRoot, "dist/resources.json"), JSON.stringify(resources));
  await writeFile(path.join(packageRoot, "dist/release.json"), release);
}

async function verify(target, container, expose) {
  const dist = path.join(packageRoot, "dist", target);
  const manifest = JSON.parse(await readFile(path.join(dist, "mf-manifest.json"), "utf8"));
  if (manifest.name !== container) throw new Error(`${target}: container is '${manifest.name}', expected '${container}'.`);
  const exposed = manifest.exposes.find((entry) => entry.path === expose);
  if (exposed === undefined) throw new Error(`${target}: manifest does not expose '${expose}'.`);
  for (const asset of [...exposed.assets.js.sync, ...exposed.assets.css.sync]) {
    const bytes = await readFile(path.join(dist, asset));
    if (bytes.length === 0) throw new Error(`${target}: '${asset}' is empty.`);
  }
  for (const share of manifest.shared) {
    if (!share.singleton) throw new Error(`${target}: share '${share.name}' is not a singleton.`);
    if (share.assets.js.sync.length + share.assets.js.async.length > 0)
      throw new Error(`${target}: share '${share.name}' bundles its own copy instead of using the host's.`);
  }
}

await prepare();
if (!prepareOnly) await build();
console.log(prepareOnly ? "prepared plugin/t3 imports" : "built plugin/t3/dist");
