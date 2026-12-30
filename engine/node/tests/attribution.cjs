// Which declarations a generation confirms as tests, and how far a reader can
// trust that none is missing.
const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const { test } = require('node:test');

const addon = process.env.TRACEDECAY_ENGINE_ADDON;
assert.ok(addon, 'Set TRACEDECAY_ENGINE_ADDON to the Bazel-built .node file');
const { CodeEngine } = require(resolve(addon));

async function attribution(path, source) {
  const engine = new CodeEngine('fixture.attribution', 'fixture.worktree');
  try {
    const { coverage } = await engine.index([{ path, source }]);
    const { symbols } = await engine.facts();
    const tests = symbols.filter(row => row.test).map(row => row.qualifiedName).sort();
    return { coverage, tests };
  } finally {
    engine.close();
  }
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

test('every callable in a test file is a test', async () => {
  assert.deepEqual((await attribution('tests/production.rs', HOLDER)).tests,
    ['tests/production.rs::Holder::get', 'tests/production.rs::alpha']);
  assert.deepEqual((await attribution('src/production.rs', HOLDER)).tests, []);
});

test('inline tests are roots and their helpers are not', async () => {
  const { tests } = await attribution('src/lib.rs', `pub fn feedback_entry(input: u32) -> u32 {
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
test('cyclic and isolated tests are selected once', async () => {
  let source = '';
  for (let node = 0; node < 32; node++) {
    source += `fn node_${node}() { node_${(node + 1) % 32}(); node_${(node + 2) % 32}(); node_${(node + 3) % 32}(); }\n`;
  }
  for (let shared = 0; shared < 64; shared++) source += `#[test] fn shared_${shared}() { node_0(); }\n`;
  source += '#[test] fn self_cycle() { self_cycle(); }\n#[test] fn isolated() {}\n';
  const expected = Array.from({ length: 64 }, (_, shared) => `src/lib.rs::shared_${shared}`);
  expected.push('src/lib.rs::self_cycle', 'src/lib.rs::isolated');
  assert.deepEqual((await attribution('src/lib.rs', source)).tests, expected.sort());
});

test('missing evidence makes the test provider partial', async () => {
  const { coverage: whole } = await attribution('src/lib.rs', '// nothing\n');
  assert.equal(whole.edgeAbstentions, 0);
  assert.equal(whole.testProviderState, 'supported_completed_complete');
  // The file itself has no symbol, so what it contains is not an edge.
  const { coverage: contained } = await attribution('src/lib.rs', '#[test]\nfn first() {}\n');
  assert.notEqual(contained.edgeAbstentions, 0);
  assert.equal(contained.testProviderState, 'partial');
  const { coverage: broken } = await attribution('src/lib.rs', 'fn broken(\n');
  assert.equal(broken.testProviderState, 'partial');
});
