import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdir, mkdtemp, open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { remoteCache } from "./cli.ts";
import { prior } from "./evidence.ts";
import type { Repository } from "./repository.ts";
import { execute, localScratch, runCheck } from "./run-check.ts";
import type { RemoteCache } from "./run-check.ts";

test("ordinary pipes drain both streams, preserve status and isolate cancellation", async t => {
  const root = await mkdtemp(join(tmpdir(), "sweep-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "log");
  const log = await open(file, "wx");
  t.after(() => log.close());
  const run = (script: string, signal = new AbortController().signal) => execute({
    name: "test", directory: ".", executable: process.execPath, args: ["-e", script],
  }, root, process.env, signal, log.fd);
  const stop = new AbortController();
  const cancelled = run("setInterval(() => {}, 1000)", stop.signal);
  const separate = run('process.stdout.write("a".repeat(200000)); process.stderr.write("b".repeat(200000)); process.exitCode = 7');
  stop.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  assert.equal(await separate, 7);
  const body = await readFile(file, "utf8");
  assert.equal(body.replaceAll("a", ""), "b".repeat(200000));
  assert.equal(body.length, 400000);
  await assert.rejects(run('process.kill(process.pid, "SIGTERM")'), /Unconfirmed/);
  await assert.rejects(run("setInterval(() => {}, 1000)", AbortSignal.timeout(50)), { name: "TimeoutError" });
});

test("each step gets local scratch and caches on a sealed root", { timeout: 300_000 }, async t => {
  // The launcher replaces /tmp, so keep the shared files outside it.
  const root = await mkdtemp("/var/tmp/scratch-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const other = await mkdtemp("/var/tmp/sweep.");
  t.after(() => rm(other, { recursive: true, force: true }));
  const log = await open(join(root, "log"), "wx");
  t.after(() => log.close());
  const scratch = await localScratch(root);
  const env = { ...process.env, HOME: root, TMPDIR: "/proc" };
  // Like a Span member: the image is read-only and /tmp belongs to someone else.
  const sealed = `mount --bind /opt /opt && mount -o remount,bind,ro /opt &&
    mount -t tmpfs -o mode=0755,uid=12345 tmpfs /tmp && exec "$@"`;
  const start = (script: string, name: string, signal = new AbortController().signal, extra = {}) => {
    const step = scratch({ name, directory: ".", executable: process.execPath, args: ["-e", script, join(root, name)] });
    // Naming member-local storage here would stop Span from placing the step.
    assert.doesNotMatch(JSON.stringify(step), /span-local/);
    return execute({ ...step, executable: "unshare", args: ["--mount", "sh", "-c", sealed, "sh", step.executable, ...step.args] },
      root, { ...env, ...extra }, signal, log.fd);
  };
  const bind = `
    const { writeFileSync, renameSync } = require("node:fs");
    const report = process.argv[1];
    require("node:net").createServer().listen(process.env.TMPDIR + "/socket", () => {
      writeFileSync(report + ".tmp", process.env.TMPDIR);
      renameSync(report + ".tmp", report);
      FINISH
    });`;
  async function until<T>(read: () => Promise<T>) {
    const deadline = Date.now() + 120_000;
    for (;;) {
      try { return await read(); }
      catch (error) { if (Date.now() > deadline) throw error; }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  const directory = (name: string) => until(() => readFile(join(root, name), "utf8"));
  const gone = (path: string) => until(() => assert.rejects(access(path), { code: "ENOENT" }));

  const stop = new AbortController();
  const held = start(bind.replace("FINISH", ""), "held", stop.signal);
  held.catch(() => {});
  t.after(() => stop.abort());
  // Both steps start together, so one waits while the other copies the caches.
  assert.equal(await start(bind.replace("FINISH", "process.exit(7);"), "failed"), 7);
  const live = await directory("held");
  const finished = await directory("failed");
  assert.notEqual(finished, live);
  await assert.rejects(access(dirname(finished)), { code: "ENOENT" });
  await access(join(live, "socket"));

  assert.equal(await start(`
    const assert = require("node:assert/strict");
    const fs = require("node:fs");
    assert.throws(() => fs.writeFileSync("/opt/pnpm-store/probe", ""), { code: "EROFS" });
    fs.writeFileSync(process.env.PNPM_STORE + "/probe", "");
    fs.rmSync(process.env.PNPM_STORE + "/probe");
    assert.ok(fs.readdirSync(process.env.PNPM_STORE).length);
    assert.equal(fs.statSync("/tmp").uid, process.getuid());
    fs.writeFileSync("/tmp/private", "");
    assert.ok(fs.existsSync(process.env.TMPDIR + "/private"));
    const rc = fs.readFileSync(process.env.HOME + "/scratch.bazelrc", "utf8");
    assert.match(rc, /^common --repo_contents_cache=$/m);
    const cache = /^common --repository_cache=(.+)$/m.exec(rc)[1];
    assert.deepEqual(fs.readdirSync(cache), ["content_addressable"]);
    fs.writeFileSync(cache + "/content_addressable/probe", "");
    fs.rmSync(cache + "/content_addressable/probe");
    for (const path of rc.matchAll(/^build --sandbox_\\w+=(.+)$/gm)) fs.writeFileSync(path[1] + "/probe", "");
  `, "caches"), 0, await readFile(join(root, "log"), "utf8"));

  // A killed step cannot clean up after itself, and nothing else may be removed on its behalf.
  stop.abort();
  await assert.rejects(held, { name: "AbortError" });
  await gone(dirname(live));
  await access(other);

  // Storage without sockets is an infrastructure limit, not a failed check.
  const bin = join(root, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "python3"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  await assert.rejects(start("", "unsupported", undefined, { PATH: bin + ":" + process.env.PATH }), /Unconfirmed process exit 126/);
  assert.match(await readFile(join(root, "log"), "utf8"), /Local scratch unavailable/);
});

/** Runs shell scripts as steps with local scratch. The launcher replaces /tmp, so the files they share live elsewhere. */
async function steps(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp("/var/tmp/steps-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const log = await open(join(root, "log"), "wx");
  t.after(() => log.close());
  const scratch = await localScratch(root);
  return {
    root, output: () => readFile(join(root, "log"), "utf8"),
    run(script: string, signal = new AbortController().signal, wrap: string[] = []) {
      const step = scratch({ name: "test", directory: ".", executable: "bash", args: ["-e", "-c", script] });
      const [executable, ...args] = [...wrap, step.executable, ...step.args];
      return execute({ ...step, executable, args }, root, { ...process.env, HOME: root }, signal, log.fd);
    },
  };
}
async function running(command: string) {
  const lines = await Promise.all((await readdir("/proc")).filter(name => /^\d+$/.test(name))
    .map(pid => readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")));
  return lines.filter(line => line === command.replaceAll(" ", "\0") + "\0").length;
}

test("a step's detached processes end with it and cannot delay its result", { timeout: 60_000 }, async t => {
  const s = await steps(t);
  assert.equal(await s.run("true"), 0);
  // The cancellation comes long after the step has passed, but before its child would exit.
  let start = Date.now();
  assert.equal(await s.run("setsid sleep 20.31 & sleep 0.5; exit 0", AbortSignal.timeout(6000)), 0);
  assert.ok(Date.now() - start < 5000);
  assert.equal(await running("sleep 20.31"), 0);

  const stop = new AbortController();
  const held = s.run("setsid sleep 20.32 & sleep 20.33", stop.signal);
  held.catch(() => {});
  while (!await running("sleep 20.32") || !await running("sleep 20.33")) await new Promise(resolve => setTimeout(resolve, 20));
  start = Date.now();
  stop.abort();
  await assert.rejects(held, { name: "AbortError" });
  assert.ok(Date.now() - start < 3000);
  assert.deepEqual([await running("sleep 20.32"), await running("sleep 20.33")], [0, 0]);
});

test("a step keeps its exit status, signals and complete output", { timeout: 60_000 }, async t => {
  const s = await steps(t);
  assert.equal(await s.run("head -c 200000 /dev/zero | tr '\\0' a; head -c 200000 /dev/zero | tr '\\0' b >&2; exit 7"), 7);
  const body = await s.output();
  assert.equal(body.replaceAll("a", ""), "b".repeat(200000));
  assert.equal(body.length, 400000);
  // As PID 1 the step would ignore this signal and report a pass.
  await assert.rejects(s.run("kill -TERM $$; exit 0"), /Unconfirmed process exit 143/);
});

test("waiting for output that never closes is bounded", { timeout: 60_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "sweep-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const log = await open(join(root, "log"), "wx");
  t.after(() => log.close());
  // Without the launcher nothing contains a detached child.
  const run = (script: string, signal: AbortSignal) =>
    execute({ name: "test", directory: ".", executable: "sh", args: ["-c", script] }, root, process.env, signal, log.fd);
  const start = Date.now();
  await Promise.all([
    assert.rejects(run("setsid sleep 20 & sleep 0.1; exit 0", new AbortController().signal), /output stayed open/),
    assert.rejects(run("setsid sleep 20 & sleep 20", AbortSignal.timeout(500)), { name: "TimeoutError" }),
  ]);
  assert.ok(Date.now() - start < 10_000);
});

test("a failure on full local storage is unconfirmed", { timeout: 60_000 }, async t => {
  const s = await steps(t);
  // The shared files stay visible beside a small disk of the launcher's own, which has no room for the image's caches.
  const small = (size: string) => ["unshare", "--mount", "sh", "-c", `mount --bind "$0" /mnt && mount -t tmpfs -o mode=1777,size=${size} tmpfs /var/tmp &&
    mount -t tmpfs tmpfs /opt && mkdir -p /opt/bazel-repo-cache/content_addressable /opt/pnpm-store && mkdir "$0" && mount --bind /mnt "$0" && cd "$0" && exec "$@"`, s.root];
  await assert.rejects(s.run('head -c 32M /dev/zero >"$TMPDIR/data"', undefined, small("8m")), /Unconfirmed process exit 126/);
  assert.match(await s.output(), /Local scratch unavailable: less than 1 GiB/);
  assert.equal(await s.run("exit 0", undefined, small("8m")), 0);
  assert.equal(await s.run("exit 7", undefined, small("1100m")), 7);
  // Bazel deletes a failed action's sandbox, so space can be back before the step exits.
  await assert.rejects(s.run('fallocate -l 200M "$TMPDIR/data"; sleep 2.5; rm "$TMPDIR/data"; exit 7', undefined, small("1100m")),
    /Unconfirmed process exit 126/);
});

test("a failure while the guest kills processes for memory is unconfirmed", { timeout: 60_000 }, async t => {
  const s = await steps(t);
  const counter = join(s.root, "vmstat");
  await writeFile(counter, "pgfault 9\noom_kill 4\n");
  const counted = ["unshare", "--mount", "sh", "-c", 'mount --bind "$0" /proc/vmstat && exec "$@"', counter];
  const kill = `printf 'pgfault 9\\noom_kill 5\\n' >${counter}`;
  assert.equal(await s.run("exit 1", undefined, counted), 1);
  await assert.rejects(s.run(kill + "; exit 1", undefined, counted), /Unconfirmed process exit 126/);
  assert.match(await s.output(), /ran out of memory while the step failed/);
  await writeFile(counter, "oom_kill 4\n");
  assert.equal(await s.run(kill, undefined, counted), 0);
});

test("a scratch cleanup failure is logged and keeps the check's result", { timeout: 60_000 }, async t => {
  const root = await mkdtemp("/var/tmp/cleanup-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const pull = { number: 1, head: "", branch: "", base: "", target: "", draft: false, fork: false };
  for (const exit of [0, 3]) {
    const dir = join(root, String(exit));
    await mkdir(dir);
    let held = "";
    // A mount point cannot be removed.
    const db = { async worktree(work: string, _p: unknown, _merge: string, run: (cwd: string) => Promise<number>) {
      held = join(work, "held");
      await mkdir(held);
      execFileSync("mount", ["-t", "tmpfs", "tmpfs", held]);
      return run(work);
    } } as unknown as Repository;
    try {
      const result = await runCheck(db, pull, "", { name: "clippy", minutes: 1, steps: [
        { name: "Check", directory: ".", executable: "sh", args: ["-c", "exit " + exit] }] }, dir, root, new AbortController().signal);
      assert.deepEqual([result.state, result.exit], [exit ? "failed" : "passed", exit]);
      assert.match(await readFile(join(dir, "log"), "utf8"), /Scratch cleanup failed: .*EBUSY/);
    } finally { execFileSync("umount", [held]); }
  }
});

test("a step uses the remote cache only while it is reachable, and never for test results", { timeout: 300_000 }, async t => {
  const root = await mkdtemp("/var/tmp/scratch-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const log = await open(join(root, "log"), "wx");
  t.after(() => log.close());
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); });
  const address = "grpc://127.0.0.1:" + (server.address() as AddressInfo).port;
  const rc = async (name: string, cache?: RemoteCache) => {
    const home = join(root, name);
    await mkdir(home);
    const step = (await localScratch(home, cache))({ name, directory: ".", executable: "sh", args: ["-c", 'cp "$HOME/scratch.bazelrc" "$HOME/seen"'] });
    assert.equal(await execute(step, root, { ...process.env, HOME: home }, new AbortController().signal, log.fd), 0);
    return readFile(join(home, "seen"), "utf8");
  };
  assert.doesNotMatch(await rc("none"), /remote/);
  const reading = await rc("reading", { address, instance: "main", upload: false });
  assert.ok(reading.includes(`--remote_cache=${address} --remote_instance_name=main `));
  assert.match(reading, /^build --noremote_upload_local_results$/m);
  assert.match(reading, /^test --modify_execution_info=TestRunner=\+no-remote-cache$/m);
  const writing = await rc("writing", { address, instance: "main", upload: true });
  assert.match(writing, /^build --remote_upload_local_results$/m);
  assert.match(writing, /^test --modify_execution_info=TestRunner=\+no-remote-cache$/m);
  await new Promise(resolve => server.close(resolve));
  // The step still runs, without a cache that would make Bazel fail.
  assert.doesNotMatch(await rc("unreachable", { address, instance: "main", upload: false }), /remote/);
  assert.match(await readFile(join(root, "log"), "utf8"), /Remote cache unreachable, building without it/);
});

test("the remote cache setting is optional and reads by default", () => {
  assert.equal(remoteCache({}), null);
  assert.deepEqual(remoteCache({ TRACEDECAY_CI_REMOTE_CACHE: "grpc://cache.example:50051/main" }),
    { address: "grpc://cache.example:50051", instance: "main", upload: false });
  assert.deepEqual(remoteCache({ TRACEDECAY_CI_REMOTE_CACHE: "grpc://cache.example:1", TRACEDECAY_CI_REMOTE_CACHE_UPLOAD: "1" }),
    { address: "grpc://cache.example:1", instance: "", upload: true });
  for (const url of ["cache.example:50051", "http://cache.example:1", "grpc://cache.example", "grpc://a:1/main --remote_executor=grpc://b:1"])
    assert.throws(() => remoteCache({ TRACEDECAY_CI_REMOTE_CACHE: url }), /TRACEDECAY_CI_REMOTE_CACHE must be/);
  assert.throws(() => remoteCache({ TRACEDECAY_CI_REMOTE_CACHE: "grpc://a:1", TRACEDECAY_CI_REMOTE_CACHE_UPLOAD: "yes" }), /must be 1 or unset/);
});

test("a resume ID cannot leave the results directory", async () => {
  await assert.rejects(prior(tmpdir(), ".."), /Invalid resume ID/);
});

test("resume requires evidence for the reported outcome", async () => {
  const { validRecord } = await import("./sweep.ts");
  const record = { state: "passed" as const, identity: "hash", source: "id", attempts: [] };
  const fail = { state: "failed" as const, exit: 1, reason: "", milliseconds: 1 };
  const pass = { ...fail, state: "passed" as const, exit: 0 };
  assert.equal(validRecord(record), false);
  assert.equal(validRecord({ ...record, attempts: [fail, pass] }), true);
  assert.equal(validRecord({ ...record, state: "failed", attempts: [fail] }), false);
  assert.equal(validRecord({ ...record, state: "failed", attempts: [fail, fail] }), true);
  assert.equal(validRecord({ ...record, attempts: [{ ...pass, exit: null }] }), false);
});
