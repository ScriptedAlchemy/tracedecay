import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const packageRoot = path.resolve(import.meta.dirname, "..");
const npm = process.env.npm_execpath;
if (!npm) throw new Error("run this check through npm run test:package");
const scratch = mkdtempSync(path.join(tmpdir(), "tracedecay-sdk-installation-"));
const env = { ...process.env, npm_config_cache: path.join(scratch, "npm-cache") };
delete env.NODE_PATH;
delete env.NODE_OPTIONS;

function run(args, cwd) {
  return execFileSync(process.execPath, args, { cwd, env, encoding: "utf8", timeout: 60_000 });
}

const probe = `
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { createClient, TraceDecayAuthenticationError } from "@tracedecay/sdk";
import { createClient as clientExport } from "@tracedecay/sdk/client";

assert.equal(typeof clientExport, "function");
const requests = [];
const server = createServer((request, response) => {
  requests.push([request.url, request.headers.authorization]);
  response.writeHead(401).end();
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
try {
  const client = createClient({
    baseUrl: "http://127.0.0.1:" + server.address().port,
    projectId: "project.sdk",
    token: "isolated-test-token",
  });
  await assert.rejects(client.operations.application_workflows({}), TraceDecayAuthenticationError);
  assert.deepEqual(requests, [["/projects/project.sdk/application/retained/workflows", "Bearer isolated-test-token"]]);
} finally {
  server.closeAllConnections();
  server.close();
}
`;

try {
  const output = JSON.parse(run([npm, "pack", "--json", "--ignore-scripts", "--pack-destination", scratch], packageRoot));
  const [artifact] = Array.isArray(output) ? output : Object.values(output);
  const tarball = path.join(scratch, artifact.filename);
  const consumer = path.join(scratch, "consumer");
  mkdirSync(consumer);
  writeFileSync(path.join(consumer, "package.json"), '{"name":"sdk-installation-consumer","private":true}');
  run([npm, "install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", tarball], consumer);
  writeFileSync(path.join(consumer, "probe.mjs"), probe);
  run(["probe.mjs"], consumer);
  copyFileSync(tarball, path.join(packageRoot, "sdk-preview.tgz"));
  console.log("Packed SDK made an authenticated HTTP request from a clean offline install");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
