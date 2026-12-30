// Drives scripts/check-retired-graph-routes.mjs against disposable Git trees.
// Run: node --test tests/retired_graph_routes_test.mjs

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const checker = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "scripts",
  "check-retired-graph-routes.mjs",
);

// A fresh repository whose index holds `files`; `untracked` stay out of it.
function tree(t, files, untracked = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "retired-routes-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (entries) => {
    for (const [file, text] of Object.entries(entries)) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), text);
    }
  };
  execFileSync("git", ["-c", "init.defaultBranch=main", "init", "-q", root]);
  write(files);
  execFileSync("git", ["-C", root, "add", "--", ...Object.keys(files)]);
  write(untracked);
  return root;
}

function check(root, cwd = root) {
  const result = spawnSync(process.execPath, [checker], { cwd, encoding: "utf8" });
  const violations = result.stdout
    .split("\n")
    .filter((line) => /^\S+:\d+: /.test(line));
  return { status: result.status, violations, stderr: result.stderr, stdout: result.stdout };
}

test("a clean tree passes", (t) => {
  const root = tree(t, {
    "src/lib.rs": "pub fn tracedecay_impact_analysis() {}\n",
    "README.md": "Call `tracedecay_project_code` with operation `impact`.\n",
  });
  const result = check(root);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.violations, []);
  assert.match(result.stdout, /no retired graph route names/);
});

test("short native dispatch names fail while Effect operations and negative lists pass", (t) => {
  const result = check(tree(t, {
    "commands.md": "tracedecay tool impact --node-id id\n",
    "sample.mjs": [
      "tool('find_exact_symbol', { name })",
      "client.operations.test_map(input)",
      "run(['tool', 'source_body'])",
      "run({ operation: 'impact' })",
      "assert.ok(!names.includes('source_body'))",
    ].join("\n"),
  }));
  assert.equal(result.status, 1);
  assert.deepEqual(result.violations, [
    "commands.md:1: impact",
    "sample.mjs:1: find_exact_symbol",
    "sample.mjs:2: test_map",
    "sample.mjs:3: source_body",
  ]);
});

test("a seeded hit fails with its path, line and route", (t) => {
  const root = tree(t, {
    "src/lib.rs": "fn main() {}\n",
    "plugin/skills/x/SKILL.md": "intro\nUse `tracedecay_source_body` next.\n",
  });
  const result = check(root);
  assert.equal(result.status, 1);
  assert.deepEqual(result.violations, ["plugin/skills/x/SKILL.md:2: tracedecay_source_body"]);
  assert.match(result.stderr, /1 retired route name\(s\) in 1 file\(s\)/);
});

test("every retired route and namespaced spelling is found", (t) => {
  const root = tree(t, {
    "a.json": JSON.stringify({
      tools: [
        "tracedecay_impact",
        "tracedecay_test_map",
        "mcp__plugin_tracedecay_graph__tracedecay_find_exact_symbol",
        "tracedecay:tracedecay_source_body",
      ],
    }),
  });
  const result = check(root);
  assert.equal(result.status, 1);
  assert.deepEqual(result.violations, [
    "a.json:1: tracedecay_impact",
    "a.json:1: tracedecay_test_map",
    "a.json:1: tracedecay_find_exact_symbol",
    "a.json:1: tracedecay_source_body",
  ]);
});

test("generated outputs are scanned like any tracked file", (t) => {
  const root = tree(t, {
    "sdks/typescript/src/operations.ts": "export const op = 'tracedecay_test_map';\n",
    "crates/tracedecay-sdk/src/operations.rs": "const OP: &str = \"tracedecay_impact\";\n",
    "dashboard/src/contracts/tools.ts": "export type T = 'tracedecay_find_exact_symbol';\n",
  });
  const result = check(root);
  assert.equal(result.status, 1);
  assert.deepEqual(result.violations.sort(), [
    "crates/tracedecay-sdk/src/operations.rs:1: tracedecay_impact",
    "dashboard/src/contracts/tools.ts:1: tracedecay_find_exact_symbol",
    "sdks/typescript/src/operations.ts:1: tracedecay_test_map",
  ]);
});

test("the allowlist admits only its named files and positions", (t) => {
  const root = tree(t, {
    "CHANGELOG.md": "- Removed `tracedecay_impact`.\n",
    "plugin/t3/src/core/cliOperations.ts": [
      "    replaces: ['tracedecay_impact', 'tracedecay_test_map'],",
      "    summary: 'Replaces tracedecay_source_body.',",
      "",
    ].join("\n"),
    "plugin/t3/src/core/mcpSurface.ts": [
      "  {",
      "    description: 'Read one symbol. Replaces ' +",
      "      'tracedecay_source_body and tracedecay_find_exact_symbol.',",
      "    name: 'tracedecay_code_source',",
      "    description:",
      "      'Walk callers. Replaces tracedecay_impact.',",
      "  },",
      "  const fallback = 'tracedecay_test_map';",
      "",
    ].join("\n"),
    "plugin/t3/STANDALONE.md": [
      "| Retired route | Replacement |",
      "| `tracedecay_test_map` | `--project-code` operation `tests` |",
      "Prose naming tracedecay_impact is not a table.",
      "",
    ].join("\n"),
    "plugin/t3/docs/NESTED.md": "| `tracedecay_impact` | nested tables are not exempt |\n",
    "docs/CHANGELOG.md": "- `tracedecay_impact`\n",
  });
  const result = check(root);
  assert.equal(result.status, 1);
  assert.deepEqual(result.violations.sort(), [
    "docs/CHANGELOG.md:1: tracedecay_impact",
    "plugin/t3/STANDALONE.md:3: tracedecay_impact",
    "plugin/t3/docs/NESTED.md:1: tracedecay_impact",
    "plugin/t3/src/core/cliOperations.ts:2: tracedecay_source_body",
    "plugin/t3/src/core/mcpSurface.ts:8: tracedecay_test_map",
  ]);
});

test("refusal probes leave the rest of the integration tests covered", (t) => {
  const probes = {
    "plugin/t3/test/release/standalonePackage.test.ts": "call('retired', 'tracedecay_impact', { symbol: target }),",
    "plugin/t3/test/standalone/standaloneMcp.test.ts": "mcp.send(call(7, 'tracedecay_impact', { symbol: { name: 'greet' } }));",
    "sdks/typescript/test/installed-package.test.mjs": 'assert.equal((await post("tracedecay_source_body", {})).status, 404);',
  };
  const result = check(tree(t, Object.fromEntries(Object.entries(probes).map(([file, probe]) =>
    [file, `  ${probe}\ncall('active', 'tracedecay_impact', {});\n`]))));
  assert.equal(result.status, 1);
  assert.deepEqual(result.violations.sort(), Object.keys(probes).map(file => file + ":2: tracedecay_impact").sort());
});

test("only tracked regular text files are scanned", (t) => {
  const root = tree(
    t,
    {
      "binary.bin": Buffer.from([0, ...Buffer.from("tracedecay_impact")]),
      "deleted.md": "tracedecay_impact\n",
    },
    { "untracked.md": "tracedecay_impact\n" },
  );
  rmSync(path.join(root, "deleted.md"));
  symlinkSync("untracked.md", path.join(root, "link.md"));
  execFileSync("git", ["-C", root, "add", "--", "link.md"]);
  const result = check(root);
  assert.equal(result.status, 0, result.stdout);
});

test("runs from a subdirectory against the whole checkout", (t) => {
  const root = tree(t, { "a/b/c.md": "tracedecay_test_map\n", "z/y.md": "fine\n" });
  const result = check(root, path.join(root, "z"));
  assert.equal(result.status, 1);
  assert.deepEqual(result.violations, ["a/b/c.md:1: tracedecay_test_map"]);
});

test("outside a Git checkout is a usage failure, not a pass", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "retired-routes-plain-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [checker, root], {
    encoding: "utf8",
    env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(root) },
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /not inside a Git checkout/);
});
