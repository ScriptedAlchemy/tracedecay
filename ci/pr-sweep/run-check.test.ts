import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { prior } from "./evidence.ts";
import { execute, localScratch } from "./run-check.ts";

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
