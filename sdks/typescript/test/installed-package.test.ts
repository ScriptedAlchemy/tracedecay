import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  type ChildProcess,
  execFileSync,
  spawn,
  spawnSync,
} from "node:child_process";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NPM = process.platform === "win32" ? "npm.cmd" : "npm";

interface DaemonAuthority {
  auth_token: string;
  http_application_endpoint: string;
}

interface ProjectContext {
  project: {
    project_id: string;
  };
}

interface PackedArtifact {
  filename: string;
  files: Array<{ path: string }>;
}

function packResults(output: string): PackedArtifact[] {
  const value = JSON.parse(output) as
    | PackedArtifact[]
    | Record<string, PackedArtifact>;
  return Array.isArray(value) ? value : Object.values(value);
}

/** The release target triple this host's platform package is built for. */
function hostReleaseTarget(): string {
  const targets: Record<string, string> = {
    "darwin-arm64": "aarch64-apple-darwin",
    "linux-x64": "x86_64-unknown-linux-gnu",
    "linux-arm64": "aarch64-unknown-linux-gnu",
    "win32-x64": "x86_64-pc-windows-msvc",
  };
  const target = targets[`${process.platform}-${process.arch}`];
  if (target === undefined) throw new Error(`no release target for ${process.platform}-${process.arch}`);
  return target;
}

/** The binding built by `bazel build //crates/tracedecay-sdk-node:addon`. */
function builtAddon(): string {
  const addon = process.env.TRACEDECAY_SDK_ADDON;
  if (addon === undefined || !existsSync(addon)) {
    throw new Error("TRACEDECAY_SDK_ADDON must name the built tracedecay_sdk_node.node");
  }
  return resolve(addon);
}

function requiredTestBinary(): string {
  const configured = process.env.TRACEDECAY_TEST_BIN;
  if (configured === undefined || configured.trim() === "") {
    throw new Error(
      "TRACEDECAY_TEST_BIN must name the absolute path of a staged TraceDecay CLI binary",
    );
  }
  if (!isAbsolute(configured)) {
    throw new Error(`TRACEDECAY_TEST_BIN must be an absolute path, got: ${configured}`);
  }

  const binary = resolve(configured);
  if (!existsSync(binary)) {
    throw new Error(`TRACEDECAY_TEST_BIN does not exist: ${binary}`);
  }
  return binary;
}

function isolatedEnvironment(home: string): NodeJS.ProcessEnv {
  const profile = join(home, ".tracedecay");
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    TRACEDECAY_DATA_DIR: profile,
    TRACEDECAY_GLOBAL_DB: join(profile, "global.db"),
    TRACEDECAY_DAEMON_SOCKET: join(profile, "daemon.sock"),
    TRACEDECAY_TEST_ALLOW_INCOMPLETE_HOLDER_SCAN: "1",
  };
}

function run(
  executable: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): string {
  return execFileSync(executable, args, {
    ...options,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
  });
}

async function waitForAuthority(
  child: ChildProcess,
  authorityPath: string,
): Promise<DaemonAuthority> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    if (child.exitCode !== null) {
      throw new Error(`TraceDecay daemon exited during startup (${child.exitCode})`);
    }
    if (existsSync(authorityPath)) {
      try {
        const authority = JSON.parse(
          readFileSync(authorityPath, "utf8"),
        ) as Partial<DaemonAuthority>;
        if (
          typeof authority.auth_token === "string" &&
          authority.auth_token.length === 64 &&
          typeof authority.http_application_endpoint === "string"
        ) {
          return authority as DaemonAuthority;
        }
      } catch {
        // The daemon publishes the authority record atomically more than once.
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for daemon authority at ${authorityPath}`);
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
  }
}

async function stopDaemon(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) {
    return;
  }
  child.kill("SIGINT");
  const stopped = await Promise.race([
    once(child, "exit").then(() => true),
    new Promise<false>((resolveDelay) =>
      setTimeout(() => resolveDelay(false), 5_000),
    ),
  ]);
  if (!stopped && child.exitCode === null) {
    child.kill("SIGKILL");
    await once(child, "exit");
  }
}

it(
  "imports the packed SDK and conforms against an isolated production daemon",
  async () => {
    if (process.platform === "win32") {
      throw new Error("installed-package conformance requires Unix daemon sockets");
    }

    const binary = requiredTestBinary();
    const scratch = mkdtempSync(join(tmpdir(), "tracedecay-sdk-installed-"));
    const home = join(scratch, "home");
    const profile = join(home, ".tracedecay");
    const project = join(scratch, "project");
    const consumer = join(scratch, "consumer");
    const socket = join(profile, "daemon.sock");
    const authorityPath = join(profile, "daemon-authority.json");
    const env = isolatedEnvironment(home);
    let daemon: ChildProcess | undefined;
    let tarball: string | undefined;
    let ownsTarball = false;
    let daemonStderr = "";

    try {
      mkdirSync(home, { recursive: true });
      mkdirSync(project, { recursive: true });
      mkdirSync(consumer, { recursive: true });
      writeFileSync(
        join(project, "package.json"),
        '{"name":"installed-sdk-daemon-fixture","private":true}\n',
      );
      writeFileSync(
        join(project, "index.ts"),
        "export const installedPackageFixture = true;\n",
      );
      run("git", ["init", "--quiet"], { cwd: project, env });

      daemon = spawn(binary, ["daemon", "run", "--socket", socket], {
        cwd: project,
        env,
        stdio: ["ignore", "ignore", "pipe"],
      });
      daemon.stderr?.setEncoding("utf8");
      daemon.stderr?.on("data", (chunk: string) => {
        daemonStderr += chunk;
      });
      const authority = await waitForAuthority(daemon, authorityPath);
      run(binary, ["init"], { cwd: project, env });
      const context = JSON.parse(
        run(binary, ["projects", "context", project, "--json"], {
          cwd: project,
          env,
        }),
      ) as ProjectContext;
      expect(context.project.project_id).toMatch(/\S/);

      // Publish-lane callers build and pack exactly once and pass the resulting
      // tarball in here so conformance exercises the identical bytes that
      // later get published, rather than a fresh rebuild/repack.
      const externalTarball = process.env.TRACEDECAY_SDK_TARBALL;
      if (externalTarball !== undefined) {
        tarball = resolve(externalTarball);
        ownsTarball = false;
        expect(existsSync(tarball), `missing prebuilt tarball: ${tarball}`).toBe(true);
        const contents = run("tar", ["-tzf", tarball], { cwd: PACKAGE_ROOT, env: process.env });
        expect(contents).toEqual(
          expect.stringContaining("package/dist/index.js"),
        );
        expect(contents).toEqual(
          expect.stringContaining("package/dist/client.js"),
        );
      } else {
        ownsTarball = true;
        run(NPM, ["run", "build"], { cwd: PACKAGE_ROOT, env: process.env });
        const packed = packResults(
          run(NPM, ["pack", "--json", "--ignore-scripts"], {
            cwd: PACKAGE_ROOT,
            env: process.env,
          }),
        );
        expect(packed).toHaveLength(1);
        const artifact = packed[0];
        expect(artifact).toBeDefined();
        tarball = join(PACKAGE_ROOT, artifact!.filename);
        expect(artifact!.files.map((file) => file.path)).toEqual(
          expect.arrayContaining([
            "dist/index.js",
            "dist/index.d.ts",
            "dist/client.js",
            "dist/client.d.ts",
          ]),
        );
      }

      // The binding reaches consumers as the host's platform package, staged
      // by the same script the release uses.
      const externalPlatformTarball = process.env.TRACEDECAY_SDK_NATIVE_TARBALL;
      let platformTarball: string;
      if (externalPlatformTarball !== undefined) {
        platformTarball = resolve(externalPlatformTarball);
        expect(
          existsSync(platformTarball),
          `missing prebuilt platform tarball: ${platformTarball}`,
        ).toBe(true);
        const platformManifest = JSON.parse(
          run("tar", ["-xOf", platformTarball, "package/package.json"], {
            cwd: PACKAGE_ROOT,
            env: process.env,
          }),
        );
        const sdkManifest = JSON.parse(
          run("tar", ["-xOf", tarball, "package/package.json"], {
            cwd: PACKAGE_ROOT,
            env: process.env,
          }),
        );
        expect(sdkManifest.optionalDependencies?.[platformManifest.name]).toBe(
          platformManifest.version,
        );
      } else {
        const platformDirectory = join(scratch, "platform-package");
        run(
          process.execPath,
          [
            join(PACKAGE_ROOT, "scripts/native-packages.mjs"),
            "stage",
            "--target",
            hostReleaseTarget(),
            "--addon",
            builtAddon(),
            "--out",
            platformDirectory,
          ],
          { cwd: PACKAGE_ROOT, env: process.env },
        );
        const platformPacked = packResults(
          run(NPM, ["pack", "--json", "--ignore-scripts", "--pack-destination", scratch], {
            cwd: platformDirectory,
            env: process.env,
          }),
        );
        expect(platformPacked).toHaveLength(1);
        platformTarball = join(scratch, platformPacked[0]!.filename);
      }

      writeFileSync(
        join(consumer, "package.json"),
        '{"name":"tracedecay-sdk-installed-consumer","private":true,"type":"module"}\n',
      );
      run(
        NPM,
        [
          "install",
          "--ignore-scripts",
          "--no-audit",
          "--no-fund",
          tarball,
          platformTarball,
        ],
        { cwd: consumer, env: process.env },
      );
      writeFileSync(
        join(consumer, "conformance.mjs"),
        `
import assert from "node:assert/strict";
import * as sdk from "@tracedecay/sdk";
import * as clientEntry from "@tracedecay/sdk/client";

const callableOperations = new Set(sdk.OPERATIONS.map((operation) => operation.operation));
if (typeof sdk.createClient !== "function" ||
    typeof clientEntry.createClient !== "function" ||
    !Array.isArray(sdk.UNAVAILABLE_OPERATIONS)) {
  throw new Error("installed package exports are incomplete");
}

console.log(JSON.stringify({
  evidence: "package-import",
  root: typeof sdk.createClient,
  client: typeof clientEntry.createClient,
}));

const availabilityClient = sdk.createClient({
  baseUrl: process.env.TRACEDECAY_SDK_BASE_URL,
  projectId: process.env.TRACEDECAY_SDK_PROJECT_ID,
  token: process.env.TRACEDECAY_SDK_TOKEN,
});
if (!("application_workflows" in availabilityClient.operations) ||
    !("application_test_results" in availabilityClient.operations) ||
    Object.keys(availabilityClient.operations).some(
      (operation) => operation.startsWith("work_") || operation.startsWith("workflow_"),
    ) ||
    "invoke" in availabilityClient ||
    "requestOperation" in availabilityClient) {
  throw new Error("only schema-authorized operations may be callable");
}

const baseUrl = process.env.TRACEDECAY_SDK_BASE_URL;
for (const mode of ["local", "remote"]) {
  const client = sdk.createClient({
    baseUrl,
    projectId: process.env.TRACEDECAY_SDK_PROJECT_ID,
    token: process.env.TRACEDECAY_SDK_TOKEN,
    ...(mode === "remote" ? { origin: new URL(baseUrl).origin } : {}),
  });
  try {
    await client.operations.application_workflows({});
    assert.fail("workflow query without a selector unexpectedly succeeded");
  } catch (error) {
    assert.ok(error instanceof sdk.TraceDecayInvalidRequestError);
    assert.equal(error.problem.code, "application.retained.invalid-request");
    const rejectedId = error.envelope.request_id;
    await assert.rejects(client.streamOperation(rejectedId).next(), sdk.TraceDecayDeniedError);
    await assert.rejects(
      client.streamOperation(rejectedId, {
        resume: { resumeToken: "resume.unavailable", nextSequence: 1 },
      }).next(),
      (error) => error instanceof sdk.TraceDecayStaleError &&
        error.problem.code === "operation_event.resume_expired",
    );
  }
  const history = await client.operations.application_workflows(
    { session_id: "session.sdk-mount-probe", limit: 1 },
    { page: { size: 1 } },
  );
  const operationId = history.request_id;
  const initial = client.streamOperation(operationId);
  const opened = await initial.next();
  assert.equal(opened.done, false);
  assert.equal(opened.value.event, "open");
  const resumeToken = opened.value.data.data.frontier.resume_token;
  await initial.return();
  let last;
  for await (const event of client.streamOperation(operationId, {
    resume: { resumeToken, nextSequence: 0 },
  })) {
    last = event;
  }
  const terminal = last?.event;
  assert.equal(terminal, "completed");
  assert.deepEqual(last.data.data.terminal.receipt, history.outcome.value.execution);
  const cancellation = (await client.cancelOperation(operationId)).status;
  assert.equal(cancellation, "already_terminal");
  console.log(JSON.stringify({
    evidence: "production-lifecycle",
    mode,
    terminal,
    cancellation,
  }));
}
`,
      );

      const consumerRun = spawnSync(process.execPath, ["conformance.mjs"], {
        cwd: consumer,
        env: {
          ...process.env,
          TRACEDECAY_SDK_BASE_URL: `http://${authority.http_application_endpoint}`,
          TRACEDECAY_SDK_PROJECT_ID: context.project.project_id,
          TRACEDECAY_SDK_TOKEN: authority.auth_token,
        },
        encoding: "utf8",
        timeout: 60_000,
      });
      expect(
        consumerRun.status,
        `installed consumer failed\nstdout:\n${consumerRun.stdout}\nstderr:\n${consumerRun.stderr}`,
      ).toBe(0);
    } catch (error) {
      if (daemonStderr.trim() !== "") {
        console.error(`isolated daemon stderr:\n${daemonStderr}`);
      }
      throw error;
    } finally {
      if (daemon !== undefined) {
        await stopDaemon(daemon);
      }
      if (tarball !== undefined && ownsTarball) {
        rmSync(tarball, { force: true });
      }
      rmSync(scratch, { recursive: true, force: true });
    }
  },
  180_000,
);
