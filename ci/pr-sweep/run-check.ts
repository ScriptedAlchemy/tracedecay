import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, writeSync } from "node:fs";
import { glob, mkdir, mkdtemp, open, readFile, rm, statfs, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Pull, Repository } from "./repository.ts";
import type { Recipe, Step } from "./workflow.ts";

export interface Attempt {
  state: "passed" | "failed" | "unknown" | "cancelled";
  exit: number | null;
  reason: string;
  milliseconds: number;
}

export async function execute(step: Step, cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal, log: number) {
  signal.throwIfAborted();
  const child = spawn(step.executable, step.args, {
    cwd: join(cwd, step.directory), detached: true, env, shell: false, stdio: ["ignore", "pipe", "pipe"],
  });
  function stop() {
    if (child.pid) {
      try { process.kill(-child.pid, "SIGKILL"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
  }
  signal.addEventListener("abort", stop, { once: true });
  child.once("exit", stop);
  try {
    const result = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    async function drain(stream: NodeJS.ReadableStream) {
      for await (const bytes of stream) {
        const data = Buffer.from(bytes);
        let offset = 0;
        while (offset < data.length) offset += writeSync(log, data, offset);
      }
    }
    const [exit] = await Promise.all([result, drain(child.stdout), drain(child.stderr)]);
    signal.throwIfAborted();
    if (exit === null || exit >= 128 || exit === 126 || exit === 127) throw Error("Unconfirmed process exit " + exit);
    return exit;
  } catch (error) {
    stop();
    throw error;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

async function digest(path: string) {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest("hex");
}

async function diagnostics(cwd: string, file: string, fd: number) {
  const labels = new Set<string>();
  for await (const line of createInterface({ input: createReadStream(file) })) {
    const label = /^\/\/([\w./-]+):([\w.-]+) +FAILED/.exec(line);
    if (!label || label[0].includes("..") || labels.has(label[0])) continue;
    labels.add(label[0]);
    try {
      const test = await open(join(cwd, "bazel-testlogs", label[1], label[2], "test.log"));
      try {
        const offset = Math.max(0, (await test.stat()).size - 20000);
        const { buffer, bytesRead } = await test.read(Buffer.alloc(20000), 0, 20000, offset);
        writeSync(fd, "\n+++ " + label[0] + "\n");
        writeSync(fd, buffer.subarray(0, bytesRead));
      } finally { await test.close(); }
    } catch (error) { writeSync(fd, String(error) + "\n"); }
    if (labels.size >= 20) break;
  }
}

async function first(pattern: string) {
  for await (const path of glob(pattern)) return path;
  throw Error("Missing " + pattern);
}

export async function runCheck(db: Repository, p: Pull, merge: string, recipe: Recipe, dir: string, root: string, cancel: AbortSignal): Promise<Attempt> {
  const start = Date.now();
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(recipe.minutes * 60000)]);
  const file = join(dir, "log");
  const log = await open(file, "wx");
  // Leave room for deeply nested Unix socket paths in benchmark fixtures.
  const work = await mkdtemp(join(root, "w-"));
  try {
    if (p.fork) throw Error("Fork requires isolated execution");
    if (recipe.name === "shipped-cli" && process.arch !== "x64") throw Error("Shipped CLI requires Linux x86_64");
    const home = join(work, "home"), tmp = join(work, "t");
    await mkdir(join(home, "bin"), { recursive: true });
    await mkdir(tmp);
    const exit = await db.worktree(work, p, merge, async cwd => {
      const env: NodeJS.ProcessEnv = {
        GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: cwd,
        PATH: join(home, "bin") + ":" + process.env.PATH, HOME: home, TMPDIR: tmp, CI: "true",
        RUNNER_TEMP: tmp, RUNNER_OS: "Linux", GITHUB_WORKSPACE: cwd, GITHUB_OUTPUT: join(tmp, "outputs"),
        GITHUB_STEP_SUMMARY: join(tmp, "summary"), BASE_SHA: p.target, HEAD_SHA: p.head,
        EVENT_NAME: "pull_request", DEFAULT_BRANCH: "master", CARGO_BAZEL_TIMEOUT: "3600", CARGO_TERM_COLOR: "always", SHARD: "fleet",
        PROFILE: "dist", TD_STANDALONE_PLATFORM: "x86_64-linux", LANG: "C.UTF-8",
      };
      if (recipe.name === "gates") await symlink(await first("/usr/local/lib/node_modules/pnpm/node_modules/@pnpm/exe.linux-*/pnpm"), join(home, "bin/pnpm"));
      else env.TRACEDECAY_FABRIC_REVISION = merge;
      const rc = ["startup --batch", "startup --output_user_root=" + join(work, "bazel"),
        "common --repository_cache=/opt/bazel-repo-cache", "build --disk_cache=" + join(root, "actions")];
      if (recipe.name === "linux-test") {
        await first("/usr/local/bin/ci-linux-test");
        rc.push('test:ci --run_under="/usr/bin/setpriv --bounding-set=-dac_override,-dac_read_search"');
      }
      await writeFile(join(home, ".bazelrc"), rc.join("\n") + "\n");
      let artifact: string | undefined;
      async function output(key: string) {
        const lines = (await readFile(env.GITHUB_OUTPUT!, "utf8")).split("\n").filter(line => line.startsWith(key + "="));
        if (lines.length !== 1 || !lines[0].slice(key.length + 1)) throw Error("Invalid output " + key);
        return lines[0].slice(key.length + 1);
      }
      for (const step of recipe.steps) {
        writeSync(log.fd, "+++ " + step.name + "\n");
        if (step.prepare === "cargo") env.PATH = await first(join(cwd, "bazel-bin/scripts/gen_builds.runfiles/*cargo_host_tools/bin")) + ":" + env.PATH;
        if (step.prepare === "dashboard" || step.prepare === "package") {
          env.TAG = await output("tag");
          if (env.TAG !== "v" + (await readFile(join(cwd, "version.txt"), "utf8")).trim()) throw Error("Incorrect release tag");
          env.VERIFY_INSTALL = "true";
        }
        if (step.prepare === "exercise") {
          env.TD_STANDALONE_TARBALL = await output("path");
          artifact = await digest(env.TD_STANDALONE_TARBALL);
          writeSync(log.fd, "Standalone SHA256 " + artifact + "\n");
        }
        if (step.prepare === "package") {
          env.SOURCE_EPOCH = await output("epoch");
          if (env.SOURCE_EPOCH !== execFileSync("git", ["show", "-s", "--format=%ct", merge], { cwd, env, encoding: "utf8" }).trim()
            || !artifact || artifact !== await digest(env.TD_STANDALONE_TARBALL!)) throw Error("Release input changed after offline test");
          Object.assign(env, { PACKAGE: env.TD_STANDALONE_TARBALL, PLATFORM: env.TD_STANDALONE_PLATFORM,
            ASSET_PREFIX: "tracedecay-" + env.TAG, ARCHIVE_FORMAT: "tar.gz", GITHUB_ACTION_PATH: join(cwd, ".github/actions/package-release") });
        }
        const command = recipe.name === "linux-test" ? { ...step, executable: "unshare",
          args: ["--mount", "--pid", "--fork", "--kill-child", "--mount-proc", "ci-linux-test", step.executable, ...step.args] } : step;
        const code = await execute(command, cwd, env, signal, log.fd);
        if (code) {
          const disk = await statfs(cwd);
          if (disk.bavail * disk.bsize < 2 ** 30) throw Error("Low disk space");
          await diagnostics(cwd, file, log.fd);
          return code;
        }
      }
      return 0;
    }, message => writeSync(log.fd, message + "\n"));
    return { exit, state: exit ? "failed" : "passed", reason: "", milliseconds: Date.now() - start };
  } catch (error) {
    return { exit: null, state: cancel.aborted ? "cancelled" : "unknown", reason: String(error), milliseconds: Date.now() - start };
  } finally {
    await log.close();
    await rm(work, { recursive: true, force: true });
  }
}
