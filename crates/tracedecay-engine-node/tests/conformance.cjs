const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { setImmediate: immediate } = require('node:timers/promises');

const addon = process.env.TRACEDECAY_ENGINE_ADDON;
assert.ok(addon, 'Set TRACEDECAY_ENGINE_ADDON to the Bazel-built .node file');
const { CodeEngine, rankBatch } = require(resolve(addon));

const digest = source => 'sha256:' + createHash('sha256').update(source).digest('hex');

test('sealed impact follows a saved worktree edit while HEAD stays fixed', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tracedecay-engine-node-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  }).trim();
  git('init', '-q', '-b', 'main');
  mkdirSync(join(root, 'src'));
  const original = [
    'pub fn target() -> i32 { 1 }',
    'pub fn unrelated() -> i32 { 2 }',
    '',
  ].join('\n');
  const caller = [
    'use crate::target;',
    'pub fn caller() -> i32 { target() }',
    '#[test]',
    'fn reaches_target() { assert_eq!(caller(), 1); }',
    '#[test]',
    'fn unrelated_test() { assert_eq!(crate::unrelated(), 2); }',
    '',
  ].join('\n');
  writeFileSync(join(root, 'src/lib.rs'), 'mod consumer;\n' + original);
  writeFileSync(join(root, 'src/consumer.rs'), caller);
  writeFileSync(join(root, 'src/notes.unknown'), 'unsupported');
  writeFileSync(join(root, 'src/broken.json'), '{"broken":');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  const head = git('rev-parse', 'HEAD');
  const read = () => ['src/lib.rs', 'src/consumer.rs', 'src/notes.unknown', 'src/broken.json'].map(path => ({
    path,
    source: readFileSync(join(root, path), 'utf8'),
  }));
  const engine = new CodeEngine('fixture.project', 'fixture.worktree');
  t.after(() => engine.close());

  await assert.rejects(engine.impact('src/lib.rs'), /no indexed generation/);
  const first = await engine.index(read(), head);
  assert.equal(first.headCommit, head);
  assert.equal(first.coverage.state, 'partial');
  assert.equal(first.coverage.scope, 'supplied_files');
  assert.equal(first.coverage.relationSemantics, 'static_candidates');
  assert.equal(first.coverage.filesListed, 4);
  assert.equal(first.coverage.filesIndexed, 2);
  assert.equal(first.coverage.filesUnsupported, 1);
  assert.equal(first.coverage.filesWithheld, 1);
  const impact = await engine.impact('src/lib.rs', 'target');
  assert.equal(impact.selection, 'symbol');
  assert.equal(impact.generation, first.generation);
  assert.equal(impact.sourceDigest, digest(read()[0].source));
  assert.deepEqual(impact.symbols, [{ path: 'src/lib.rs', name: 'target', line: 2 }]);
  assert.deepEqual(impact.callers, [{ path: 'src/consumer.rs', name: 'caller', line: 2 }]);
  assert.deepEqual(impact.tests, [{ path: 'src/consumer.rs', name: 'reaches_target', line: 4 }]);
  assert.deepEqual(await engine.impact('src/lib.rs', 'target'), impact);
  assert.deepEqual(JSON.parse(JSON.stringify(impact)), impact);
  assert.equal((await engine.impact('src/lib.rs', 'missing')).selection, 'symbol_not_found');
  assert.equal((await engine.impact('src/broken.json')).selection, 'file_not_indexed');

  writeFileSync(join(root, 'src/lib.rs'), 'mod consumer;\n' + original.replace('{ 1 }', '{ 7 }'));
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('status', '--porcelain'), 'M src/lib.rs');
  assert.deepEqual(await engine.impact('src/lib.rs', 'target'), impact);

  const extraRows = Array.from({ length: 64 }, (_, i) => ({
    path: 'generated/file' + i + '.rs',
    source: 'pub fn fixture() {}\n'.repeat(1024),
  }));
  const cancelling = engine.index([...read(), ...extraRows], head);
  assert.throws(() => engine.impact('src/lib.rs'), /in-flight/);
  assert.equal(engine.cancel(), true);
  assert.equal(engine.cancel(), false);
  await assert.rejects(cancelling, { code: 'Cancelled' });
  assert.deepEqual(await engine.impact('src/lib.rs', 'target'), impact);

  const second = await engine.index(read(), head);
  assert.notEqual(second.generation, first.generation);
  assert.equal(second.headCommit, head);
  const updated = await engine.impact('src/lib.rs', 'target');
  assert.equal(updated.generation, second.generation);
  assert.notEqual(updated.sourceDigest, impact.sourceDigest);
  assert.equal(updated.sourceDigest, digest(read()[0].source));
  assert.deepEqual(updated.callers, impact.callers);
  assert.deepEqual(updated.tests, impact.tests);

  const closing = engine.index([...read(), ...extraRows], head);
  engine.close();
  await assert.rejects(closing, { code: 'Cancelled' });
  assert.throws(() => engine.impact('src/lib.rs'), { code: 'Closing' });
  assert.throws(() => engine.index(read()), { code: 'Closing' });
  assert.equal(engine.cancel(), false);
  engine.close();
});

test('admission rejects invalid and oversized source rosters', async t => {
  const engine = new CodeEngine('fixture.project', 'fixture.worktree');
  t.after(() => engine.close());
  for (const path of ['../escape.rs', '/abs.rs', 'C:/abs.rs', 'src\\escape.rs', 'src//escape.rs']) {
    assert.throws(() => engine.index([{ path, source: '' }]), { code: 'InvalidArg' });
  }
  assert.throws(() => engine.index(new Array(513)), { code: 'InvalidArg' });
  assert.throws(() => engine.index([{ path: 'src/lib.rs', source: 'a'.repeat(1_048_577) }]), { code: 'InvalidArg' });
  assert.throws(() => engine.index([
    { path: 'src/lib.rs', source: 'fn first() {}' },
    { path: 'src/lib.rs', source: 'fn second() {}' },
  ]), { code: 'InvalidArg' });
  await assert.rejects(engine.index([]), /no admissible files/);
  const indexed = await engine.index([{ path: 'src/lib.rs', source: 'fn first() {}' }]);
  assert.equal(indexed.coverage.filesIndexed, 1);
  assert.equal((await engine.impact('src/lib.rs')).selection, 'file');
});

test('impact keeps symbol evidence when attribution exceeds the work budget', async t => {
  const engine = new CodeEngine('fixture.project', 'fixture.worktree');
  t.after(() => engine.close());
  const source = ['pub fn target() {}', ...Array.from({ length: 520 }, (_, i) => (
    'fn candidate_' + i + '() { target(); }'
  ))].join('\n');
  const indexed = await engine.index([{ path: 'tests/dense.rs', source }]);
  assert.equal(indexed.coverage.testAttributionLimited, true);
  const impact = await engine.impact('tests/dense.rs', 'target');
  assert.deepEqual(impact.symbols, [{ path: 'tests/dense.rs', name: 'target', line: 1 }]);
  assert.equal(impact.coverage.testAttributionLimited, true);
  assert.deepEqual(impact.tests, []);
  assert.equal(impact.callers.length, 256);
  assert.equal(impact.coverage.resultLimitReached, true);
});

test('sealed facts keep occurrence identities, byte spans and evidence tied to one generation', async t => {
  const engine = new CodeEngine('fixture.project', 'fixture.worktree');
  t.after(() => engine.close());
  await assert.rejects(engine.facts(), /no indexed generation/);
  const source = 'pub fn target() {}\n#[test]\nfn reaches() { let _label = "😀"; target(); unbound(); }\n';
  const path = 'lib.rs';
  await engine.index([{ path, source }]);
  const facts = await engine.facts();
  assert.deepEqual(facts.files, [{ path, digest: digest(source), language: 'rust' }]);
  const target = facts.symbols.find(row => row.name === 'target');
  const testCase = facts.symbols.find(row => row.name === 'reaches');
  assert.equal(testCase.test, true);
  assert.equal(testCase.startLine, 3);
  const call = facts.relations.find(edge => edge.kind === 'calls' && edge.source === testCase.id);
  assert.equal(call.target, target.id);
  assert.equal(Buffer.from(source).subarray(call.startByte, call.endByte).toString(), 'target');
  const missing = facts.unresolved.find(row => row.source === testCase.id);
  assert.equal(missing.name, 'unbound');
  assert.equal(Buffer.from(source).subarray(missing.startByte, missing.endByte).toString(), 'unbound');
  await assert.rejects(engine.index([]), /no admissible files/);
  assert.deepEqual(await engine.facts(), facts);
  await engine.index([{ path, source: 'pub fn replaced() {}' }]);
  assert.deepEqual((await engine.facts()).symbols.map(row => row.name), ['replaced']);
  engine.close();
  assert.throws(() => engine.facts(), { code: 'Closing' });
});

test('native status returns the retained census without graph rows and rejects selectors', async t => {
  const engine = new CodeEngine('fixture.project', 'fixture.worktree');
  t.after(() => engine.close());
  await assert.rejects(engine.selectProjectCodeV1('status', 1, 1), /no indexed generation/);
  const path = 'lib.rs';
  await engine.index([{ path, source: 'pub fn target() {}\npub fn caller() { target(); unbound(); }\n' }]);
  const facts = await engine.facts();
  const status = await engine.selectProjectCodeV1('status', 1, 1);
  assert.equal(status.state, 'not-required');
  assert.deepEqual(status.summary, {
    nodes: facts.symbols.length, edges: facts.relations.length, files: facts.files.length,
    pending: facts.unresolved.length, indexedLanguages: ['rust'], unverified: false,
  });
  for (const key of ['files', 'symbols', 'relations', 'unresolved']) assert.deepEqual(status[key], []);
  assert.equal(status.truncated, false);
  assert.throws(() => engine.selectProjectCodeV1('status', 1, 1, path), { code: 'InvalidArg' });
  assert.throws(() => engine.selectProjectCodeV1('status', 1, 1, undefined, 'target'), { code: 'InvalidArg' });
  await engine.index([{ path, source: 'pub fn replacement() {}\n' }]);
  const next = await engine.selectProjectCodeV1('status', 1, 1);
  assert.equal(next.summary.nodes, 1);
  assert.equal(next.summary.edges, 0);
  assert.equal(next.summary.pending, 0);
  engine.close();
  assert.throws(() => engine.selectProjectCodeV1('status', 1, 1), { code: 'Closing' });
});

test('retained TypeScript bindings refer to their own parser statement after target changes', async t => {
  const engine = new CodeEngine('fixture.project', 'fixture.worktree');
  t.after(() => engine.close());
  const path = 'use.ts';
  const statement = 'import {\n  first, second as other\n} from "./defs";';
  const source = '/* 😀 */ ' + statement + ' // comment\n';
  const bytes = Buffer.from(source);
  const target = { path: 'defs.ts', source: 'export function first() {}\nexport function second() {}\n' };
  await engine.index([target, { path, source }]);
  const bindings = async () => {
    const { imports } = await engine.facts(true);
    assert.deepEqual(imports.map(row => row.importedName), ['first', 'second']);
    for (const row of imports) {
      assert.equal(bytes.subarray(row.statementStart, row.statementEnd).toString(), statement);
      assert.equal(bytes.subarray(row.startByte, row.startByte + row.importedName.length).toString(), row.importedName);
    }
    return imports;
  };
  assert.ok((await bindings()).every(row => row.targetSymbol));
  await engine.indexRetained([{ ...target, source: target.source.replace('first', 'third') }], [{ path, digest: digest(source) }]);
  const [first, second] = await bindings();
  assert.equal(first.targetSymbol, undefined);
  assert.ok(second.targetSymbol);
});

test('retained indexing matches a full rebuild and rejects an invalid or cancelled replacement', async t => {
  const engine = new CodeEngine('fixture.project', 'fixture.worktree');
  const other = new CodeEngine('fixture.project', 'other.worktree');
  const cold = new CodeEngine('fixture.project', 'fixture.worktree');
  t.after(() => { engine.close(); other.close(); cold.close(); });
  const path = 'defs.ts';
  const source = 'export function greet() {}\n';
  const use = 'use.ts';
  const caller = 'import { greet } from "./defs";\nexport function invoke() { greet(); }\n';
  const edit = caller.replace('greet();', '    42 ;');
  const nextHead = 'b'.repeat(40);
  const initial = await engine.index([{ path, source }, { path: use, source: caller },
    { path: 'omit.ts', source: 'export function omit() {}' }], 'a'.repeat(40));
  const incumbent = await engine.facts(true);
  const keep = { path, digest: digest(source) };
  const changed = [{ path: use, source: edit }];
  await assert.rejects(other.indexRetained(changed, [keep]), /do not match the active generation/);
  await assert.rejects(engine.indexRetained(changed, [{ ...keep, digest: digest(edit) }]), /do not match the active generation/);
  assert.deepEqual(await engine.facts(true), incumbent);
  assert.throws(() => engine.indexRetained(changed, [{ path: use, digest: digest(caller) }]), /duplicate path/);
  const cancelled = engine.indexRetained(changed, [keep]);
  assert.throws(() => engine.facts(), /in-flight/);
  assert.equal(engine.cancel(), true);
  await assert.rejects(cancelled, { code: 'Cancelled' });
  assert.equal((await engine.impact(path, 'greet')).generation, initial.generation);
  assert.equal((await engine.impact(path, 'greet')).callers[0].name, 'invoke');
  assert.deepEqual(await engine.facts(true), incumbent);

  const updated = await engine.indexRetained(changed, [keep], nextHead);
  assert.equal(updated.headCommit, nextHead);
  assert.equal(updated.coverage.filesListed, 2);
  assert.deepEqual((await engine.impact(path, 'greet')).callers, []);
  const next = await engine.facts(true);
  await cold.index([{ path, source }, ...changed], nextHead);
  assert.deepEqual(await cold.facts(true), next);
});

const fact = {
  content: 'sqlite', entities: ['sqlite'], trust: 1, updatedAt: 1, retrievalCount: 0,
  fts: 1, jaccard: 1,
};

test('rankBatch returns MAP-C evidence in candidate order using millisecond timestamps', async () => {
  const year = 365 * 86_400_000;
  const now = 1 + year;
  const pending = rankBatch('sqlite', ['sqlite'], [
    fact,
    { ...fact, updatedAt: 0, retrievalCount: Number.MAX_SAFE_INTEGER },
    { ...fact, updatedAt: now + 1, trust: 0 },
  ], now);
  assert.ok(pending instanceof Promise);
  const [old, reinforced, untrusted] = await pending;
  assert.ok(Math.abs(old.rawCosine - 1) < 1e-14);
  assert.equal(old.decay, 0.5);
  assert.equal(old.reinforcement, 1);
  assert.equal(old.scoreMillionths, 500_000);
  assert.equal(reinforced.reinforcement, 1.5);
  assert.equal(reinforced.scoreMillionths, 1_500_000);
  assert.equal(untrusted.decay, 1);
  assert.equal(untrusted.score, 0);
  assert.deepEqual(await rankBatch('', [], [], now), []);
});

test('rankBatch keeps the decay floor even under maximum reinforcement', async () => {
  const now = 1 + 100 * 365 * 86_400_000;
  const [evidence] = await rankBatch('sqlite', ['sqlite'], [
    { ...fact, retrievalCount: Number.MAX_SAFE_INTEGER },
  ], now);
  assert.equal(evidence.decay, 0.1);
  assert.equal(evidence.reinforcement, 1.5);
  assert.equal(evidence.scoreMillionths, 150_000);
});

test('rankBatch refuses oversized and malformed inputs before queueing work', () => {
  const large = 'é'.repeat(8192);
  for (const args of [
    ['', [], new Array(33), 1],
    ['', new Array(65), [], 1],
    ['', [], [{ ...fact, entities: new Array(65) }], 1],
    [large, ['x'], [], 1],
    ['', [], [{ ...fact, content: large }], 1],
    ['x', [], Array(8).fill({ ...fact, content: large, entities: [] }), 1],
    ['', [], [], Infinity],
    ...[NaN, -1, 0.25, 2 ** 53].map(retrievalCount => ['', [], [{ ...fact, retrievalCount }], 1]),
    ...['fts', 'jaccard', 'trust', 'updatedAt'].map(key => ['', [], [{ ...fact, [key]: NaN }], 1]),
  ]) {
    assert.throws(() => rankBatch(...args), { code: 'InvalidArg' });
  }
});

test('rankBatch yields to callbacks queued for the same event-loop phase', async () => {
  const events = [];
  const ranking = immediate()
    .then(() => rankBatch('sqlite', ['sqlite'], Array(32).fill(fact), 1))
    .then(result => {
      events.push('ranking');
      return result;
    });
  const callback = immediate().then(() => events.push('event loop'));
  const [results] = await Promise.all([ranking, callback]);
  assert.deepEqual(events, ['event loop', 'ranking']);
  assert.equal(results.length, 32);
});

test('rankBatch bounds outstanding work and releases capacity after cancellation', async () => {
  const controller = new AbortController();
  const batch = Array(32).fill(fact);
  const first = rankBatch('sqlite', [], batch, 1, controller.signal);
  const second = rankBatch('sqlite', [], batch, 1);
  assert.throws(() => rankBatch('', [], [], 1), { code: 'QueueFull' });
  controller.abort();
  await assert.rejects(first, { code: 'Cancelled' });
  await assert.rejects(rankBatch('sqlite', [], batch, 1, controller.signal), { code: 'Cancelled' });
  assert.equal((await rankBatch('sqlite', [], batch, 1)).length, 32);
  assert.equal((await second).length, 32);
});

test('rankBatch preserves MAP-C query roles, entity deduplication and fused scoring', async () => {
  const [evidence] = await rankBatch('Grüße 東京 naïve café', ['SQLite', '東京'], [{
    ...fact,
    content: '東京 café src/lib.rs',
    entities: ['sqlite', 'SQLite', '東京'],
    trust: 0.79,
    fts: 0.625,
    jaccard: 0.25,
    retrievalCount: 7,
  }], 1 + 365 * 86_400_000);
  assert.deepEqual(evidence, {
    rawCosine: 0.8533974202512957,
    holographic: 0.9266987101256479,
    decay: 0.5,
    reinforcement: 1.0415888308335968,
    score: 0.24809479074101395,
    scoreMillionths: 248095,
  });
});

test('rankBatch sorts entities and deduplicates by case while retaining significant spaces', async () => {
  const entities = ['foo', 'bar', 'baz'];
  const candidates = [
    { ...fact, content: 'context', entities },
    { ...fact, content: 'context', entities: ['BAZ', 'bar', 'foo', 'FOO'] },
    { ...fact, content: 'context', entities: [...entities, ' foo '] },
  ];
  const ranked = await rankBatch('context', entities, candidates, 1);
  assert.deepEqual(await rankBatch('context', entities.toReversed(), candidates, 1), ranked);
  assert.deepEqual(ranked[1], ranked[0]);
  assert.ok(ranked[2].scoreMillionths < ranked[0].scoreMillionths);
});

test('rankBatch lowercases uppercase Greek sigma without folding final sigma', async () => {
  const candidates = ['ΟΣ', 'οσ', 'ος'].map(content => ({ ...fact, content, entities: [] }));
  const [exact, lowercase, finalSigma] = await rankBatch('ΟΣ', [], candidates, 1);
  assert.deepEqual(lowercase, exact);
  assert.ok(finalSigma.scoreMillionths < exact.scoreMillionths);
});
