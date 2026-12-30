const assert = require('node:assert/strict');
const { test } = require('node:test');
const { files, open } = require('./support/graph.cjs');

test('outline marks Rust test declarations and test-file declarations', async t => {
  const outline = await open(t).outline(files({
    'src/lib.rs': '#[test]\nfn check() {}\n\nfn normal() {}\n',
    'tests/helper.rs': 'fn helper() {}\n',
  }));

  const symbol = (path, name) => {
    const found = outline.symbols.find(row => row.path === path && row.name === name);
    assert.ok(found, `missing ${path}:${name}`);
    return found;
  };

  assert.equal(symbol('src/lib.rs', 'check').test, true);
  assert.equal(symbol('src/lib.rs', 'normal').test, false);
  assert.equal(symbol('tests/helper.rs', 'helper').test, true);
});
