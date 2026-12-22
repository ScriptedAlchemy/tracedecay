import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { placeCheck } from "./place-check.ts";
import type { CheckJob } from "./place-check.ts";
import { execute, localScratch } from "./run-check.ts";

async function job(t: TestContext, source: string) {
  const root = await mkdtemp("/var/tmp/place-test-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const worker = join(root, "worker.mjs");
  await writeFile(worker, source);
  const pull = { number: 1, head: "h", branch: "b", base: "master", target: "t", draft: false, fork: false };
  return { root, worker, job: { root, pull, merge: "m", recipe: { name: "gates", minutes: 1, steps: [] }, dir: root } satisfies CheckJob };
}
const never = new AbortController().signal;

test("Span places the check, and its own processes stay beside it", async t => {
  const s = await job(t, `
    const { recipe } = JSON.parse(process.argv[2]);
    console.log(JSON.stringify({ state: "passed", exit: 0, milliseconds: 1, reason: [recipe.name, process.env.FABRIC_SPAN, process.env.FABRIC_SPAN_COST].join() }));`);
  assert.equal((await placeCheck(s.worker, s.job, never)).reason, "gates,local,");
});

test("each check has its own CPUs and disk, and waits while its member is full", { timeout: 60_000 }, async t => {
  const s = await job(t, `
    const { writeFileSync, existsSync } = await import("node:fs");
    const [, , input, scratch] = process.argv, { merge, root } = JSON.parse(input);
    writeFileSync(root + "/" + merge, "");
    while (!existsSync(root + "/finish")) await new Promise(resolve => setTimeout(resolve, 10));
    if (merge === "killed") process.kill(process.pid, "SIGKILL");
    const cpus = /^Cpus_allowed_list:\\s*(.*)$/m.exec((await import("node:fs")).readFileSync("/proc/self/status", "utf8"))[1];
    console.log(JSON.stringify({ state: "passed", exit: 0, milliseconds: 1, reason: scratch + " " + cpus }));`);
  process.env.SWEEP_ROOMS = "2";
  process.env.SWEEP_CHECK_MIB = "1";
  t.after(() => { delete process.env.SWEEP_ROOMS; delete process.env.SWEEP_CHECK_MIB; });
  const names = ["killed", "second", "third"], running = [];
  for (const merge of names) {
    await mkdir(join(s.root, "dir-" + merge));
    running.push(placeCheck(s.worker, { ...s.job, merge, dir: join(s.root, "dir-" + merge) }, never));
    if (merge !== "third") while (!(await readdir(s.root)).includes(merge)) await new Promise(resolve => setTimeout(resolve, 10));
  }
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.ok(!(await readdir(s.root)).includes("third"));
  await writeFile(join(s.root, "finish"), "");
  const [killed, second, third] = await Promise.all(running);
  assert.equal(killed.state, "unknown");
  const [scratch, cpus] = second.reason.split(" "), half = Math.floor(availableParallelism() / 2);
  assert.match(scratch, /^\/var\/tmp\/sweep-check\./);
  assert.equal(cpus, half === 1 ? "1" : `${half}-${2 * half - 1}`);
  assert.equal(third.state, "passed");
  // Even a killed check gives its files back.
  while ((await readdir("/var/tmp")).some(name => name.startsWith("sweep-check."))) await new Promise(resolve => setTimeout(resolve, 10));
  process.env.SWEEP_CHECK_MIB = "1000000000";
  const refused = await placeCheck(s.worker, s.job, never);
  assert.deepEqual([refused.state, /disk has \d+ MiB/.test(refused.reason)], ["unknown", true]);
});

test("a check process without a result is unknown, never passed", async t => {
  for (const source of ["", "process.exit(0)", 'console.log("{")', 'console.error("broke"); process.kill(process.pid, "SIGKILL")']) {
    const s = await job(t, source);
    const attempt = await placeCheck(s.worker, s.job, never);
    assert.deepEqual([attempt.state, attempt.exit], ["unknown", null], source);
    assert.match(attempt.reason, /ended without a result/);
  }
});

test("cancelling lets the check report, and ends one that does not", async t => {
  const ready = '(await import("node:fs")).writeFileSync("ready", "");';
  const cancelled = JSON.stringify({ state: "cancelled", exit: null, milliseconds: 1, reason: "saved" });
  for (const [handler, reason] of [[`console.log('${cancelled}'); process.exit()`, /^saved$/], ["", /SIGKILL/]] as const) {
    const s = await job(t, `process.on("SIGTERM", () => { ${handler} }); setInterval(() => {}, 1000); ${ready}`);
    const stop = new AbortController();
    const attempt = placeCheck(s.worker, s.job, stop.signal, false, 200);
    while (!(await readdir(s.root)).includes("ready")) await new Promise(resolve => setTimeout(resolve, 10));
    stop.abort();
    assert.equal((await attempt).state, "cancelled");
    assert.match((await attempt).reason, reason);
  }
  const s = await job(t, "");
  assert.equal((await placeCheck(s.worker, s.job, AbortSignal.abort())).state, "cancelled");
});

test("a step that lands on another member stops with a clear error", async t => {
  const { root } = await job(t, "");
  const log = await open(join(root, "log"), "wx");
  t.after(() => log.close());
  const step = (await localScratch(root))({ name: "step", directory: ".", executable: "true", args: [] });
  const run = (member: string) => execute(step, root, { ...process.env, HOME: root, SWEEP_MEMBER: member }, never, log.fd);
  assert.equal(await run((await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim()), 0);
  await assert.rejects(run("another-member"), /Unconfirmed process exit 126/);
  assert.match(await readFile(join(root, "log"), "utf8"), /left the member that runs its check/);
});
