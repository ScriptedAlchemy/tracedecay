#!/usr/bin/env node

// Fails when a tracked file still names a retired Rust graph route. The Effect
// standalone operations replace them: `code_source` replaces exact symbol
// lookup and source bodies; `project_code` operations `impact` and `tests`
// replace node-depth impact and test maps. Generated outputs are tracked files
// and are scanned like any other.

import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

export const retiredRoutes = [
  "tracedecay_impact",
  "tracedecay_test_map",
  "tracedecay_source_body",
  "tracedecay_find_exact_symbol",
];

// A namespaced form such as `mcp__plugin_tracedecay_graph__tracedecay_impact`
// is the same route; `tracedecay_impact_analysis` is a different identifier.
const routePattern = new RegExp(
  `(?<![A-Za-z0-9])(?:${retiredRoutes.join("|")})(?![A-Za-z0-9_])`,
  "g",
);

// Short names such as "impact" remain valid Effect operations. Match them
// only when used to dispatch a native CLI or generated SDK operation.
const shortNames = retiredRoutes.map((route) => route.slice("tracedecay_".length));
const dispatchPattern = new RegExp(
  String.raw`(?:\btracedecay\s+tool\s+|\btool\(\s*["']|\boperations\.|["']tool["'],\s*["'])(${shortNames.join("|")})\b`,
  "g",
);

const wholeFile = () => true;

// Only a `replaces` registry line that lists route names and nothing else.
const replacesLine = (line) =>
  /^\s*replaces: \[(?:'tracedecay_[a-z_]+'(?:, )?)*\],?$/.test(line);

// Only a Markdown table row: the replacement tables.
const tableRow = (line) => line.trimStart().startsWith("|");

// These requests assert unknown-tool or HTTP 404. Keep the rest of each
// integration test under the same scan as production callers.
const rejectionProbe = (request) => ({ reason: "checks refusal of a retired route", line: (line) => line.trim() === request });

// The allowlist is exact. Every other tracked path, including generated
// outputs, fails on any retired route name.
const allowed = new Map([
  ["CHANGELOG.md", { reason: "release history", line: wholeFile }],
  ["scripts/check-retired-graph-routes.mjs", { reason: "this checker", line: wholeFile }],
  ["tests/retired_graph_routes_test.mjs", { reason: "the checker's test", line: wholeFile }],
  ["plugin/t3/src/core/cliOperations.ts", { reason: "operation `replaces`", line: replacesLine }],
  ["plugin/t3/src/core/mcpSurface.ts", { reason: "tool descriptions", line: null }],
  ["plugin/t3/test/standalone/cliOperations.test.ts", { reason: "checks each retired route's replacement", line: wholeFile }],
  ["plugin/t3/test/release/standalonePackage.test.ts", rejectionProbe("call('retired', 'tracedecay_impact', { symbol: target }),")],
  ["plugin/t3/test/standalone/standaloneMcp.test.ts", rejectionProbe("mcp.send(call(7, 'tracedecay_impact', { symbol: { name: 'greet' } }));")],
  ["sdks/typescript/test/installed-package.test.mjs", rejectionProbe('assert.equal((await post("tracedecay_source_body", {})).status, 404);')],
]);

const topLevelT3Markdown = (file) => /^plugin\/t3\/[^/]+\.md$/.test(file);

// Hits inside one `description:` value, which may continue across lines as
// concatenated string literals. The value ends on a line that does not end
// with `+`, or with the `:` that puts the value on the next line.
function descriptionLines(lines) {
  const inside = new Set();
  let open = false;
  lines.forEach((line, index) => {
    if (/\bdescription\s*:/.test(line)) open = true;
    if (open) inside.add(index);
    if (open && !/[+:]$/.test(line.trimEnd())) open = false;
  });
  return inside;
}

function trackedFiles(root) {
  const output = execFileSync("git", ["-C", root, "ls-files", "-z"], {
    encoding: "buffer",
    maxBuffer: 256 * 1024 * 1024,
  });
  return output.toString("utf8").split("\0").filter(Boolean);
}

function readText(root, file) {
  let stat;
  try {
    stat = lstatSync(path.join(root, file));
  } catch (error) {
    // Deleted in the worktree but still in the index: nothing left to scan.
    if (error.code === "ENOENT") return null;
    throw error;
  }
  // Symlinks, submodules and other non-regular entries carry no text here.
  if (!stat.isFile()) return null;
  const bytes = readFileSync(path.join(root, file));
  if (bytes.includes(0)) return null;
  return bytes.toString("utf8");
}

export function findRetiredRoutes(root) {
  const violations = [];
  for (const file of trackedFiles(root)) {
    const text = readText(root, file);
    if (text === null || !/tracedecay_|\btool\b|\boperations\./.test(text)) continue;
    const lines = text.split("\n");
    const rule = allowed.get(file);
    if (rule?.line === wholeFile) continue;
    const inDescription = rule && rule.line === null ? descriptionLines(lines) : null;
    lines.forEach((line, index) => {
      for (const match of line.matchAll(dispatchPattern)) {
        violations.push({ file, line: index + 1, route: match[1] });
      }
      for (const match of line.matchAll(routePattern)) {
        const permitted = rule
          ? (inDescription ? inDescription.has(index) : rule.line(line))
          : topLevelT3Markdown(file) && tableRow(line);
        if (!permitted) violations.push({ file, line: index + 1, route: match[0] });
      }
    });
  }
  return violations;
}

function repositoryRoot(start) {
  return execFileSync("git", ["-C", start, "rev-parse", "--show-toplevel"], {
    encoding: "utf8",
  }).trim();
}

if (import.meta.main) {
  const arguments_ = process.argv.slice(2);
  if (arguments_.length > 1 || arguments_[0]?.startsWith("-")) {
    console.error("usage: node scripts/check-retired-graph-routes.mjs [checkout]");
    process.exit(2);
  }
  let root;
  try {
    root = repositoryRoot(path.resolve(arguments_[0] ?? "."));
  } catch {
    console.error("check-retired-graph-routes: not inside a Git checkout");
    process.exit(2);
  }
  const violations = findRetiredRoutes(root);
  for (const { file, line, route } of violations) {
    console.log(`${file}:${line}: ${route}`);
  }
  if (violations.length > 0) {
    const files = new Set(violations.map(({ file }) => file)).size;
    console.error(
      `check-retired-graph-routes: ${violations.length} retired route name(s) in ${files} file(s). ` +
        "Use the Effect code_source and project_code operations, or regenerate generated outputs.",
    );
    process.exit(1);
  }
  console.log("check-retired-graph-routes: no retired graph route names");
}
