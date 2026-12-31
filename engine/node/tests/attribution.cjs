// Which declarations a generation confirms as tests, and how far a reader can
// trust that none is missing.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { open } = require('./support/graph.cjs');

async function attribution(t, path, source) {
  const engine = open(t);
  const { coverage } = await engine.index([{ path, source }]);
  const { symbols } = await engine.facts();
  return { coverage, tests: symbols.filter(row => row.test).map(row => row.qualifiedName).sort() };
}

const HOLDER = `//! Module documentation.

use std::collections::HashMap;

/// Increment a value.
pub fn alpha(value: u32) -> u32 {
    value + 1
}

pub struct Holder {
    map: HashMap<u32, u32>,
}

impl Holder {
    pub fn get(&self, key: u32) -> Option<u32> {
        self.map.get(&key).copied()
    }
}

// trailing window text
`;

test('every callable in a test file is a test', async t => {
  assert.deepEqual((await attribution(t, 'tests/production.rs', HOLDER)).tests,
    ['tests/production.rs::Holder::get', 'tests/production.rs::alpha']);
  assert.deepEqual((await attribution(t, 'src/production.rs', HOLDER)).tests, []);
});

test('inline tests are roots and their helpers are not', async t => {
  const { tests } = await attribution(t, 'src/lib.rs', `pub fn feedback_entry(input: u32) -> u32 {
    feedback_public_replay_missing_symbol(input)
}

#[cfg(test)]
mod tests {
    fn support_helper() {
        super::feedback_entry(0);
    }

    #[test]
    fn feedback_entry_test() {
        assert_eq!(super::feedback_entry(1), 1);
    }
}

#[test]
fn root_feedback_entry_test() {
    assert_eq!(feedback_entry(2), 2);
}
`);
  assert.deepEqual(tests, ['src/lib.rs::root_feedback_entry_test', 'src/lib.rs::tests::feedback_entry_test']);
});

// Many tests share one cycle, one test calls itself, and one calls nothing.
test('cyclic and isolated tests are selected once', async t => {
  let source = '';
  for (let node = 0; node < 32; node++) {
    source += `fn node_${node}() { node_${(node + 1) % 32}(); node_${(node + 2) % 32}(); node_${(node + 3) % 32}(); }\n`;
  }
  for (let shared = 0; shared < 64; shared++) source += `#[test] fn shared_${shared}() { node_0(); }\n`;
  source += '#[test] fn self_cycle() { self_cycle(); }\n#[test] fn isolated() {}\n';
  const expected = Array.from({ length: 64 }, (_, shared) => `src/lib.rs::shared_${shared}`);
  expected.push('src/lib.rs::self_cycle', 'src/lib.rs::isolated');
  assert.deepEqual((await attribution(t, 'src/lib.rs', source)).tests, expected.sort());
});

test('missing evidence makes the test provider partial', async t => {
  const { coverage: whole } = await attribution(t, 'src/lib.rs', '// nothing\n');
  assert.equal(whole.edgeAbstentions, 0);
  assert.equal(whole.testProviderState, 'supported_completed_complete');
  // The file itself has no symbol, so what it contains is not an edge.
  const { coverage: contained } = await attribution(t, 'src/lib.rs', '#[test]\nfn first() {}\n');
  assert.notEqual(contained.edgeAbstentions, 0);
  assert.equal(contained.testProviderState, 'partial');
  const { coverage: broken } = await attribution(t, 'src/lib.rs', 'fn broken(\n');
  assert.equal(broken.testProviderState, 'partial');
});
