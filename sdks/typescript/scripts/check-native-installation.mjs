#!/usr/bin/env node
// Exercise the actual facade/native tarballs without registry access. Run via
// npm so child npm invocations use its exact JavaScript entry point on every OS.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repositoryRoot = path.resolve(packageRoot, "../..");
const { values } = parseArgs({ options: { target: { type: "string" } } });
const target = values.target;
const targets = JSON.parse(readFileSync(
  path.join(repositoryRoot, ".github/release-targets.json"), "utf8",
)).include;
assert(targets.some((entry) => entry.target === target), "a supported --target is required");
const npm = process.env.npm_execpath;
assert(npm && path.isAbsolute(npm) && existsSync(npm), "run through npm run test:native-package");
const addon = process.env.TRACEDECAY_SDK_ADDON;
assert(addon && path.isAbsolute(addon) && statSync(addon).isFile(), "the built addon is required");

const scratch = mkdtempSync(path.join(tmpdir(), "tracedecay-native-installation-"));
const environment = { ...process.env };
delete environment.NODE_PATH;
delete environment.NODE_OPTIONS;
delete environment.TRACEDECAY_SDK_ADDON;
environment.npm_config_cache = path.join(scratch, "npm-cache");
environment.npm_config_userconfig = path.join(scratch, "empty.npmrc");
writeFileSync(environment.npm_config_userconfig, "");

function run(executable, args, cwd, timeout = 120_000) {
  return execFileSync(executable, args, {
    cwd, env: environment, encoding: "utf8", timeout, maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function pack(directory) {
  const results = JSON.parse(run(process.execPath, [
    npm, "pack", "--json", "--ignore-scripts", "--pack-destination", scratch,
  ], directory));
  const artifacts = Array.isArray(results) ? results : Object.values(results);
  assert.equal(artifacts.length, 1);
  return path.join(scratch, artifacts[0].filename);
}

function identity(file) {
  return {
    bytes: statSync(file).size,
    sha256: createHash("sha256").update(readFileSync(file)).digest("hex"),
  };
}

const probe = String.raw`import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import * as sdk from "@tracedecay/sdk";

const [mode, addon] = process.argv.slice(2);
let requests = 0;
const server = createServer((request, response) => {
  requests += 1;
  assert.equal(request.headers.authorization, "Bearer native-installation-fixture");
  response.writeHead(401).end();
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
try {
  const address = server.address();
  assert(address !== null && typeof address !== "string");
  const client = sdk.createClient({
    baseUrl: "http://127.0.0.1:" + address.port,
    projectId: "project.native-installation",
    token: "native-installation-fixture",
    ...(mode === "offline" ? { addon } : {}),
  });
  await assert.rejects(
    () => client.operations.application_workflows({}),
    (error) => mode === "missing"
      ? error.constructor === sdk.TraceDecayTransportError
      : error instanceof sdk.TraceDecayAuthenticationError,
  );
  assert.equal(requests, mode === "missing" ? 0 : 1);
  console.log(JSON.stringify({ mode, requests }));
} finally {
  server.closeAllConnections();
  await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}
`;

try {
  const nativeDirectory = path.join(scratch, "native-package");
  run(process.execPath, [
    path.join(packageRoot, "scripts/native-packages.mjs"), "stage",
    "--target", target, "--addon", addon, "--out", nativeDirectory,
  ], packageRoot);
  const nativeManifest = JSON.parse(readFileSync(path.join(nativeDirectory, "package.json"), "utf8"));
  assert.deepEqual(nativeManifest.os, [process.platform]);
  assert.deepEqual(nativeManifest.cpu, [process.arch]);
  const manifest = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8"));
  assert.equal(manifest.optionalDependencies?.[nativeManifest.name], nativeManifest.version);
  const nativeTarball = pack(nativeDirectory);
  const facadeTarball = pack(packageRoot);
  const consumer = path.join(scratch, "consumer");
  mkdirSync(consumer);
  writeFileSync(path.join(consumer, "package.json"), JSON.stringify({
    name: "native-installation-consumer", private: true, type: "module",
  }));
  run(process.execPath, [
    npm, "install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund",
    facadeTarball, nativeTarball,
  ], consumer);
  const installedAddon = path.join(consumer, "node_modules", nativeManifest.name, nativeManifest.main);
  assert.deepEqual(identity(installedAddon), identity(addon), "install must preserve exact native bytes");
  writeFileSync(path.join(consumer, "probe.mjs"), probe);
  const observations = [];
  function check(mode, companion = "") {
    const started = performance.now();
    const result = JSON.parse(run(process.execPath, ["probe.mjs", mode, companion], consumer, 30_000));
    assert.equal(result.mode, mode);
    assert.equal(result.requests, mode === "missing" ? 0 : 1);
    observations.push({ ...result, elapsed_ms: performance.now() - started });
  }
  check("package");

  // A fresh process cannot inherit a loaded addon after its package is removed.
  // This also rules out an ambient package or a second TypeScript HTTP runtime.
  rmSync(path.join(consumer, "node_modules", nativeManifest.name), { recursive: true });
  check("missing");
  const offline = path.join(scratch, "offline-install");
  mkdirSync(offline);
  const companion = path.join(offline, "tracedecay_sdk_node.node");
  copyFileSync(addon, companion);
  check("offline", companion);

  const result = {
    target, platform: process.platform, architecture: process.arch, node: process.version,
    addon: identity(addon), native_package: identity(nativeTarball),
    facade_package: identity(facadeTarball), observations,
  };
  writeFileSync(path.join(packageRoot, "native-installation.json"), JSON.stringify(result, null, 2) + "\n");
  const preview = process.env.TD_SDK_PREVIEW_DIR;
  if (preview) {
    mkdirSync(preview, { recursive: true });
    copyFileSync(addon, path.join(preview, "tracedecay_sdk_node.node"));
    copyFileSync(facadeTarball, path.join(preview, "facade.tgz"));
    writeFileSync(path.join(preview, "receipt.json"), JSON.stringify(result));
  }
  console.log(JSON.stringify(result, null, 2));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
