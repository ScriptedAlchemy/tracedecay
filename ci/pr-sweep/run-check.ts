import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, writeSync } from "node:fs";
import { copyFile, glob, mkdir, mkdtemp, open, readFile, rm, statfs, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { storage } from "./repository.ts";
import type { Pull, Repository } from "./repository.ts";
import type { Recipe, Step } from "./workflow.ts";

export interface Attempt {
  state: "passed" | "failed" | "unknown" | "cancelled";
  exit: number | null;
  reason: string;
  milliseconds: number;
}

export interface RemoteCache { address: string; instance: string; upload: boolean }

/**
 * Bazel settings for a shared cache. A test's result must come from running it, so only build actions may use the cache.
 * Without `upload`, a check cannot add its outputs to a cache that other builds trust.
 */
const remoteCacheRc = ({ address, instance, upload }: RemoteCache) => [
  `build --remote_cache=${address} --remote_instance_name=${instance} --remote_timeout=30`,
  `build --${upload ? "" : "no"}remote_upload_local_results`,
  "test --modify_execution_info=TestRunner=+no-remote-cache", ""].join("\n");

// Killing a step closes its output at once unless a process escaped or cannot die.
const closing = 5000;

export async function execute(step: Step, cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal, log: number) {
  signal.throwIfAborted();
  const child = spawn(step.executable, step.args, {
    cwd: join(cwd, step.directory), detached: true, env, shell: false, stdio: ["ignore", "pipe", "pipe"],
  });
  let expire!: (reason: unknown) => void, timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => { expire = reject; });
  function stop() {
    timer ??= setTimeout(() => expire(signal.aborted ? signal.reason : Error("Step output stayed open after it exited")), closing);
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
    const [exit] = await Promise.race([Promise.all([result, drain(child.stdout), drain(child.stderr)]), expired]);
    signal.throwIfAborted();
    if (exit === null || exit >= 128 || exit === 126 || exit === 127) throw Error("Unconfirmed process exit " + exit);
    return exit;
  } catch (error) {
    stop();
    throw error;
  } finally {
    signal.removeEventListener("abort", stop);
    clearTimeout(timer);
    child.stdout.destroy();
    child.stderr.destroy();
    child.unref();
  }
}

// The session workspace and a Span's /tmp are 9P exports, which refuse Unix sockets, and a Span's root is read-only.
// Each member has its own writable /span-local disk, and Span keeps any exec that names it on the current member.
// This script therefore picks the directory after Span has placed the step. An ordinary guest uses /var/tmp.
// Exit 126 reports missing or full local storage, or a guest without memory, as an unconfirmed attempt, not a failed check.
const launcher = `#!/bin/sh
fail() { echo "Local scratch unavailable: $1" >&2; exit 126; }
# An earlier step's checkout and Bazel output can be on another member's own disk.
read -r member </proc/sys/kernel/random/boot_id
# Bazel reports a compiler that the kernel killed for memory as an ordinary build failure.
killed() { sed -n 's/^oom_kill //p' /proc/vmstat; }
before=$(killed)
[ "\${SWEEP_MEMBER:-$member}" = "$member" ] || fail "this step left the member that runs its check"
base=/span-local
[ -d "$base" ] || base=/var/tmp
room() { free=$(stat -f -c '%a * %S' "$base") && [ $(($free >> 20)) -ge 1024 ]; }

# Bazel and pnpm lock and write their caches, so give each member one writable copy of the image's.
# Copying again after an interrupted copy replaces any partial file.
export PNPM_STORE="$base/pr-sweep-cache/pnpm-store"
cache=$base/pr-sweep-cache
mkdir -p "$cache/bazel/content_addressable" "$PNPM_STORE" || fail "cannot write to $base"
(
  flock 8 || exit
  [ -e "$cache/ready" ] || {
    cp -R /opt/bazel-repo-cache/content_addressable/. "$cache/bazel/content_addressable/" &&
      cp -R /opt/pnpm-store/. "$PNPM_STORE/" && : >"$cache/ready"
  }
) 8>"$cache/lock" || fail "cannot copy the image's caches to $cache"

scratch=$(mktemp -d "$base/sweep.XXXXXX") || fail "cannot create a directory in $base"
command exec 9<"$scratch" && flock -n 9 || fail "cannot lock $scratch"
# A cancelled step is killed with its process group. This waits outside it for the lock, then removes only this directory.
setsid flock "$scratch" rm -rf "$scratch" </dev/null >/dev/null 2>&1 9<&- &
mkdir -m 1777 "$scratch/t" && mkdir "$scratch/b" &&
  python3 -I -c 'import socket, sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])' "$scratch/socket" ||
  fail "$base does not support Unix sockets"
printf '%s\\n' "common --repository_cache=$cache/bazel" "common --repo_contents_cache=" \\
  "build --sandbox_base=$scratch/b" "build --sandbox_writable_path=$scratch/t" >"$HOME/scratch.bazelrc" ||
  fail "cannot write to $HOME"
# Bazel fails a build whose remote cache is unreachable, even with --remote_local_fallback.
if [ -f "$HOME/remote-cache.bazelrc" ]; then
  if python3 -I -c 'import re, socket, sys
host, port = re.search(r"://([^:]+):([0-9]+)", open(sys.argv[1]).read()).groups()
socket.create_connection((host, int(port)), 5).close()' "$HOME/remote-cache.bazelrc" 2>/dev/null; then
    cat "$HOME/remote-cache.bazelrc" >>"$HOME/scratch.bazelrc" || fail "cannot write to $HOME"
  else
    echo "Remote cache unreachable, building without it" >&2
  fi
fi
# pnpm locks a path in /tmp whatever TMPDIR says, and a Span's /tmp can belong to another user.
unshare --mount mount --bind "$scratch/t" /tmp || fail "cannot mount a private /tmp"
# A step can free the space it ran out of before it exits, as Bazel does with a failed sandbox. So watch while it runs.
# The loop ends by itself only after space was low.
(while room; do sleep 1; done) </dev/null >/dev/null 2>&1 9<&- &
watch=$!
# The kernel kills everything in the PID namespace, detached processes included, when its first process ends or this
# script is killed. That process is a shell: it reaps orphans, and the step keeps normal signal handling.
TMPDIR=$scratch/t unshare --mount --pid --fork --kill-child --mount-proc \\
  sh -c 'mount --bind "$TMPDIR" /tmp || exit 126; "$@"; exit "$?"' sh "$@" 9<&-
code=$?
kill "$watch" 2>/dev/null
low=
[ "$code" = 0 ] || { room && ! wait "$watch"; } || low=1
rm -rf "$scratch"
[ "$code" = 0 ] || [ "$(killed)" = "$before" ] || { echo "The guest ran out of memory while the step failed" >&2; exit 126; }
[ -z "$low" ] || fail "less than 1 GiB was free on $base while the step failed"
exit "$code"
`;

/**
 * Runs steps with a private TMPDIR, /tmp and PID namespace and writable caches on the member that executes them. `home`
 * must be the steps' HOME and outside /tmp. Steps find the pnpm store in PNPM_STORE. A step uses `cache` only if its
 * member can reach it.
 */
export async function localScratch(home: string, cache?: RemoteCache | null) {
  if (cache) await writeFile(join(home, "remote-cache.bazelrc"), remoteCacheRc(cache));
  const script = join(home, "local-scratch.sh");
  await writeFile(script, launcher);
  return (step: Step): Step => ({ ...step, executable: "/bin/sh", args: [script, step.executable, ...step.args] });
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

/** Runs one attempt. Its checkout, home and Bazel output go under `scratch`, which only this member may be able to read. */
export async function runCheck(db: Repository, p: Pull, merge: string, recipe: Recipe, dir: string, root: string, cancel: AbortSignal,
  { cache, scratch = root }: { cache?: RemoteCache | null; scratch?: string } = {}): Promise<Attempt> {
  const start = Date.now();
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(recipe.minutes * 60000)]);
  // Keep the growing log on this machine and hand it over once.
  const saved = join(dir, "log"), file = scratch === root ? saved : join(scratch, "log");
  const log = await open(file, "wx");
  const member = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
  writeSync(log.fd, `Running on machine ${member} from ${new Date(start).toISOString()}\n`);
  const work = await mkdtemp(join(scratch, "w-"));
  try {
    if (p.fork) throw Error("Fork requires isolated execution");
    const home = join(work, "home"), tmp = join(work, "t");
    await mkdir(join(home, "bin"), { recursive: true });
    await mkdir(tmp);
    const exit = await db.worktree(work, p, merge, async cwd => {
      const env: NodeJS.ProcessEnv = {
        GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: cwd,
        PATH: join(home, "bin") + ":" + process.env.PATH, HOME: home, CI: "true",
        RUNNER_TEMP: tmp, RUNNER_OS: "Linux", GITHUB_WORKSPACE: cwd, GITHUB_OUTPUT: join(tmp, "outputs"),
        GITHUB_STEP_SUMMARY: join(tmp, "summary"), BASE_SHA: p.target, HEAD_SHA: p.head,
        EVENT_NAME: "pull_request", DEFAULT_BRANCH: "master", CARGO_BAZEL_TIMEOUT: "3600", CARGO_TERM_COLOR: "always", SHARD: "fleet",
        PROFILE: "dist", FABRIC_SPAN: "local",
        SWEEP_MEMBER: member, TD_STANDALONE_PLATFORM: "x86_64-linux", LANG: "C.UTF-8",
      };
      if (recipe.name === "gates") await symlink(await first("/usr/local/lib/node_modules/pnpm/node_modules/@pnpm/exe.linux-*/pnpm"), join(home, "bin/pnpm"));
      else env.TRACEDECAY_FABRIC_REVISION = merge;
      const rc = ["startup --batch", "startup --output_user_root=" + join(work, "bazel"),
        "build --disk_cache=" + join(storage(root), "actions"), "import " + join(home, "scratch.bazelrc")];
      if (recipe.name === "linux-test") {
        await first("/usr/local/bin/ci-linux-test");
        rc.push('test:ci --run_under="/usr/bin/setpriv --bounding-set=-dac_override,-dac_read_search"');
      }
      await writeFile(join(home, ".bazelrc"), rc.join("\n") + "\n");
      const scratch = await localScratch(home, cache);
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
        const code = await execute(scratch(command), cwd, env, signal, log.fd);
        if (code) {
          for (const disk of [await statfs(root), await statfs(cwd)]) if (disk.bavail * disk.bsize < 2 ** 30) throw Error("Low disk space");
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
    const { stdout: used } = spawnSync("du", ["-sm", work], { encoding: "utf8" });
    writeSync(log.fd, `Local disk used at the end: ${used?.split("\t")[0]} MiB\n`);
    // The verdict is already known, and a leftover directory must not replace it.
    await rm(work, { recursive: true, force: true }).catch(error => writeSync(log.fd, "Scratch cleanup failed: " + error + "\n"));
    await log.close();
    if (file !== saved) await copyFile(file, saved);
  }
}
