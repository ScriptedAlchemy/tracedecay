const assert = require("node:assert/strict");
const fs = require("node:fs");
const { CodeEngine } = require(process.argv[2]);
const root = process.env.BUILD_WORKSPACE_DIRECTORY;
const addon = "crates/tracedecay-engine-node/src";
const index = "crates/tracedecay-code-index/src";
const files = [addon, index].flatMap(dir =>
  fs.readdirSync(root + "/" + dir, { recursive: dir === index }).sort()
    .filter(name => name.endsWith(".rs"))
    .map(name => {
      const path = dir + "/" + name;
      return { path, source: fs.readFileSync(root + "/" + path, "utf8") };
    })
);

// Each integrated implementation occupies each position twice. Alternate
// the separate pair without host checkpoints in the same six blocks.
const orders = [
  ["native", "rust", "blood"], ["blood", "rust", "native"],
  ["rust", "blood", "native"], ["native", "blood", "rust"],
  ["blood", "native", "rust"], ["rust", "native", "blood"],
];

async function main() {
  const engine = new CodeEngine("walk-project", "walk-checkout");
  try {
    const { coverage } = await engine.index(files);
    assert.equal(coverage.filesIndexed, files.length);
    fs.writeSync(1, "coverage " + JSON.stringify(coverage) + "\n");
    const queries = [
      ["callees", addon + "/lib.rs", "project_query"],
      ["callers", addon + "/lib.rs", "native_error"],
      ["impact", addon + "/capture.rs", "owned_string"],
      ["references", addon + "/lib.rs", "invalid_input"],
      ["file", addon + "/capture.rs"],
      ["affected", addon + "/capture.rs"],
      ["callees", index + "/extract.rs", "finish_extraction"],
    ];
    for (const [op, path, name] of queries) {
      const run = async (mode, block) => {
        process.env.TD_WALK = mode;
        const start = process.hrtime.bigint();
        const result = op === "file"
          ? await engine.impact(path)
          : await engine.selectProjectCodeV1(op, 100, 4, path, name);
        const ns = process.hrtime.bigint() - start;
        fs.writeSync(1, `query ${op}/${name ?? path} ${mode} ${block} ${ns}\n`);
        return result;
      };
      const expected = await run(name === "project_query" ? "cases" : "verify", -1);
      const count = op === "file" ? expected.symbols.length : expected.nodes.length;
      assert.ok(count > 1, op + " " + path + " did not select a graph");
      for (const [block, order] of orders.entries()) {
        const pair = ["rust-only", "blood-only"];
        for (const mode of order.concat(block % 2 ? pair.reverse() : pair)) {
          assert.deepEqual(await run(mode, block), expected);
        }
      }
    }
  } finally {
    engine.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
