const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { resolve } = require('node:path');
const { test } = require('node:test');

const addon = process.env.TRACEDECAY_ENGINE_ADDON;
assert.ok(addon, 'Set TRACEDECAY_ENGINE_ADDON to the Bazel-built .node file');
const { CodeEngine } = require(resolve(addon));

const digest = text => 'sha256:' + createHash('sha256').update(text).digest('hex');
const canonical = (...values) => digest(JSON.stringify(values));

test('symbol IDs bind escaped paths, repeated declarations and the exact source bytes', async t => {
  const project = 'fixture.project';
  const engine = new CodeEngine(project, 'fixture.worktree');
  t.after(() => engine.close());
  const path = 'src/naïve "quoted".rs';
  const source = '#[cfg(unix)]\r\nfn choose() {}\r\n#[cfg(windows)]\r\nfn choose() {}\r\n';
  const repository = canonical('node.project.v1', project);
  const file = canonical('tracedecay.code-file-identity.v1', [repository, path]);

  async function symbols(text) {
    const occurrence = canonical('node.source.v2', repository, path, digest(text));
    const { symbols } = await engine.facts();
    const rows = symbols.filter(row => row.path === path)
      .sort((a, b) => a.startByte - b.startByte || a.name.localeCompare(b.name));
    assert.equal(rows.filter(row => row.name === 'choose').length, 2);
    const occurrences = new Map();
    for (const row of rows) {
      const key = JSON.stringify([row.qualifiedName, row.kind]);
      const index = occurrences.get(key) ?? 0;
      occurrences.set(key, index + 1);
      const identity = canonical('tracedecay.code-symbol-identity.v1',
        [file, row.qualifiedName, row.kind, index]);
      assert.equal(row.identity, identity);
      assert.equal(row.id, 'symbol.v1.' + canonical('tracedecay.code-symbol-occurrence.v1',
        [occurrence, identity]));
    }
    return rows;
  }

  await engine.index([{ path, source }]);
  const first = await symbols(source);
  await engine.indexRetained([{ path: 'a.rs', source: 'fn before() {}' }], [{ path, digest: digest(source) }]);
  assert.deepEqual(await symbols(source), first);
  const edited = '// 🚀\r\n' + source;
  await engine.index([{ path, source: edited }]);
  const second = await symbols(edited);
  for (const [index, row] of second.entries()) {
    assert.equal(row.identity, first[index].identity);
    assert.notEqual(row.id, first[index].id);
  }
});
