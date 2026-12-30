const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const { test } = require('node:test');

const addon = process.env.TRACEDECAY_ENGINE_ADDON;
assert.ok(addon, 'Set TRACEDECAY_ENGINE_ADDON to the Bazel-built .node file');
const { CodeEngine } = require(resolve(addon));

test('outline marks Rust test declarations and test-file declarations', async t => {
  const engine = new CodeEngine('fixture.outline', 'fixture.worktree');
  t.after(() => engine.close());

  const outline = await engine.outline([
    {
      path: 'src/lib.rs',
      source: '#[test]\nfn check() {}\n\nfn normal() {}\n',
    },
    {
      path: 'tests/helper.rs',
      source: 'fn helper() {}\n',
    },
  ]);

  const symbol = (path, name) => {
    const found = outline.symbols.find(row => row.path === path && row.name === name);
    assert.ok(found, `missing ${path}:${name}`);
    return found;
  };

  assert.equal(symbol('src/lib.rs', 'check').test, true);
  assert.equal(symbol('src/lib.rs', 'normal').test, false);
  assert.equal(symbol('tests/helper.rs', 'helper').test, true);
});
