import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { collect, evidence, prior } from "./evidence.ts";
import { execute } from "./run-check.ts";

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

test("evidence transfers bounded binary logs and ignores unrelated files", async t => {
  const root = await mkdtemp(join(tmpdir(), "evidence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = join(root, "input");
  const check = "12-gates";
  const out = join(root, "output");
  await mkdir(join(input, check, "1"), { recursive: true });
  const log = Buffer.alloc(65539, 255);
  await writeFile(join(input, check, "1/log"), log);
  await writeFile(join(input, "plan.json"), "{}");
  await writeFile(join(input, "unrelated"), "private");
  await writeFile(join(input, check, "result.json"), '{"state":"unknown"}');
  await collect(out, evidence(input));
  assert.deepEqual(await readFile(join(out, check, "1/log")), log);
  await assert.rejects(readFile(join(out, "unrelated")), { code: "ENOENT" });
  assert.deepEqual(await prior(root, "output"), [{ name: check, state: "unknown" }]);
  await assert.rejects(prior(root, ".."));
  await assert.rejects(collect(out, (async function* () { yield { path: "../log", data: "" }; })()));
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
