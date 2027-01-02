#!/usr/bin/env node
import { bundleSquadVisual } from "./bundleSquadVisual.ts";
import { bundleWorker } from "./bundleWorker.ts";
import { replacePackageLink } from "./prepare-contracts.ts";
import { featureSdk } from "./sdk.ts";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import type { FeatureProjectWorkerResource } from "@t3tools/plugin-api/feature-project-workers";
import type { NativeTarget } from "./distribution.ts";

const execute = promisify(execFile);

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
  throw new Error("Usage: node plugin/t3/build.ts <t3-root> [--prepare | [--dist <new-directory>] [--engine [--target <target>] [--addon <file> --addon-sha256 <pin>]]]");
}
const t3Root = path.resolve(positionals[0]!); // Exactly one was given.
const dist = values.dist === undefined ? path.join(packageRoot, "dist") : path.resolve(values.dist);
const modules = path.join(packageRoot, "node_modules");

const { modules: hostLinkedNodeModules, shared: hostShared } = await featureSdk(t3Root);
const hostPackages = [
  "@t3tools/contracts",
  "@t3tools/plugin-api",
  "@t3tools/shared",
  "@module-federation/rsbuild-plugin",
  "@rslib/core",
  "effect",
  "react",
  "@types/react",
  "@types/node",
];

async function link(specifier: string, target: string) {
  const parent = path.join(modules, path.dirname(specifier));
  const link = path.join(modules, specifier);
  await mkdir(parent, { recursive: true });
  if (process.platform === "win32") return replacePackageLink(target, link);
  try {
    await symlink(target, link, "dir");
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (!(await lstat(link)).isSymbolicLink()) {
    throw new Error(`Refusing to replace ${link}: not a symlink this script created.`);
  }
  const existing = await realpath(link).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (existing !== target) await replacePackageLink(target, link);
}

async function prepare() {
  await mkdir(modules, { recursive: true });
  for (const specifier of hostPackages) {
    let target;
    try {
      target = await realpath(specifier === "@t3tools/shared" ? hostShared : path.join(hostLinkedNodeModules, specifier));
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === "ENOENT" || code === "MODULE_NOT_FOUND")
        throw new Error(`T3 build root at ${t3Root} has not installed ${specifier}.`);
      throw error;
    }
    await link(specifier, target);
  }
  for (const specifier of hostPackages) {
    const manifest = JSON.parse(await readFile(path.join(modules, specifier, "package.json"), "utf8"));
    if (manifest.name !== specifier)
      throw new Error(`Linked '${specifier}' resolves to package '${manifest.name}'.`);
    if (specifier === "@t3tools/contracts" && !manifest.exports?.["./projectCode"])
      throw new Error("This plugin requires a T3 SDK that exports @t3tools/contracts/projectCode.");
  }
}

async function stageEngine(): Promise<{
  readonly resources: readonly FeatureProjectWorkerResource[]; readonly target?: NativeTarget & { readonly minNapi: number };
}> {
  const { featureResourceDirectory } = await import("@t3tools/plugin-api/feature-resources");
  const { identity } = await import("./src/schema.ts");
  const base = path.join(dist, "resources");
  const directory = path.join(base, featureResourceDirectory(identity.pluginId, identity.releaseId));
  if (!native) {
    await rm(directory, { recursive: true, force: true });
    return { resources: [] };
  }
  const { addonNapiLevel, hostTarget, maxFileBytes, nativeTarget, targetKey, readAddon, sha256 } = await import("./distribution.ts");
  const host = hostTarget();
  if (values.target !== undefined && values.target !== targetKey(host))
    throw new Error(`Requested ${values.target}, but the build process runs on ${targetKey(host)}.`);
  const addon = values.addon === undefined
    ? path.resolve(packageRoot, "../../bazel-bin/engine/node/tracedecay_engine_node.node")
    : path.resolve(values.addon);
  const binary = await readAddon(addon);
  const binarySha256 = sha256(binary);
  if (values.addon !== undefined && binarySha256 !== values["addon-sha256"])
    throw new Error("The prebuilt addon differs from the trusted SHA-256 pin.");
  const target = { ...nativeTarget(binary), minNapi: await addonNapiLevel() };
  if (targetKey(target) !== targetKey(host) || !(target.minNapi <= host.napi))
    throw new Error(`Cannot load ${targetKey(target)} Node-API ${target.minNapi} on ${targetKey(host)} Node-API ${host.napi}.`);
  const temporary = await mkdtemp(path.join(tmpdir(), "tracedecay-addon-"));
  try {
    const staged = path.join(temporary, "engine.node");
    await writeFile(staged, binary, { flag: "wx", mode: 0o400 });
    // The child releases the DLL before Windows removes the staged copy.
    await execute(process.execPath, ["--input-type=module", "-e", `
import { createRequire } from "node:module";
import { verifyEngineAddon } from ${JSON.stringify(new URL("./src/core/verifyEngineAddon.ts", import.meta.url).href)};
verifyEngineAddon(createRequire(import.meta.url)(process.argv[1]), { hosted: true });
`, staged], { timeout: 30_000 });
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  await rm(directory, { recursive: true, force: true });
  const resources: FeatureProjectWorkerResource[] = [];
  await mkdir(directory, { recursive: true });
  for (const [localId, kind, name, bytes] of [
    ["engine", "node-worker", "engine.mjs", await bundleWorker()],
    ["addon", "data", "engine.node.gz", gzipSync(binary, { level: 4 })],
  ] as const) {
    if (bytes.length > maxFileBytes) throw new Error("The addon exceeds the host resource limit.");
    await writeFile(path.join(directory, name), bytes, { mode: 0o400 });
    resources.push({
      localId, kind, path: name, size: bytes.length, sha256: sha256(bytes),
      platforms: [target.platform], architectures: [target.architecture], maxInputBytes: 65536, maxFrameBytes: 65536,
      ...(kind === "node-worker" && { protocol: "query-v3" as const }),
      ...(kind === "data" && { gzip: { size: binary.length, sha256: binarySha256 } }),
    });
  }
  return { resources, target };
}

async function build() {
  // Release assembly runs --prepare with just the host SDK. Only the visual build needs React DOM.
  await link("@types/react-dom", await realpath(path.resolve(packageRoot, "../../dashboard/node_modules/@types/react-dom")));
  const { readSkillMarkdown } = await import("./src/skillMarkdown.ts");
  const { resources, target: engineTarget } = await stageEngine();
  // The descriptor this bundle implements; packaging refuses a release that differs from it.
  const { releaseSnapshot, buildSnapshot, sha256 } = await import("./distribution.ts");
  const { identity } = await import("./src/schema.ts");
  const release = releaseSnapshot(resources);
  const visual = await bundleSquadVisual();
  const { createRslib, loadConfig } = await import("@rslib/core");
  const targets = [
    ["rslib.node.config.ts", "node", "tracedecay_node", "./feature"],
    ["rslib.web.config.ts", "web", "tracedecay_web", "./ui"],
  ] as const;
  for (const [config, target, container, expose] of targets) {
    const { content } = await loadConfig({ cwd: packageRoot, path: path.join(packageRoot, config) });
    // Each configuration has a source and one library, which says where its output goes.
    const source = content.source!, output = content.lib![0]!.output!;
    if (values.dist !== undefined) {
      output.distPath = { root: path.join(dist, target) };
      output.cleanDistPath = false;
    }
    if (target === "node") source.define = {
      __TRACEDECAY_RESOURCES__: JSON.stringify(resources),
      __TRACEDECAY_SKILLS__: JSON.stringify(readSkillMarkdown()),
      __TRACEDECAY_SQUAD_VISUAL_SHA256__: JSON.stringify(sha256(visual)),
    };
    else source.define = {
      __TRACEDECAY_HAS_ENGINE__: JSON.stringify(native), __TRACEDECAY_IDENTITY__: JSON.stringify(identity),
    };
    const rslib = await createRslib({ cwd: packageRoot, config: content });
    await rslib.build();
    await verify(target, container, expose);
  }
  // Rslib empties dist/web, so this follows the web build. The snapshot below records it.
  await writeFile(path.join(dist, "web", "bramblewick.visual.js"), visual);
  await writeFile(path.join(dist, "resources.json"), JSON.stringify(resources));
  await writeFile(path.join(dist, "release.json"), release);
  if (engineTarget) await writeFile(path.join(dist, "native-build.json"), await buildSnapshot(dist, release, engineTarget));
}

type Assets = { readonly sync: readonly string[]; readonly async: readonly string[] };
/** What is read of a remote's `mf-manifest.json`. */
type RemoteManifest = {
  readonly name: string;
  readonly exposes: readonly { readonly path: string; readonly assets: { readonly js: Assets; readonly css: Assets } }[];
  readonly shared: readonly { readonly name: string; readonly singleton: boolean; readonly assets: { readonly js: Assets } }[];
};

async function verify(target: string, container: string, expose: string) {
  const directory = path.join(dist, target);
  const manifest: RemoteManifest = JSON.parse(await readFile(path.join(directory, "mf-manifest.json"), "utf8"));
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
