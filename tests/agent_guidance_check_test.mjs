// Checks scripts/check-agent-guidance.mjs against the running application.
// Run: node --test tests/agent_guidance_check_test.mjs

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { applicationSurface, unknownNames } from "../scripts/check-agent-guidance.mjs";

const checker = fileURLToPath(new URL("../scripts/check-agent-guidance.mjs", import.meta.url));
let surface;
before(async () => { surface = await applicationSurface(); });
const names = (text, file = "plugin/skills/a/SKILL.md") => unknownNames(file, text, surface).map(({ name }) => name);

test("the allowed names come from the application", () => {
  for (const tool of ["tracedecay_project_code", "tracedecay_decisions", "tracedecay_history"])
    assert.ok(surface.tools.has(tool), tool);
  assert.ok(surface.flags.has("--source-range"));
  assert.ok(!surface.tools.has("tracedecay_source_range"));
  assert.ok(surface.piTools.has("tracedecay_source_range"));
});

test("unknown tools fail in prose and in host-prefixed tool lists", () => {
  assert.deepEqual(names("Use `tracedecay_grep`."), ["tracedecay_grep"]);
  assert.deepEqual(names("tools: mcp__plugin_tracedecay_graph__tracedecay_callers, mcp__tracedecay__tracedecay_survey"),
    ["tracedecay_callers"]);
  assert.deepEqual(names("Call `pr_context` first."), ["pr_context"]);
  assert.deepEqual(names("Use `tracedecay_source_range`."), ["tracedecay_source_range"]);
  assert.deepEqual(names("Use `tracedecay_source_range`.", "plugin/pi/skill/SKILL.md"), []);
});

test("unknown commands, options and operations fail", () => {
  assert.deepEqual(names("Run `tracedecay tool search --help`."), ["tracedecay tool"]);
  assert.deepEqual(names("```sh\ntracedecay branch add main\n```"), ["tracedecay branch"]);
  assert.deepEqual(names("tracedecay . \\\n  --grep greet"), ["tracedecay --grep"]);
  assert.deepEqual(names('{"command":"tracedecay","args":["serve"]}'.replaceAll(":", ": ")), ["tracedecay serve"]);
  assert.deepEqual(names('{ "command": ["tracedecay", ".", "--serve"] }'), ["tracedecay --serve"]);
  assert.deepEqual(names(`tracedecay . --project-code '{"operation":"rename"}'`), ["operation rename"]);
  assert.deepEqual(names("Use operation `blast-radius`."), ["operation blast-radius"]);
});

test("supported commands pass and other programs' options are ignored", () => {
  assert.deepEqual(names([
    `tracedecay "$CHECKOUT" --project-code '{"operation":"impact","symbol":{"name":"--x"}}' --deadline-ms 500`,
    "printf '%s' '{\"operation\":\"handoff\"}' | tracedecay . --history \"$HISTORY\" --conversation",
    "Compare `git diff --cached` with `tracedecay --help`. The installed `tracedecay` executable is enough.",
    '{ "command": "tracedecay", "args": [".", "--mcp"] }',
  ].join("\n")), []);
});

test("the command reports the file and line of a planted name and exits nonzero", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "agent-guidance-tree-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", root]);
  mkdirSync(path.join(root, "plugin/skills/a"), { recursive: true });
  const run = () => spawnSync(process.execPath, [checker, root], { encoding: "utf8" });
  assert.equal(run().status, 2, "a tree without skills is not a pass");

  const skill = path.join(root, "plugin/skills/a/SKILL.md");
  writeFileSync(skill, "# A\n\nUse `tracedecay_survey`.\n");
  assert.equal(run().status, 0);
  writeFileSync(skill, "# A\n\nUse `tracedecay_lcm_grep`.\n");
  const planted = run();
  assert.equal(planted.status, 1);
  assert.match(planted.stdout, /^plugin\/skills\/a\/SKILL\.md:3: tracedecay_lcm_grep$/m);
});
