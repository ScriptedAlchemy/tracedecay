import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Pull } from "./repository.ts";
import { execute } from "./run-check.ts";
import { checks, plan, select } from "./workflow.ts";
import type { Recipe } from "./workflow.ts";

const files = [".github/workflows/ci.yml", ...["build-standalone", "package-dashboard", "package-release", "setup-pnpm"]
  .map(name => ".github/actions/" + name + "/action.yml")];
const committed: Record<string, any> = Object.fromEntries(files.map(file => [file, JSON.parse(execFileSync("python3", ["-I", "-c",
  "import json,sys,yaml; json.dump(yaml.safe_load(sys.stdin),sys.stdout)"],
  { input: readFileSync(new URL("../../" + file, import.meta.url)), encoding: "utf8" }))]));

type Tree = Record<string, any>;
function source(change: (tree: Tree) => void = () => {}) {
  const tree: Tree = structuredClone(committed);
  change(tree);
  // JSON is YAML, so the adapter reads the edited tree through its normal parser.
  return async (file: string) => {
    if (!(file in tree)) throw Error("Unexpected read " + file);
    return JSON.stringify(tree[file]);
  };
}
const jobs = (tree: Tree) => tree[".github/workflows/ci.yml"].jobs;
const action = (tree: Tree, name: string) => tree[".github/actions/" + name + "/action.yml"].runs.steps;
const step = (steps: any[], name: string) => {
  const found = steps.find(s => s.name === name);
  assert.ok(found, "missing step " + name);
  return found;
};

const pull = (fields: Partial<Pull> = {}): Pull =>
  ({ number: 7, head: "a".repeat(40), branch: "feature", base: "master", target: "b".repeat(40), draft: false, fork: false, ...fields });
const release = pull({ branch: "release-please--branches--master" });
const full = { bazel: true, grammar: true };
const narrow = { bazel: false, grammar: false };
const byName = (recipes: Recipe[]) => Object.fromEntries(recipes.map(r => [r.name, r]));

describe("what a plan leaves out", () => {
  it("names the checks that apply but were not selected", async () => {
    const { recipes, unselected } = await plan(pull(), narrow, source(), ["gates", "clippy"]);
    assert.deepEqual([recipes.map(r => r.name), unselected], [["gates"], ["benchmark-harness"]]);
  });
  it("names the steps whose failure GitHub ignores", async () => {
    const { recipes } = await plan(pull(), narrow, source(tree => { jobs(tree).gates.steps.push({ name: "Try it", run: "false", "continue-on-error": true }); }), checks);
    const { gates, "benchmark-harness": bench } = byName(recipes);
    assert.ok(gates.advisory?.includes("Try it"));
    assert.ok(!gates.steps.some(s => s.name === "Try it"));
    assert.equal(bench.advisory, undefined);
    await assert.rejects(plan(pull(), full, source(tree => { action(tree, "setup-pnpm").push({ run: "false", "continue-on-error": true }); }), ["gates"]),
      /Unsupported continue-on-error in setup-pnpm/);
  });
});

describe("select", () => {
  const all = { "grammar-profiles": {} };
  it("runs only the unconditional checks when the change cannot reach Bazel", () => {
    assert.deepEqual(select(pull(), narrow, all, checks), ["benchmark-harness", "gates"]);
  });
  it("adds the Bazel checks when the trusted scope reaches Bazel", () => {
    assert.deepEqual(select(pull(), { bazel: true, grammar: false }, all, checks),
      ["benchmark-harness", "gates", "dashboard", "linux-test", "clippy"]);
  });
  it("runs the Bazel checks for drafts whatever the scope", () => {
    assert.deepEqual(select(pull({ draft: true }), narrow, all, checks),
      ["benchmark-harness", "gates", "dashboard", "linux-test", "clippy"]);
  });
  it("adds grammar profiles only when the scope reaches them and the job exists", () => {
    assert.ok(select(pull(), { bazel: false, grammar: true }, all, checks).includes("grammar-profiles"));
    assert.ok(!select(pull(), { bazel: false, grammar: true }, {}, checks).includes("grammar-profiles"));
    assert.ok(!select(pull(), narrow, all, checks).includes("grammar-profiles"));
  });
  it("builds the shipped CLI only for ready release-please branches", () => {
    assert.ok(select(release, narrow, {}, checks).includes("shipped-cli"));
    assert.ok(select(pull({ branch: "Release-Please--x" }), narrow, {}, checks).includes("shipped-cli"));
    assert.ok(!select({ ...release, draft: true }, narrow, {}, checks).includes("shipped-cli"));
    assert.ok(!select(pull({ branch: "fix/release-please--x" }), narrow, {}, checks).includes("shipped-cli"));
  });
  it("keeps only the requested checks", () => {
    assert.deepEqual(select(release, full, all, ["clippy", "shipped-cli"]), ["clippy", "shipped-cli"]);
    assert.deepEqual(select(pull(), narrow, all, ["clippy"]), []);
  });
});

describe("plan against the workspace workflow", () => {
  it("plans every applicable check with the job timeout", async () => {
    const recipes = (await plan(release, full, source(), checks)).recipes;
    const expected = checks.filter(c => c !== "grammar-profiles" || jobs(committed)[c]);
    assert.deepEqual(recipes.map(r => r.name), expected);
    for (const r of recipes) assert.equal(r.minutes, jobs(committed)[r.name]["timeout-minutes"]);
    assert.deepEqual(recipes.filter(r => r.arch).map(r => [r.name, r.arch]), [["shipped-cli", "x64"]]);
  });

  it("skips a missing grammar job and reads nothing for unselected checks", async () => {
    const read = source(tree => { delete jobs(tree)["grammar-profiles"]; });
    assert.deepEqual((await plan(pull(), full, read, ["grammar-profiles", "gates"])).recipes.map(r => r.name), ["gates"]);
    const reads: string[] = [];
    (await plan(pull(), full, async file => { reads.push(file); return source()(file); }, ["benchmark-harness"])).recipes;
    assert.deepEqual(reads, [".github/workflows/ci.yml"]);
  });

  it("drops setup, cache, upload and advisory steps but keeps every required command", async () => {
    const { gates, dashboard } = byName((await plan(pull(), full, source(), checks)).recipes);
    const names = gates.steps.map(s => s.name);
    assert.equal(names[0], "Install workspace");
    assert.deepEqual(gates.steps[0], { name: "Install workspace", directory: ".", executable: "bash",
      args: ["--noprofile", "--norc", "-eo", "pipefail", "-c", "pnpm install --frozen-lockfile --store-dir=\"$PNPM_STORE\""] });
    for (const s of jobs(committed).gates.steps.filter((s: any) => s.run && !s["continue-on-error"]))
      assert.ok(names.includes(s.name), "dropped " + s.name);
    assert.ok(!names.includes("Report final build disk usage"));
    assert.ok(!dashboard.steps.some(s => /Upload|Save/.test(s.name)));
  });

  it("runs every command with GitHub's bash flags", async () => {
    const { gates, "linux-test": linux, "benchmark-harness": bench } = byName((await plan(pull(), full, source(), checks)).recipes);
    const lint = gates.steps.find(s => s.name === "Validate commit messages")!;
    assert.deepEqual([lint.executable, lint.args], ["bash", ["-e", "-c", "scripts/lint-ci-commits.sh"]]);
    assert.deepEqual(bench.steps.map(s => [s.directory, s.executable, s.args.slice(0, 2)]),
      [["benchmark_data/runtime", "bash", ["-e", "-c"]]]);
    assert.equal(linux.steps.length, 1);
    assert.deepEqual(linux.steps[0].args.slice(0, 5), ["--noprofile", "--norc", "-eo", "pipefail", "-c"]);
    assert.match(linux.steps[0].args[5], /\$SHARD/);
  });

  it("puts the hermetic cargo tools on PATH only for the storage boundary check", async () => {
    const { gates } = byName((await plan(pull(), full, source(), checks)).recipes);
    assert.deepEqual(gates.steps.filter(s => s.prepare).map(s => [s.args.at(-1), s.prepare]),
      [["python3 scripts/check-rusqlite-storage-boundary.py", "cargo"]]);
  });

  it("reads the dashboard tag from the earlier version step before packaging", async () => {
    const { dashboard } = byName((await plan(pull(), full, source(), checks)).recipes);
    const version = dashboard.steps.findIndex(s => s.name === "Read the dashboard package version");
    const pack = dashboard.steps.findIndex(s => s.prepare === "dashboard");
    assert.ok(version >= 0 && version < pack);
    assert.match(dashboard.steps[version].args.at(-1)!, /tag=v\$\(cat version.txt\).*GITHUB_OUTPUT/);
    assert.equal(dashboard.steps.filter(s => s.prepare).length, 1);
    assert.ok(!dashboard.steps.some(s => s.args.some(a => a.includes("pip install"))), "image already provides PyYAML");
  });

  it("packages exactly the standalone tarball that was tested offline", async () => {
    const { "shipped-cli": shipped } = byName((await plan(release, full, source(), ["shipped-cli"])).recipes);
    assert.deepEqual(shipped.steps.map(s => [s.name, s.prepare]), [
      ["Install workspace", undefined],
      ["Build and pack the standalone CLI", undefined],
      ["Install and exercise the exact packages offline", "exercise"],
      ["Read immutable packaging inputs", undefined],
      ["Package, verify and exercise the standalone release", "package"],
    ]);
    const [, pack, exercise, metadata, packaging] = shipped.steps;
    assert.match(pack.args.at(-1)!, /path=.*>> "\$GITHUB_OUTPUT"/);
    assert.match(pack.args.at(-1)!, /npm pack --ignore-scripts --offline/);
    assert.deepEqual([exercise.executable, exercise.args.at(-1)], ["bash", "node --test --test-concurrency=1 plugin/t3/test/standalonePackage.test.mjs plugin/t3/test/npmPackages.test.mjs"]);
    assert.match(metadata.args.at(-1)!, /tag=v.*\n.*epoch=/);
    assert.match(packaging.args.at(-1)!, /--package "\$PACKAGE"/);
  });
});

describe("execute planned commands", () => {
  const cases: [string, string, string | undefined, number, string][] = [
    ["applies an inline assignment to the command", "CI=assigned printenv CI", undefined, 0, "assigned\n"],
    ["finds the program after an inline assignment", "CI=true node --version", undefined, 0, process.version + "\n"],
    ["runs a shell builtin", "exit 3", undefined, 3, ""],
    ["stops at the first failing command", "false\necho late", undefined, 1, ""],
    ["ignores an earlier pipeline failure without an explicit shell", "false | true", undefined, 0, ""],
    ["fails an earlier pipeline failure under explicit bash", "false | true", "bash", 1, ""],
  ];
  for (const [what, run, shell, exit, output] of cases) {
    it(what, async () => {
      const read = source(tree => { jobs(tree).clippy.steps = [{ name: "Probe", run, ...(shell && { shell }) }]; });
      const [{ steps }] = (await plan(pull(), full, read, ["clippy"])).recipes;
      const directory = await mkdtemp(join(tmpdir(), "workflow-"));
      try {
        const file = join(directory, "log");
        const log = await open(file, "wx");
        try {
          assert.equal(await execute(steps[0], directory, { PATH: process.env.PATH, CI: "inherited" }, new AbortController().signal, log.fd), exit);
        } finally { await log.close(); }
        assert.equal(await readFile(file, "utf8"), output);
      } finally { await rm(directory, { recursive: true, force: true }); }
    });
  }
});

describe("standalone package installs", () => {
  it("never compete for the runner", async () => {
    const [{ steps }] = (await plan(release, full, source(), ["shipped-cli"])).recipes;
    const directory = await mkdtemp(join(tmpdir(), "workflow-"));
    try {
      const tests = join(directory, "plugin/t3/test");
      await mkdir(tests, { recursive: true });
      // Each file waits for the other, so files that may run together always do.
      for (const [name, other] of [["standalonePackage", "npmPackages"], ["npmPackages", "standalonePackage"]])
        await writeFile(join(tests, name + ".test.mjs"), `
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
test("install", async () => {
  writeFileSync("${name}.running", "");
  for (let i = 0; i < 40 && !existsSync("${other}.running"); i++) await setTimeout(50);
  if (existsSync("${other}.running")) writeFileSync("together", "");
  await setTimeout(200);
  rmSync("${name}.running");
  writeFileSync("${name}.done", "");
});
`);
      const log = await open(join(directory, "log"), "wx");
      try {
        const exercise = steps.find(s => s.prepare === "exercise")!;
        // NODE_TEST_CONTEXT is left out, so the nested test run is a normal one.
        assert.equal(await execute(exercise, directory, { PATH: process.env.PATH }, new AbortController().signal, log.fd), 0);
      } finally { await log.close(); }
      const left = await readdir(directory);
      assert.ok(left.includes("standalonePackage.done") && left.includes("npmPackages.done"));
      assert.ok(!left.includes("together"), "Two package installs ran at the same time");
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});

describe("plan conservatively", () => {
  it("skips steps that GitHub would skip for a Linux pull request", async () => {
    const read = source(tree => {
      action(tree, "build-standalone").push(
        { name: "Windows only", if: "runner.os == 'Windows'", shell: "bash", run: "exit 1" },
        { name: "macOS only", if: "runner.os == 'macOS'", shell: "bash", run: "exit 1" });
      jobs(tree).gates.steps.push(
        { name: "Linux only", if: "${{ runner.os == 'Linux' }}", run: "true" },
        { name: "Push only", if: "github.event_name == 'push' || github.event_name == 'workflow_dispatch'", run: "exit 1" },
        { name: "Advisory", "continue-on-error": true, run: "exit 1" });
    });
    const recipes = byName((await plan(release, full, read, ["gates", "shipped-cli"])).recipes);
    const names = [...recipes.gates.steps, ...recipes["shipped-cli"].steps].map(s => s.name);
    assert.ok(names.includes("Linux only") && names.includes("Validate commit messages"));
    for (const skipped of ["Windows only", "macOS only", "Push only", "Advisory"]) assert.ok(!names.includes(skipped), skipped);
  });

  const drift: [string, (tree: Tree) => void, string[], RegExp][] = [
    ["an unknown job action", t => { jobs(t).gates.steps.push({ uses: "docker/login-action@v3" }); }, ["gates"], /Unsupported command/],
    ["an unresolved expression", t => { step(jobs(t).clippy.steps, "Run blocking Clippy policy").run = "bazel build ${{ inputs.x }}"; }, ["clippy"], /Unsupported command/],
    ["a non-bash shell", t => { step(jobs(t).clippy.steps, "Run blocking Clippy policy").shell = "pwsh"; }, ["clippy"], /Unsupported shell/],
    ["an undecidable condition", t => { step(jobs(t).gates.steps, "Reject tracked ignored files").if = "github.ref == 'refs/heads/master'"; }, ["gates"], /Unsupported condition/],
    ["an unresolved advisory flag", t => { step(jobs(t).clippy.steps, "Run blocking Clippy policy")["continue-on-error"] = "${{ github.event_name == 'push' }}"; }, ["clippy"], /Unsupported continue-on-error/],
    ["an unknown step variable", t => { step(jobs(t).gates.steps, "Reject tracked ignored files").env = { TOKEN: "x" }; }, ["gates"], /environment TOKEN/],
    ["a changed event variable", t => { step(jobs(t).gates.steps, "Validate commit messages").env.HEAD_SHA = "${{ github.sha }}"; }, ["gates"], /environment HEAD_SHA/],
    ["a shard variable outside the matrix job", t => { step(jobs(t).clippy.steps, "Run blocking Clippy policy").env = { SHARD: "${{ matrix.shard }}" }; }, ["clippy"], /environment SHARD/],
    ["a new job variable", t => { jobs(t).clippy.env = { RUSTFLAGS: "-Dwarnings" }; }, ["clippy"], /environment RUSTFLAGS/],
    ["a new workflow variable", t => { t[".github/workflows/ci.yml"].env.RUSTFLAGS = "-Dwarnings"; }, ["gates"], /environment RUSTFLAGS/],
    ["workflow defaults", t => { t[".github/workflows/ci.yml"].defaults = { run: { shell: "sh" } }; }, ["gates"], /defaults/],
    ["a job container", t => { jobs(t).clippy.container = "rust:latest"; }, ["clippy"], /Unsupported job clippy/],
    ["another runner", t => { jobs(t).clippy["runs-on"] = "ubuntu-24.04-arm"; }, ["clippy"], /Unsupported job clippy/],
    ["a matrix outside linux-test", t => { jobs(t).clippy.strategy = { matrix: { shard: ["a"] } }; }, ["clippy"], /matrix/],
    ["a new linux-test matrix axis", t => { jobs(t)["linux-test"].strategy.matrix.os = ["x"]; }, ["linux-test"], /matrix/],
    ["a missing timeout", t => { delete jobs(t).clippy["timeout-minutes"]; }, ["clippy"], /Invalid timeout/],
    ["an excessive timeout", t => { jobs(t).clippy["timeout-minutes"] = 1000; }, ["clippy"], /Invalid timeout/],
    ["a missing job", t => { delete jobs(t).clippy; }, ["clippy"], /Missing job clippy/],
    ["an escaping directory", t => { step(jobs(t)["benchmark-harness"].steps, "Test the runtime benchmark harness")["working-directory"] = "../x"; }, ["benchmark-harness"], /directory/],
    ["a job without commands", t => { jobs(t).clippy.steps = jobs(t).clippy.steps.filter((s: any) => !s.run); }, ["clippy"], /No required commands/],
    ["a different pnpm install", t => { action(t, "setup-pnpm").at(-1).run = "pnpm install"; }, ["gates"], /pnpm setup/],
    ["a dashboard tag from elsewhere", t => {
      jobs(t).dashboard.steps.find((s: any) => s.uses === "./.github/actions/package-dashboard").with.tag = "v0";
    }, ["dashboard"], /dashboard packaging inputs/],
    ["skipped dashboard install verification", t => {
      jobs(t).dashboard.steps.find((s: any) => s.uses === "./.github/actions/package-dashboard").with["verify-install"] = "false";
    }, ["dashboard"], /dashboard packaging inputs/],
    ["a renamed dashboard version step", t => { step(jobs(t).dashboard.steps, "Read the dashboard package version").id = "version"; }, ["dashboard"], /dashboard packaging inputs/],
    ["a new dashboard packaging step", t => { action(t, "package-dashboard").push({ name: "Sign", shell: "bash", run: "true" }); }, ["dashboard"], /dashboard packaging/],
    ["a non-default standalone profile", t => {
      jobs(t)["shipped-cli"].steps.find((s: any) => s.id === "standalone").with.profile = "fastbuild";
    }, ["shipped-cli"], /shipped CLI inputs/],
    ["a changed release input", t => {
      jobs(t)["shipped-cli"].steps.find((s: any) => s.id === "packaging").id = "meta";
    }, ["shipped-cli"], /shipped CLI inputs/],
    ["an untested standalone artifact", t => {
      action(t, "build-standalone").at(-1).env.TD_STANDALONE_TARBALL = "${{ inputs.package }}";
    }, ["shipped-cli"], /standalone build/],
    ["a release-built standalone default", t => {
      t[".github/actions/build-standalone/action.yml"].inputs.profile.default = "fastbuild";
    }, ["shipped-cli"], /standalone build/],
    ["an extra standalone step", t => { action(t, "build-standalone").push({ name: "Extra", shell: "bash", run: "true" }); }, ["shipped-cli"], /standalone build/],
    ["a release packaging input change", t => {
      action(t, "package-release")[0].env.SOURCE_EPOCH = "${{ github.event.head_commit.timestamp }}";
    }, ["shipped-cli"], /release packaging/],
    ["a composite that is not composite", t => { t[".github/actions/package-release/action.yml"].runs.using = "node24"; }, ["shipped-cli"], /Unsupported action/],
  ];
  for (const [what, change, selected, error] of drift) {
    it("rejects " + what, async () => {
      await assert.rejects(plan(release, full, source(change), selected), error);
    });
  }
});
