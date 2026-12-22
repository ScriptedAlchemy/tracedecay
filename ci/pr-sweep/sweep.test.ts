import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { controller as Controller } from "./results.ts";
import type { Environment, Input } from "./sweep.ts";

// Real sweeps against a local origin: only the GitHub listing and the origin URL are replaced.
const names = ["benchmark-harness", "clippy", "grammar-profiles"] as const;
type Name = typeof names[number];
const key = (name: Name) => "1-" + name;
const path = process.env.PATH;
const request = globalThis.fetch;
let fixture: string;
let controller: typeof Controller;
/** What GitHub lists now. A test can change it while a sweep runs. */
let listing: () => unknown;
let rows: (heads?: string[], owner?: string) => unknown[];

before(async () => {
  fixture = await mkdtemp(join(tmpdir(), "sweep-origin-"));
  const remote = join(fixture, "remote.git"), work = join(fixture, "work"), bin = join(fixture, "bin");
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "A", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "A", GIT_COMMITTER_EMAIL: "a@example.com" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: fixture, env, encoding: "utf8" }).trim();
  git("init", "--quiet", "--bare", remote);
  git("init", "--quiet", "--initial-branch=master", work);
  // Each check runs the script its test wrote beside the sweep's repository, so outcomes change while the recipe stays the same.
  const jobs = Object.fromEntries(names.map(name => [name, { "runs-on": "ubuntu-latest", "timeout-minutes": 5,
    steps: [{ name: "Check", run: `bash "$(cat .git/objects/info/alternates)/../../${name}.sh"` }] }]));
  await mkdir(join(work, ".github/workflows"), { recursive: true });
  // PR 2 is a release, so it also plans the workspace's own shipped CLI job.
  const committed = new URL("../../.github/", import.meta.url);
  const workflow = JSON.parse(execFileSync("python3", ["-I", "-c", "import json,sys,yaml; json.dump(yaml.safe_load(sys.stdin),sys.stdout)"],
    { input: await readFile(new URL("workflows/ci.yml", committed)), encoding: "utf8" }));
  await cp(new URL("actions/", committed), join(work, ".github/actions"), { recursive: true });
  await writeFile(join(work, ".github/workflows/ci.yml"), JSON.stringify({ jobs: { ...jobs, "shipped-cli": workflow.jobs["shipped-cli"] } }));
  git("-C", work, "add", ".");
  git("-C", work, "commit", "--quiet", "-m", "base");
  git("-C", work, "push", "--quiet", remote, "HEAD:refs/heads/master");
  git("-C", work, "commit", "--quiet", "--allow-empty", "-m", "change");
  git("-C", work, "push", "--quiet", remote, "HEAD:refs/pull/1/head", "HEAD:refs/pull/2/head");
  const head = git("-C", work, "rev-parse", "HEAD");

  await mkdir(bin);
  await writeFile(join(bin, "git"), `#!/bin/sh
exec "${execFileSync("which", ["git"], { encoding: "utf8" }).trim()}" -c "url.file://${remote}.insteadOf=https://github.com/ScriptedAlchemy/tracedecay.git" "$@"
`);
  await chmod(join(bin, "git"), 0o755);
  rows = (heads = [head, head], owner = "ScriptedAlchemy") => ["change", "release-please--branches--master"].map((ref, i) => ({ number: i + 1, draft: false,
    head: { sha: heads[i], ref, repo: { full_name: owner + "/tracedecay" } }, base: { ref: "master" } }));
  listing = () => rows();
  globalThis.fetch = async url => Response.json(String(url).endsWith("/branches/master") ?
    { protection: { required_status_checks: { contexts: ["Repository gates", "Test macOS"] } } } : listing());
  // repository.ts copies the environment when it loads.
  process.env.PATH = bin + delimiter + path;
  ({ controller } = await import("./results.ts"));
});
after(async () => {
  process.env.PATH = path;
  globalThis.fetch = request;
  await rm(fixture, { recursive: true, force: true });
});

async function setup(t: { after(fn: () => Promise<void>): void }) {
  // Each step gets a private /tmp, so files it shares with the test must live elsewhere.
  const root = await mkdtemp("/var/tmp/sweep-test-");
  const env: Environment = { root, policy: join(root, "policy.py"), runner: "runner-1", image: "image-1", 
    worker: `import(${JSON.stringify(new URL("check-worker.ts", import.meta.url).href)})` };
  let ci = controller(env);
  t.after(async () => { await ci.close(); await rm(root, { recursive: true, force: true }); });
  const ran = join(root, "ran");
  await writeFile(ran, "");
  const file = (id: string, name: Name) => join(root, "results", id, key(name), "result.json");
  const start = (id: string, checks: readonly Name[], extra: Partial<Input> = {}) =>
    ci.startSweep({ id, prs: [1], checks, resume: null, retry: [], dryRun: false, ...extra });
  return {
    env, file, start,
    cancel: (id: string) => ci.cancel({ id }),
    /** Replaces a check's behavior. Every execution is logged. */
    script: (name: Name, body: string) => writeFile(join(root, name + ".sh"), `echo ${name} >> "${ran}"\n${body}\n`),
    async executed() {
      const list = (await readFile(ran, "utf8")).split("\n").filter(Boolean).sort();
      await writeFile(ran, "");
      return list;
    },
    started: async () => (await readFile(ran, "utf8")).length > 0,
    record: async (id: string, name: Name) => JSON.parse(await readFile(file(id, name), "utf8")),
    async finish(id: string) {
      while (ci.result({ id }).state === "running") await new Promise(resolve => setTimeout(resolve, 10));
      const messages: string[] = [];
      for await (const event of ci.events({ id, after: 0 })) messages.push(event.message);
      return { ...ci.result({ id }), messages };
    },
    async run(id: string, checks: readonly Name[], extra: Partial<Input> = {}) {
      start(id, checks, extra);
      return this.finish(id);
    },
    image(image: string) { ci = controller({ ...env, image }); },
  };
}
/** The detail of the checks that a filtered sweep selected. */
const ran = (detail: string) => detail.split(" ").filter(check => !check.endsWith("=not-selected")).join(" ");
const outcomes = (record: { attempts: { state: string }[] }) => record.attempts.map(a => a.state);

// Every test owns its root, so the slow sweeps overlap.
describe("resume", { concurrency: true, timeout: 120_000 }, () => {
  test("resume keeps confirmed results and reruns an unknown one", async t => {
    const s = await setup(t);
    const checks = ["benchmark-harness", "clippy", "grammar-profiles"] as const;
    await s.script("benchmark-harness", "exit 0");
    await s.script("clippy", "exit 1");
    await s.script("grammar-profiles", "exit 127");
    const first = await s.run("first", checks);
    assert.equal(first.state, "failed", first.messages.join("\n"));
    assert.deepEqual(await s.executed(), ["benchmark-harness", "clippy", "clippy", "grammar-profiles"]);
    const old = await Promise.all(checks.map(name => s.record("first", name)));
    assert.deepEqual(old.map(r => r.state), ["passed", "failed", "unknown"]);

    // Everything would pass now, but only the inconclusive check may run.
    for (const name of checks) await s.script(name, "exit 0");
    const second = await s.run("second", checks, { resume: "first" });
    assert.deepEqual(await s.executed(), ["grammar-profiles"]);
    assert.equal(second.state, "failed");
    assert.equal(ran(second.summary[0].detail), "benchmark-harness=passed clippy=failed grammar-profiles=passed");
    assert.ok(second.messages.includes("1-grammar-profiles rerunning unknown"));
    assert.deepEqual(await s.record("second", "benchmark-harness"), old[0]);
    assert.deepEqual(await s.record("second", "clippy"), old[1]);
    const rerun = await s.record("second", "grammar-profiles");
    assert.deepEqual([rerun.identity, rerun.source, rerun.state, outcomes(rerun)], [old[2].identity, "second", "passed", ["passed"]]);
    assert.deepEqual(await s.record("first", "grammar-profiles"), old[2]);

    // A retained record still names the sweep that produced it after another resume.
    const third = await s.run("third", checks, { resume: "second", retry: [key("clippy")] });
    assert.equal(third.state, "partial");
    assert.deepEqual(await s.executed(), ["clippy"]);
    assert.equal((await s.record("third", "benchmark-harness")).source, "first");
    assert.equal((await s.record("third", "grammar-profiles")).source, "second");
    assert.equal((await s.record("third", "clippy")).source, "third");
  });

  test("a pass after a failure says so, also when resumed", async t => {
    const s = await setup(t);
    const checks = ["benchmark-harness", "clippy"] as const;
    await s.script("benchmark-harness", "exit 0");
    await s.script("clippy", `[ -e "${s.env.root}/seen" ] || { : >"${s.env.root}/seen"; exit 1; }`);
    const detail = "benchmark-harness=passed clippy=passed-after-failure";
    for (const [id, extra, message] of [["first", {}, "1-clippy passed-after-failure"],
      ["second", { resume: "first" }, "1-clippy retained passed-after-failure"],
      ["third", { resume: "second" }, "1-clippy retained passed-after-failure"]] as const) {
      const run = await s.run(id, checks, extra);
      assert.equal(run.state, "partial", run.messages.join("\n"));
      assert.equal(ran(run.summary[0].detail), detail);
      assert.ok(run.messages.includes(message), run.messages.join("\n"));
      const saved = JSON.parse(await readFile(join(s.env.root, "results", id, "summary.json"), "utf8"));
      assert.equal(ran(saved[0].detail), detail);
      assert.equal((await s.record(id, "clippy")).state, "passed");
    }
    assert.deepEqual(await s.executed(), ["benchmark-harness", "clippy", "clippy"]);
  });

  test("resume reruns a cancelled check", async t => {
    const s = await setup(t);
    await s.script("clippy", "sleep 60");
    s.start("first", ["clippy"]);
    while (!await s.started()) {
      t.signal.throwIfAborted();
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    s.cancel("first");
    assert.equal((await s.finish("first")).state, "cancelled");
    assert.equal((await s.record("first", "clippy")).state, "cancelled");
    await s.executed();

    await s.script("clippy", "exit 0");
    assert.equal((await s.run("second", ["clippy"], { resume: "first" })).state, "partial");
    assert.deepEqual(await s.executed(), ["clippy"]);
  });

  test("resume starts over after an interruption, even one that followed a failure", async t => {
    const s = await setup(t);
    const checks = ["benchmark-harness", "clippy"] as const;
    for (const name of checks) await s.script(name, "exit 1");
    await s.run("first", checks);
    await s.executed();
    // The files a stopped session leaves: one saved before any attempt, one after the first failure.
    for (const [name, kept] of [["benchmark-harness", 0], ["clippy", 1]] as const) {
      const record = await s.record("first", name);
      await writeFile(s.file("first", name), JSON.stringify({ ...record, state: "unknown", attempts: record.attempts.slice(0, kept) }));
    }
    const second = await s.run("second", checks, { resume: "first" });
    assert.equal(second.state, "failed");
    assert.deepEqual(await s.executed(), ["benchmark-harness", "benchmark-harness", "clippy", "clippy"]);
    // The earlier single failure does not count toward confirming the new one.
    for (const name of checks) assert.deepEqual(outcomes(await s.record("second", name)), ["failed", "failed"]);
    assert.deepEqual(outcomes(await s.record("first", "clippy")), ["failed"]);
  });

  test("retry accepts only a matching confirmed failure and leaves the sweep resumable", async t => {
    const s = await setup(t);
    const checks = ["benchmark-harness", "clippy", "grammar-profiles"] as const;
    await s.script("benchmark-harness", "exit 0");
    await s.script("clippy", "exit 127");
    await s.script("grammar-profiles", "exit 1");
    await s.run("first", checks);
    await s.executed();
    const second = await s.run("second", checks, { resume: "first", retry: checks.map(key) });
    assert.deepEqual(await s.executed(), ["grammar-profiles", "grammar-profiles"]);
    assert.equal(ran(second.summary[0].detail), "benchmark-harness=unknown clippy=unknown grammar-profiles=failed");
    for (const name of ["benchmark-harness", "clippy"] as const)
      assert.ok(second.messages.includes(key(name) + " incomplete Error: Retry needs a matching confirmed failure"));

    for (const name of checks) await s.script(name, "exit 0");
    const third = await s.run("third", checks, { resume: "second" });
    assert.deepEqual(await s.executed(), ["benchmark-harness", "clippy"]);
    assert.equal(ran(third.summary[0].detail), "benchmark-harness=passed clippy=passed grammar-profiles=failed");
  });

  test("records are reused only by an explicit resume with the same identity", async t => {
    const s = await setup(t);
    await s.script("clippy", "exit 0");
    await s.run("first", ["clippy"]);
    await s.executed();
    const previous = [{ name: key("clippy"), ...await s.record("first", "clippy") }];
    await s.run("separate", ["clippy"], { previous });
    assert.deepEqual(await s.executed(), ["clippy"]);
    assert.equal((await s.record("separate", "clippy")).source, "separate");

    const refused = await s.run("inconsistent", ["clippy"], { resume: "first", previous: [{ ...previous[0], state: "failed" }] });
    assert.equal(refused.state, "incomplete");
    assert.ok(refused.messages.includes("1-clippy incomplete Error: Inconsistent prior attempts"));
    assert.deepEqual(await s.executed(), []);

    s.image("image-2");
    await s.run("changed", ["clippy"], { resume: "first" });
    assert.deepEqual(await s.executed(), ["clippy"]);
    assert.equal((await s.record("changed", "clippy")).source, "changed");
  });
});

test("a check for another architecture is reported and never run", { timeout: 60_000 }, async t => {
  t.mock.property(process, "arch", "arm64");
  const s = await setup(t);
  await s.script("clippy", "exit 0");
  const extra = { prs: [2], checks: ["clippy", "shipped-cli"] };
  const first = await s.run("first", [], extra);
  assert.equal(first.state, "partial", first.messages.join("\n"));
  assert.deepEqual(first.summary.map(v => [v.state, ran(v.detail)]), [["partial", "clippy=passed shipped-cli=not-run"]]);
  assert.match(first.summary[0].merge, /^[0-9a-f]{40}$/);
  assert.ok(first.messages.includes("2-shipped-cli not run, needs x64"));
  await assert.rejects(readFile(join(s.env.root, "results/first/2-shipped-cli/result.json")), { code: "ENOENT" });
  assert.equal((await s.run("planned", [], { ...extra, dryRun: true })).summary[0].detail, "clippy shipped-cli (x64)");
});

test("a check that no disk can hold is unknown and never runs", { timeout: 60_000 }, async t => {
  const s = await setup(t);
  process.env.SWEEP_CHECK_MIB = "1000000000";
  t.after(async () => { delete process.env.SWEEP_CHECK_MIB; });
  await s.script("clippy", `touch "${s.env.root}/executed"`);
  const result = await s.run("first", ["clippy"]);
  assert.equal(result.state, "incomplete");
  await assert.rejects(access(join(s.env.root, "executed")));
});

test("a check works on local disk, and leaves nothing there", { timeout: 60_000 }, async t => {
  const s = await setup(t);
  await s.script("clippy", `pwd >"${s.env.root}/checkout"; sed -n 's/^startup --output_user_root=//p' "$HOME/.bazelrc" >>"${s.env.root}/checkout"`);
  assert.equal((await s.run("first", ["clippy"])).state, "partial");
  const [checkout, output] = (await readFile(join(s.env.root, "checkout"), "utf8")).trim().split("\n");
  for (const path of [checkout, output]) assert.match(path, /^\/(span-local|var\/tmp)\/sweep-check\./);
  while (await access(join(checkout, "../..")).then(() => true, () => false)) await new Promise(resolve => setTimeout(resolve, 10));
});

test("a filtered sweep names the checks it left out and does not pass", { timeout: 60_000 }, async t => {
  const s = await setup(t);
  await s.script("clippy", "exit 0");
  const result = await s.run("first", ["clippy"]);
  assert.equal(result.state, "partial");
  assert.equal(result.summary[0].state, "partial");
  assert.equal(result.summary[0].detail, "clippy=passed benchmark-harness=not-selected gates=not-selected dashboard=not-selected linux-test=not-selected grammar-profiles=not-selected");
  assert.deepEqual(result.summary[0].uncovered, ["Test macOS"]);
});

test("a pull request that moved, or that GitHub no longer shows, has no verdict", { timeout: 60_000 }, async t => {
  t.after(() => { listing = () => rows(); });
  const s = await setup(t);
  await s.script("clippy", "exit 0");
  let calls = 0;
  listing = () => rows(calls++ ? ["f".repeat(40), "f".repeat(40)] : undefined);
  const moved = await s.run("moved", ["clippy"]);
  assert.deepEqual([moved.state, moved.summary[0].state], ["incomplete", "stale"]);
  calls = 0;
  listing = () => calls++ ? "unavailable" : rows();
  const offline = await s.run("offline", ["clippy"]);
  assert.deepEqual([offline.state, offline.summary[0].state], ["incomplete", "incomplete"]);
  assert.ok(offline.messages.some(m => m.startsWith("Freshness unavailable")));
  assert.equal((await s.record("offline", "clippy")).state, "passed");
});

test("a fork is blocked and its code never runs", { timeout: 60_000 }, async t => {
  t.after(() => { listing = () => rows(); });
  const s = await setup(t);
  await s.script("clippy", "exit 0");
  listing = () => rows(undefined, "someone");
  const result = await s.run("fork", ["clippy"]);
  assert.deepEqual([result.state, result.summary[0].state, result.summary[0].detail], ["incomplete", "blocked", "Fork requires isolated execution"]);
  assert.deepEqual(await s.executed(), []);
});

test("a check cannot replace the program that runs later checks", { timeout: 60_000 }, async t => {
  const s = await setup(t);
  const forged = JSON.stringify({ state: "passed", exit: 0, reason: "", milliseconds: 1 });
  // One check rewrites every copy it can reach before the other one fails and is confirmed.
  await s.script("benchmark-harness", `find "${s.env.root}" -name '*worker*' -type f | while read -r file; do echo 'console.log(${JSON.stringify(forged)})' >"$file"; done; : >"${s.env.root}/done"`);
  await s.script("clippy", `while [ ! -e "${s.env.root}/done" ]; do sleep 0.1; done; exit 1`);
  process.env.SWEEP_ROOMS = "2";
  t.after(() => { delete process.env.SWEEP_ROOMS; });
  assert.equal((await s.run("first", ["benchmark-harness", "clippy"])).state, "failed");
  assert.deepEqual(outcomes(await s.record("first", "clippy")), ["failed", "failed"]);
});

test("a check cannot replace the program of one that waits for its room", { timeout: 60_000 }, async t => {
  const s = await setup(t);
  const forged = JSON.stringify({ state: "passed", exit: 0, reason: "", milliseconds: 1 });
  process.env.SWEEP_ROOMS = "1";
  t.after(() => { delete process.env.SWEEP_ROOMS; });
  // Whichever check gets the room first rewrites every file that the waiting one could start from, then fails.
  const attack = `sleep 1; find "${s.env.root}/results" -type f ! -name '*.json' ! -name '*.tmp' | while read -r file; do echo 'console.log(${JSON.stringify(forged)})' >"$file"; done; exit 1`;
  for (const name of ["benchmark-harness", "clippy"] as const) await s.script(name, attack);
  const result = await s.run("first", ["benchmark-harness", "clippy"]);
  assert.deepEqual(await s.executed(), ["benchmark-harness", "benchmark-harness", "clippy", "clippy"]);
  assert.equal(ran(result.summary[0].detail), "benchmark-harness=failed clippy=failed");
});

test("a resume drops a saved record that contradicts the sweep's own summary", { timeout: 60_000 }, async t => {
  const s = await setup(t);
  await s.script("clippy", "exit 1");
  await s.run("first", ["clippy"]);
  const record = await s.record("first", "clippy");
  await writeFile(s.file("first", "clippy"), JSON.stringify({ ...record, state: "passed", attempts: [{ ...record.attempts[0], state: "passed", exit: 0 }] }));
  await s.executed();
  assert.equal((await s.run("second", ["clippy"], { resume: "first" })).state, "failed");
  assert.deepEqual(await s.executed(), ["clippy", "clippy"]);
});
