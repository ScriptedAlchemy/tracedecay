const assert = require("node:assert/strict");
const fs = require("node:fs");
const { CodeEngine } = require(process.argv[2]);
const root = process.env.BUILD_WORKSPACE_DIRECTORY;
const src = "crates/tracedecay-engine-node/src";
const files = fs.readdirSync(root + "/" + src).sort().filter(p => p.endsWith(".rs"))
  .map(p => ({ path: src + "/" + p, source: fs.readFileSync(root + "/" + src + "/" + p, "utf8") }));

async function main() {
  const engine = new CodeEngine("walk-project", "walk-checkout");
  try {
    const { coverage } = await engine.index(files);
    console.log(coverage);
    assert.equal(coverage.filesIndexed, files.length);
    for (const [op, file, name] of [
      ["callees", "lib", "project_query"],
      ["callers", "lib", "native_error"],
      ["impact", "capture", "owned_string"],
      ["references", "lib", "invalid_input"],
      ["file", "capture"],
      ["affected", "capture"],
    ]) {
      let expected;
      for (const mode of ["verify", "native", "rust", "blood"]) {
        process.env.TD_WALK = mode === "verify" && op === "callees" ? "cases" : mode;
        const path = src + "/" + file + ".rs";
        const start = process.hrtime.bigint();
        const result = op === "file"
          ? await engine.impact(path)
          : await engine.selectProjectCodeV1(op, 100, 4, path, name);
        const ns = process.hrtime.bigint() - start;
        const count = op === "file" ? result.symbols.length : result.nodes.length;
        assert.ok(count > 1, op + " did not select a graph");
        console.log(op, mode, Number(ns), count);
        if (mode === "verify") expected = result;
        else assert.deepEqual(result, expected);
      }
    }
  } finally {
    engine.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
