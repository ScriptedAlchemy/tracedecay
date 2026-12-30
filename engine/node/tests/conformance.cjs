const assert = require('node:assert/strict');
const { createHook } = require('node:async_hooks');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { getEventListeners, once } = require('node:events');
const { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { setImmediate: immediate, setTimeout: delay } = require('node:timers/promises');
const { promiseHooks } = require('node:v8');
const { Worker } = require('node:worker_threads');

const addon = process.env.TRACEDECAY_ENGINE_ADDON;
assert.ok(addon, 'Set TRACEDECAY_ENGINE_ADDON to the Bazel-built .node file');
const { CodeEngine, rankBatch } = require(resolve(addon));

const digest = source => 'sha256:' + createHash('sha256').update(source).digest('hex');

function indexWorkers() {
  if (process.platform !== 'linux') return [];
  return readdirSync('/proc/self/task').flatMap(id => {
    try {
      const name = readFileSync('/proc/self/task/' + id + '/comm', 'utf8').trim();
      return name.startsWith('tracedecay-') ? [name] : [];
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
      return [];
    }
  });
}

/** Linux still lists a joined thread for a few milliseconds while it exits. */
async function settledWorkers(count) {
  const deadline = Date.now() + 5000;
  while (indexWorkers().length > count && Date.now() < deadline) await delay(5);
  return indexWorkers();
}

test('a memory limit below one worker refuses indexing work with its reason', () => {
  const script = `
    const { CodeEngine } = require(process.argv[1]);
    const files = [{ path: 'lib.rs', source: 'pub fn target() {}' }];
    (async () => {
      const engine = new CodeEngine('fixture.memory', 'checkout');
      const answers = [];
      for (const call of ['index', 'outline', 'declarationNames']) {
        answers.push(await engine[call](files).then(() => 'done', error => error.message));
      }
      engine.close();
      process.stdout.write(JSON.stringify(answers));
    })();
  `;
  const answers = limit => JSON.parse(execFileSync(process.execPath, ['-e', script, resolve(addon)], {
    encoding: 'utf8', env: { ...process.env, TRACEDECAY_RESIDENT_MEMORY_LIMIT_BYTES: String(limit) },
  }));
  const worker = 640 * 1024 * 1024;
  assert.deepEqual(answers(worker), ['done', 'done', 'done']);
  const refusal = 'code-index worker admission needs 134217728 scratch bytes after non-worker headroom, but only 671088639 total bytes are available';
  assert.deepEqual(answers(worker - 1), [refusal, refusal, refusal]);
});

if (process.platform === 'linux') {
  test('supplied sources release the indexing thread before the engine becomes idle', async t => {
    const before = indexWorkers();
    const samples = { before: before.length, unopened: [], indexed: [], closed: [] };
    const file = { path: 'lib.rs', source: 'pub fn target() {}' };
    for (let cycle = 0; cycle < 3; cycle++) {
      const engine = new CodeEngine('fixture.workers', 'checkout');
      try {
        samples.unopened.push(indexWorkers().length);
        assert.deepEqual(indexWorkers(), before);
        const indexed = await engine.index([file]);
        const workers = await settledWorkers(before.length);
        samples.indexed.push(workers.length);
        assert.deepEqual(workers, before);
        assert.equal((await engine.impact(file.path, 'target')).generation, indexed.generation);
      } finally {
        engine.close();
      }
      const closed = await settledWorkers(before.length);
      samples.closed.push(closed.length);
      assert.deepEqual(closed, before);
    }
    t.diagnostic(JSON.stringify({ workers: samples }));
  });

  // Forty cycles on Linux x64 peaked 94 to 109 MiB above the loaded addon and
  // kept 3 to 16 MiB after close. Without the allocator release, later cycles
  // peaked as high as 166 MiB and close kept 88 to 164 MiB.
  test('a full sample stays within its memory bound and close returns its memory and handles', t => {
    const probe = join(__dirname, 'support/resources.cjs');
    const report = JSON.parse(execFileSync(process.execPath, ['--expose-gc', probe, '2'], { encoding: 'utf8' }));
    assert.equal(report.sourceBytes, 1024 * 1024);
    const [{ baselineKiB }] = report.samples;
    const growth = report.samples.map(sample => ({
      peakMiB: (sample.baselineKiB + sample.peakKiB - baselineKiB) / 1024,
      closedMiB: (sample.closedKiB - baselineKiB) / 1024,
    }));
    t.diagnostic(JSON.stringify({ baselineKiB, growth, closeMs: report.samples.map(sample => sample.closeMs) }));
    for (const [cycle, sample] of report.samples.entries()) {
      assert.equal(sample.openWorkers, 0);
      assert.equal(sample.closedWorkers, 0);
      assert.deepEqual(sample.closedDescriptors, report.before);
      assert.ok(growth[cycle].peakMiB < 144, JSON.stringify(growth));
      assert.ok(growth[cycle].closedMiB < 48, JSON.stringify(growth));
    }
  });
}

test('a terminated worker releases an unsettled replacement and the next engine works', async () => {
  const before = indexWorkers();
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const { CodeEngine } = require(workerData.addon);
    const { readFileSync, readdirSync } = require('node:fs');
    const { setTimeout: delay } = require('node:timers/promises');
    ${indexWorkers.toString()}
    ${settledWorkers.toString()}
    (async () => {
      const engine = new CodeEngine('fixture.worker-teardown', 'checkout');
      await engine.index([{ path: 'lib.rs', source: 'pub fn initial() {}' }]);
      const idle = await settledWorkers(workerData.before);
      const pending = engine.index([{ path: 'lib.rs', source: 'pub fn replacement() {}' }]);
      if (!(pending instanceof Promise)) throw Error('replacement did not return a promise');
      // Keep settlement off the event loop until the parent terminates this worker.
      parentPort.postMessage({ state: 'admitted', idle });
      if (Atomics.wait(workerData.gate, 0, 0, 5000) === 'timed-out') {
        throw Error('missing termination');
      }
    })().catch(error => {
      setImmediate(() => { throw error; });
    });
  `, { eval: true, workerData: { addon: resolve(addon), gate, before: before.length } });
  try {
    assert.deepEqual(
      await once(worker, 'message', { signal: AbortSignal.timeout(5000) }),
      [{ state: 'admitted', idle: before }],
    );
    if (process.platform === 'linux') {
      // The root joins before JS settlement, which the worker has blocked.
      // It can still be running at admission but there is at most one.
      assert.ok(indexWorkers().length <= before.length + 1);
    }
    await worker.terminate();
    if (process.platform === 'linux') {
      assert.deepEqual(await settledWorkers(before.length), before);
    }
  } finally {
    await worker.terminate();
  }

  const engine = new CodeEngine('fixture.worker-teardown.after', 'checkout');
  try {
    const path = 'lib.rs';
    const indexed = await engine.index([{ path, source: 'pub fn fresh() {}' }]);
    assert.equal((await engine.impact(path, 'fresh')).generation, indexed.generation);
  } finally {
    engine.close();
  }
});

test('impact and project symbols exclude attributes while keeping same-named declarations', async t => {
  const engine = new CodeEngine('fixture.attributes', 'fixture.worktree');
  t.after(() => engine.close());
  const path = 'src/lib.rs';
  await engine.index([{ path, source: '#[cfg(test)]\n#[test]\nfn check() {}\nfn test() {}\n' }]);
  const file = await engine.impact(path);
  const outline = await engine.selectProjectCodeV1('symbols', 10, 1, path);
  assert.deepEqual(file.symbols.map(row => row.name).sort(), ['check', 'test']);
  assert.deepEqual(outline.symbols.map(row => row.name).sort(), ['check', 'test']);
  assert.equal((await engine.impact(path, 'cfg')).selection, 'symbol_not_found');
  assert.equal((await engine.impact(path, 'test')).selection, 'symbol');
});

test('sealed impact follows a saved worktree edit while HEAD stays fixed', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tracedecay-engine-node-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' },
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
  assert.equal(first.coverage.filesIndexed, 3);
  assert.equal(first.coverage.filesUnsupported, 1);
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
  assert.equal((await engine.impact('src/notes.unknown')).selection, 'file_not_indexed');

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

  // Both generation slots must stay live until the interrupted replacement retires.
  engine.beginSample();
  await engine.index(read(), head);
  const closing = engine.index([...read(), ...extraRows], head);
  engine.close();
  engine.close();
  assert.equal(engine.cancel(), false);
  assert.throws(() => engine.endSample(), /in-flight/);
  assert.throws(() => engine.facts(), { code: 'Closing' });
  await assert.rejects(closing, { code: 'Cancelled' });
  assert.throws(() => engine.endSample(), { code: 'Closing' });
  assert.throws(() => engine.impact('src/lib.rs'), { code: 'Closing' });
  assert.throws(() => engine.index(read()), { code: 'Closing' });
  assert.equal(engine.cancel(), false);
  engine.close();
});

test('a rejected request releases admission before another job or close', async () => {
  const engine = new CodeEngine('fixture.admission', 'fixture.worktree');
  assert.throws(() => engine.impact('../outside.rs'), { code: 'InvalidArg' });
  assert.equal(engine.cancel(), false);
  await engine.index([{ path: 'unit.rs', source: 'pub fn restored() {}' }]);
  engine.beginSample();
  engine.endSample();
  engine.close();
  assert.throws(() => engine.beginSample(), { code: 'Closing' });
  assert.equal(engine.cancel(), false);
});

test('keeping only the promise lets an admitted engine job finish', () => {
  const report = execFileSync(process.execPath, ['--expose-gc', '-e', `
    const { CodeEngine } = require(process.argv[1]);
    const files = Array.from({ length: 32 }, (_, i) => ({
      path: 'source' + i + '.ts', source: 'export const value' + i + ' = 1;',
    }));
    const pending = new CodeEngine('fixture.owner', 'checkout').index(files);
    global.gc();
    pending.then(result => process.stdout.write(JSON.stringify(result.generation)));
  `, resolve(addon)], { encoding: 'utf8' });
  assert.ok(JSON.parse(report));
});

test('close during source capture cancels the admitted job and prevents reuse', async () => {
  const engine = new CodeEngine('fixture.capture', 'checkout');
  await engine.index([{ path: 'a.ts', source: 'export const a = 1;' }]);
  const pending = engine.index([{
    path: 'b.ts',
    get source() {
      engine.close();
      return 'export const b = 2;';
    },
  }]);
  await assert.rejects(pending, { code: 'Cancelled' });
  assert.throws(() => engine.facts(), { code: 'Closing' });
});

test('cancelling a queued replacement preserves the saved generation and retries', async t => {
  const engine = new CodeEngine('fixture.queued-cancel', 'checkout');
  t.after(() => engine.close());
  const path = 'lib.rs';
  const saved = await engine.index([{ path, source: 'pub fn saved() {}' }]);
  let cancelOutcome;
  const hook = createHook({
    init(_, type) {
      if (type !== 'PROMISE') return;
      hook.disable();
      // Cancel after admission but before the native worker can run.
      cancelOutcome = engine.cancel();
    },
  });
  let pending;
  hook.enable();
  try {
    pending = engine.index([{ path, source: 'pub fn discarded() {}' }]);
  } finally {
    hook.disable();
  }
  assert.equal(cancelOutcome, true);
  await assert.rejects(pending, { code: 'Cancelled' });
  const preserved = await engine.impact(path);
  assert.equal(preserved.generation, saved.generation);
  assert.equal(preserved.symbols[0].name, 'saved');
  const retried = await engine.index([{ path, source: 'pub fn retried() {}' }]);
  assert.notEqual(retried.generation, saved.generation);
  assert.equal((await engine.impact(path)).symbols[0].name, 'retried');
});

test('coverage snapshots stay isolated and restore original generation after a sample', async t => {
  const engine = new CodeEngine('fixture.coverage', 'checkout');
  t.after(() => engine.close());
  const oversized = 'x'.repeat(1024 * 1024 + 1);
  const omissions = ['oversized-é.rs', 'oversized-雪.rs'];
  const indexed = await engine.index([
    { path: 'lib.rs', source: 'pub fn target() {}' },
    { path: omissions[1], source: oversized },
    { path: omissions[0], source: oversized },
    { path: 'notes.unknown', source: 'unsupported' },
  ]);
  const originalGeneration = indexed.generation;
  const savedCoverage = structuredClone(indexed.coverage);
  assert.equal(indexed.coverage.notRead.length, 2);
  assert.deepEqual(indexed.coverage.notRead.map(row => row.path), omissions);

  indexed.coverage.notRead[0].path = 'mutated.rs';
  indexed.coverage.notRead.reverse();
  indexed.coverage.notRead.push({ path: 'injected.rs', reason: 'mutated' });
  const beforeSample = await engine.impact('lib.rs');
  assert.equal(beforeSample.generation, originalGeneration);
  assert.deepEqual(beforeSample.coverage, savedCoverage);

  engine.beginSample();
  const sampled = await engine.index([
    { path: 'sample.unknown', source: 'unsupported' },
    { path: 'sample.rs', source: oversized },
  ]);
  assert.equal(sampled.coverage.filesIndexed, 0);
  assert.deepEqual(sampled.coverage.notRead.map(row => row.path), ['sample.rs']);
  assert.deepEqual(sampled.coverage, (await engine.impact('sample.unknown')).coverage);
  engine.endSample();

  const restored = await engine.impact('lib.rs');
  assert.equal(restored.generation, originalGeneration);
  assert.deepEqual(restored.coverage.notRead.map(row => row.path), omissions);
  assert.deepEqual([
    restored.coverage.filesListed,
    restored.coverage.filesIndexed,
    restored.coverage.filesUnsupported,
  ], [4, 1, 1]);
  assert.deepEqual(restored.coverage, savedCoverage);
});

test('supplied sources produce symbols across the lite, medium and full grammar tiers', async t => {
  const engine = new CodeEngine('fixture.grammars', 'fixture.worktree');
  t.after(() => engine.close());
  await engine.index([
    { path: 'package.json', source: '{"name":"fixture"}\n' },
    { path: 'worker.rb', source: 'def greet\n  42\nend\n' },
    { path: 'Sample.hs', source: 'module Sample where\nproject x = x\n' },
  ]);
  const { symbols } = await engine.facts();
  for (const [path, name] of [['package.json', 'name'], ['worker.rb', 'greet'], ['Sample.hs', 'project']]) {
    assert.ok(symbols.some(row => row.path === path && row.name === name), path);
  }
});

test('declaration discovery uses native parsers without replacing a sealed graph', async t => {
  const engine = new CodeEngine('fixture.discovery', 'checkout');
  t.after(() => engine.close());
  const target = { path: 'src/lib.rs', source: 'pub fn keep() {}' };
  await engine.index([target]);
  const before = await engine.impact(target.path);
  const rows = await engine.declarationNames([
    { path: 'read.py', source: 'def read_receipt():\n    pass\n' },
    { path: 'noise.ts', source: '// function readReceipt() {}\n' },
    { path: 'reader.ts', source: 'export class Reader { readReceipt() {} }' },
    { path: 'plain.unknown', source: 'function notParsed() {}' },
  ]);
  assert.deepEqual(rows.map(row => [row.path, row.language, row.names]), [
    ['noise.ts', 'typescript', []], ['plain.unknown', undefined, []],
    ['read.py', 'python', ['read_receipt']], ['reader.ts', 'typescript', ['Reader', 'readReceipt']],
  ]);
  assert.throws(() => engine.declarationNames([{ ...target, path: '../lib.rs' }]), { code: 'InvalidArg' });
  assert.throws(() => engine.declarationNames(new Array(513)), { code: 'InvalidArg' });
  const [oversized] = await engine.declarationNames([{ ...target, source: 'a'.repeat(1_048_577) }]);
  assert.deepEqual([oversized.path, oversized.partial, oversized.names], [target.path, true, []]);
  const pending = engine.declarationNames(Array.from({ length: 64 }, (_, i) =>
    ({ path: 'f' + i + '.ts', source: 'export function read() {}\n'.repeat(250) })));
  assert.throws(() => engine.index([target]), /in-flight/);
  assert.equal(engine.cancel(), true);
  await assert.rejects(pending, { code: 'Cancelled' });
  assert.deepEqual(await engine.impact(target.path), before);
});

test('admission rejects invalid and oversized source rosters', async t => {
  const engine = new CodeEngine('fixture.project', 'fixture.worktree');
  t.after(() => engine.close());
  for (const path of ['../escape.rs', '/abs.rs', 'C:/abs.rs', 'src\\escape.rs', 'src//escape.rs']) {
    assert.throws(() => engine.index([{ path, source: '' }]), { code: 'InvalidArg' });
  }
  assert.throws(() => engine.index(new Array(513)), { code: 'InvalidArg' });
  assert.throws(() => engine.index([
    { path: 'src/lib.rs', source: 'fn first() {}' },
    { path: 'src/lib.rs', source: 'fn second() {}' },
  ]), { code: 'InvalidArg' });
  await assert.rejects(engine.index([]), /no admissible files/);
  const indexed = await engine.index([{ path: 'src/lib.rs', source: 'fn first() {}' }]);
  assert.equal(indexed.coverage.filesIndexed, 1);
  assert.equal((await engine.impact('src/lib.rs')).selection, 'file');
});

test('retained bytes share the roster limit and refusal leaves the active files readable', async t => {
  const engine = new CodeEngine('fixture.budget', 'checkout');
  t.after(() => engine.close());
  const target = { path: 'z.rs', source: 'fn target() {}' };
  await engine.index([target]);
  const keep = [{ path: target.path, digest: digest(target.source) }];
  const before = await engine.impact(target.path, 'target');
  const block = 'x'.repeat(1024 * 1024);
  const additions = Array.from({ length: 8 }, (_, i) => ({ path: i + '.unknown', source: block }));
  await assert.rejects(engine.indexRetained(additions, keep), /8 MiB roster limit/);
  assert.deepEqual(await engine.impact(target.path, 'target'), before);
  additions[0].source = block.slice(target.source.length);
  const restored = await engine.indexRetained(additions, keep);
  assert.equal(restored.coverage.filesUnsupported, 8);
  assert.deepEqual((await engine.impact(target.path, 'target')).symbols, before.symbols);
});

test('a roster with no readable source explains every file and stays usable', async t => {
  const engine = new CodeEngine('fixture.unread', 'checkout');
  t.after(() => engine.close());
  const target = { path: 'lib.rs', source: 'pub fn target() {}' };
  const notes = { path: 'notes.unknown', source: 'plain text' };
  const head = 'a'.repeat(40);
  const first = await engine.index([target], head);
  const unread = await engine.index([notes, { ...target, source: ' '.repeat(1_048_577) }], head);
  assert.notEqual(unread.generation, first.generation);
  assert.equal(unread.headCommit, head);
  assert.deepEqual(unread.coverage.notRead, [{ path: target.path, reason: 'source exceeds the 1 MiB file limit' }]);
  assert.deepEqual([unread.coverage.filesListed, unread.coverage.filesIndexed, unread.coverage.filesUnsupported], [2, 0, 1]);

  // No row of the replaced generation can answer for the unread file.
  const { notRead, ...rows } = await engine.facts();
  assert.deepEqual(notRead, []);
  for (const list of Object.values(rows)) assert.deepEqual(list, []);
  const impact = await engine.impact(target.path);
  assert.deepEqual([impact.generation, impact.selection, impact.sourceDigest],
    [unread.generation, 'file_not_indexed', undefined]);
  assert.equal((await engine.syntax(target.path)).state, 'not-indexed');
  const status = await engine.selectProjectCodeV1('status', 1, 1);
  assert.deepEqual([status.state, status.summary.files], ['not-required', 0]);
  assert.equal((await engine.selectProjectCodeV1('symbols', 1, 1, target.path)).state, 'unavailable');

  const next = await engine.indexRetained([target], [{ path: notes.path, digest: digest(notes.source) }], head);
  assert.equal(next.coverage.filesIndexed, 1);
  assert.deepEqual((await engine.facts()).symbols.map(row => row.name), ['target']);
});

test('depth cuts preserve later callers and clear on a shallow edit', async t => {
  const engine = new CodeEngine('fixture.depth', 'fixture.worktree');
  t.after(() => engine.close());
  const path = 'src/deep.rs';
  for (const [levels, partial] of [[1500, 1], [4, 0]]) {
    const expression = '('.repeat(levels) + '1' + ' + 1)'.repeat(levels);
    const source = [
      '// λ',
      'fn deep() { let a = ' + expression + '; }',
      'fn after() { target(); }',
      'fn target() {}',
      '',
    ].join('\r\n');
    const indexed = await engine.index([{ path, source }]);
    assert.equal(indexed.coverage.filesPartial, partial);
    const facts = await engine.facts();
    assert.deepEqual(
      facts.symbols.map(row => [row.name, row.startLine]).sort((a, b) => a[1] - b[1]),
      [['deep', 2], ['after', 3], ['target', 4]],
    );
    const impact = await engine.impact(path, 'target');
    assert.deepEqual(impact.callers, [{ path, name: 'after', line: 3 }]);
  }
});

test('Python scanner limits preserve later syntax offsets and clear after an edit', async t => {
  const engine = new CodeEngine('fixture.scanner', 'fixture.worktree');
  t.after(() => engine.close());
  const path = 'src/widths.py';
  for (const widths of [381, 380]) {
    const comments = Array.from({ length: widths }, (_, i) => ' '.repeat(i) + '# λ');
    const source = [...comments, 'def after():', '    return 1', ''].join('\r\n');
    const indexed = await engine.index([{ path, source }]);
    assert.deepEqual(indexed.partialPaths, widths > 380 ? [path] : []);
    const facts = await engine.facts();
    assert.deepEqual(facts.symbols.map(row => [row.name, row.startLine]), [['after', widths + 1]]);
    const syntax = await engine.syntax(path);
    assert.deepEqual([syntax.state, syntax.digest], ['rows', digest(source)]);
    const start = Buffer.byteLength(source.slice(0, source.indexOf('after')));
    const spans = [];
    for (let i = 0; i < syntax.nodes.length; i += 5) {
      if (syntax.names[syntax.nodes[i] >>> 1] === 'identifier') {
        spans.push([syntax.nodes[i + 2], syntax.nodes[i + 3]]);
      }
    }
    assert.deepEqual(spans, [[start, start + 5]]);
  }
});

test('syntax rows preserve UTF-8 spans, field labels, and malformed recovery', async t => {
  const engine = new CodeEngine('fixture.syntax-rows', 'fixture.worktree');
  t.after(() => engine.close());
  const sources = {
    'lib.rs': '// λ\nfn add(x: i32) -> i32 { x + 1 }',
    'a.py': 'if True\n    pass\n',
  };
  await engine.index(Object.entries(sources).map(([path, source]) => ({ path, source })));

  const decodedRows = result => {
    const nodes = Array.from(result.nodes);
    assert.equal(nodes.length % 5, 0);
    return Array.from({ length: nodes.length / 5 }, (_, row) => {
      const at = row * 5;
      return [
        result.names[nodes[at] >>> 1],
        result.names[nodes[at + 1]],
        Boolean(nodes[at] & 1),
        nodes[at + 2],
        nodes[at + 3],
        nodes[at + 4],
      ];
    });
  };

  const rust = await engine.syntax('lib.rs');
  assert.deepEqual([rust.state, rust.digest], ['rows', digest(sources['lib.rs'])]);
  assert.deepEqual(rust.names, [
    '', 'source_file', 'line_comment', 'function_item', 'fn', 'identifier', 'name',
    'parameters', 'parameter', 'pattern', 'primitive_type', 'type', 'return_type',
    'block', 'body', 'binary_expression', 'left', '+', 'operator', 'integer_literal',
    'right',
  ]);
  assert.deepEqual(decodedRows(rust), [
    ['source_file', '', true, 0, 37, 15],
    ['line_comment', '', true, 0, 5, 2],
    ['function_item', '', true, 6, 37, 15],
    ['fn', '', false, 6, 8, 4],
    ['identifier', 'name', true, 9, 12, 5],
    ['parameters', 'parameters', true, 12, 20, 9],
    ['parameter', '', true, 13, 19, 9],
    ['identifier', 'pattern', true, 13, 14, 8],
    ['primitive_type', 'type', true, 16, 19, 9],
    ['primitive_type', 'return_type', true, 24, 27, 10],
    ['block', 'body', true, 28, 37, 15],
    ['binary_expression', '', true, 30, 35, 15],
    ['identifier', 'left', true, 30, 31, 13],
    ['+', 'operator', false, 32, 33, 14],
    ['integer_literal', 'right', true, 34, 35, 15],
  ]);

  const python = await engine.syntax('a.py');
  assert.deepEqual([python.state, python.digest], ['rows', digest(sources['a.py'])]);
  assert.deepEqual(python.names, ['', 'module', 'ERROR', 'if', 'true', 'identifier']);
  assert.deepEqual(decodedRows(python), [
    ['module', '', true, 0, 17, 5],
    ['ERROR', '', true, 0, 16, 5],
    ['if', '', false, 0, 2, 3],
    ['true', '', true, 3, 7, 4],
    ['identifier', '', true, 12, 16, 5],
  ]);
});

test('syntax rows keep subtrees and new field names across page boundaries', async t => {
  const engine = new CodeEngine('fixture.syntax-pages', 'fixture.worktree');
  t.after(() => engine.close());
  const prefix = 'pass\n'.repeat(127);
  const examples = [
    ['below.py', prefix, 255, [6, 0, 630, 634, 255]],
    ['at.py', prefix + '# end\n', 256, [9, 0, 635, 640, 256]],
    ['above.py', prefix + 'pass\n', 257, [5, 0, 635, 639, 257, 6, 0, 635, 639, 257]],
    ['late.py', prefix + 'pass\nx = 42\n', 261, [13, 7, 640, 641, 260, 17, 9, 644, 646, 261]],
  ];
  await engine.index(examples.map(([path, source]) => ({ path, source })));
  for (const [path, source, count, tail] of examples) {
    const { state, names, nodes } = await engine.syntax(path);
    assert.equal(state, 'rows', path);
    assert.equal(nodes.length, count * 5, path);
    assert.deepEqual([...nodes.slice(0, 5)], [3, 0, 0, source.length, count], path);
    assert.deepEqual([...nodes.slice(-tail.length)], tail, path);
    assert.deepEqual(names.slice(0, 4), ['', 'module', 'pass_statement', 'pass']);
    if (path === 'at.py') assert.equal(names[4], 'comment');
    if (path === 'late.py') {
      assert.deepEqual(names.slice(4), [
        'expression_statement', 'assignment', 'identifier', 'left', 'integer', 'right',
      ]);
    }
  }
});

test('a file that ends in a grammar\'s unspelled terminator is indexed as damaged', async t => {
  const engine = new CodeEngine('fixture.unspelled', 'fixture.worktree');
  t.after(() => engine.close());
  // Go inserts a NUL after the first error here, and its name is empty in C.
  const source = 'src/factory.rs::<Builder as From<fn() -> u8>>::from';
  const paths = ['a.go', 'go.mod'];
  const { coverage, partialPaths } = await engine.index(paths.map(path => ({ path, source })));
  assert.deepEqual([coverage.filesIndexed, coverage.notRead, partialPaths], [2, [], paths]);
});

test('syntax rows are preorder with nested spans, fields and operators', async t => {
  const engine = new CodeEngine('fixture.syntax-preorder', 'fixture.worktree');
  t.after(() => engine.close());
  const sources = {
    'add.rs': 'fn add(a: u8) -> u8 { a + 1 }',
    'missing.rs': 'struct A { x: }',
    'a.cs': 'class A {}',
  };
  await engine.index(Object.entries(sources).map(([path, source]) => ({ path, source })));

  const { names, nodes } = await engine.syntax('add.rs');
  const count = nodes.length / 5;
  const row = at => nodes.subarray(at * 5, at * 5 + 5);
  const spelled = Array.from({ length: count }, (_, at) => {
    const [kind, field, start, end] = row(at);
    return [names[kind >>> 1], names[field], sources['add.rs'].slice(start, end)].join('|');
  });
  assert.ok(spelled.includes('binary_expression||a + 1'));
  assert.ok(spelled.includes('+|operator|+'));
  assert.ok(!spelled.some(text => text.endsWith('|{')));
  assert.equal(row(0)[4], count);
  for (let at = 0; at < count; at++) {
    const [, , start, end, after] = row(at);
    assert.ok(at < after && after <= count);
    for (let inner = at + 1; inner < after; inner++) {
      const child = row(inner);
      assert.ok(start <= child[2] && child[3] <= end && child[4] <= after);
    }
  }

  // A missing type keeps its field and has no width.
  const missing = await engine.syntax('missing.rs');
  assert.equal(missing.nodes.length, 8 * 5);
  const last = missing.nodes.subarray(7 * 5);
  assert.deepEqual([missing.names[last[0] >>> 1], last[0] % 2, missing.names[last[1]]], ['MISSING', 1, 'type']);
  assert.deepEqual([...last.subarray(2)], [13, 13, 8]);

  assert.ok((await engine.syntax('a.cs')).names.includes('class_declaration'));
});

test('a tree past the row limit returns no prefix', async t => {
  const engine = new CodeEngine('fixture.syntax-limit', 'fixture.worktree');
  t.after(() => engine.close());
  // The module, two rows per statement and one per comment.
  const source = 'a\n'.repeat(199_999) + '# b\n';
  await engine.index([{ path: 'at.py', source }, { path: 'past.py', source: source + '# c\n' }]);
  const whole = await engine.syntax('at.py');
  assert.deepEqual([whole.state, whole.nodes.length], ['rows', 400_000 * 5]);
  const past = await engine.syntax('past.py');
  assert.deepEqual([past.state, past.digest, past.names, past.nodes.length], ['too-large', undefined, [], 0]);
});

test('Objective-C blocks past the document limit are refused before parsing', async t => {
  const engine = new CodeEngine('fixture.objc-limit', 'fixture.worktree');
  t.after(() => engine.close());
  const nested = '{-'.repeat(5000);
  const quoted = `/* ${nested} */\n// ${nested}\nconst char *text = "${nested}";`;
  const { coverage, partialPaths } = await engine.index([
    { path: 'deep.m', source: nested }, { path: 'quoted.m', source: quoted },
  ]);
  assert.deepEqual(coverage.notRead, [{ path: 'deep.m', reason: 'parser work limit exceeded' }]);
  assert.deepEqual(partialPaths, []);
  assert.equal((await engine.syntax('deep.m')).state, 'not-indexed');
  const { state, nodes, names } = await engine.syntax('quoted.m');
  assert.deepEqual([state, nodes[3], names.includes('ERROR')], ['rows', quoted.length, false]);
});

test('Elixir reads past leading blank lines and stops where its scanner would not', async t => {
  const engine = new CodeEngine('fixture.elixir', 'fixture.worktree');
  t.after(() => engine.close());
  const prefix = '  \r\n'.repeat(16_384);
  const sources = {
    'tiny.ex': `${prefix}  defmodule Tiny do end\n`,
    'blank.ex': prefix,
    'next.ex': 'defmodule Next do end',
    // Every newline inside the run scans the rest of it.
    'run.ex': `a\n${'  \n'.repeat(16_384)}b\n`,
  };
  const { coverage } = await engine.index(Object.entries(sources).map(([path, source]) => ({ path, source })));
  assert.deepEqual(coverage.notRead, [{ path: 'run.ex', reason: 'parser work limit exceeded' }]);
  assert.equal((await engine.syntax('run.ex')).state, 'not-indexed');
  for (const [path, start, line] of [['tiny.ex', prefix.length + 2, 16_385], ['next.ex', 0, 1]]) {
    const { names, nodes } = await engine.syntax(path);
    const at = [...nodes.keys()].find(at => at % 5 === 0 && names[nodes[at] >>> 1] === 'call');
    assert.deepEqual([...nodes.subarray(at + 2, at + 4)], [start, start + 21], path);
    const symbols = (await engine.facts()).symbols.filter(row => row.path === path);
    assert.deepEqual(symbols.map(row => row.startLine), [line], path);
  }
  assert.equal((await engine.syntax('blank.ex')).nodes.length, 5);
});

test('files past the transfer budget leave their siblings whole and are named', async t => {
  const engine = new CodeEngine('fixture.transfer', 'checkout');
  t.after(() => engine.close());
  // Even without signatures, 15,000 functions at 256 bytes plus two
  // names of at least 190 bytes each exceed the 8 MiB facts budget.
  const largeFiles = 10;
  const files = Array.from({ length: largeFiles }, (_, file) => ({ path: `large${file}.rs`,
    source: Array.from({ length: 1500 }, (_, row) => `fn f${file}_${row}_${'a'.repeat(190)}() {}`).join('\n') }));
  files.push({ path: 'small.rs', source: 'pub fn small() {}\nfn caller() { small(); }' });
  const { coverage } = await engine.index(files);
  assert.equal(coverage.filesIndexed, files.length);
  assert.deepEqual(coverage.notRead, []);
  const facts = await engine.facts();
  const kept = facts.files.map(row => row.path), left = facts.notRead.map(row => row.path);
  assert.ok(left.length > 0 && left.length < largeFiles,
    `expected partial transfer, kept ${kept.length} files and omitted ${left.length}`);
  assert.ok(kept.includes('small.rs'));
  assert.deepEqual([...kept, ...left].sort(), files.map(row => row.path).sort());
  for (const { reason } of facts.notRead) assert.match(reason, /8 MiB transfer budget/);
  for (const path of kept.filter(path => path !== 'small.rs')) {
    assert.equal(facts.symbols.filter(row => row.path === path && row.kind === 'function').length, 1500);
  }
  const ids = new Set(facts.symbols.map(row => row.id));
  assert.ok(facts.symbols.every(row => kept.includes(row.path)));
  assert.ok(facts.relations.every(edge => ids.has(edge.source) && ids.has(edge.target)));
  assert.ok(facts.relations.some(edge => edge.kind === 'calls'));
  assert.deepEqual(await engine.facts(), facts);
  // Only this transfer was limited. The generation still answers for the file.
  assert.equal((await engine.impact(left[0])).selection, 'file');
});

test('failed jobs reject cancellation while their promises settle', async t => {
  const engine = new CodeEngine('fixture.failures', 'checkout');
  t.after(() => engine.close());

  // A rejection handler runs after N-API releases the job. Observe the
  // settlement itself to exercise the interval before that release.
  async function rejected(pending, reason) {
    let accepted;
    const stop = promiseHooks.onSettled(promise => {
      if (promise === pending) accepted = engine.cancel();
    });
    try {
      await assert.rejects(pending, reason);
      assert.equal(accepted, false);
    } finally {
      stop();
    }
  }

  await rejected(engine.facts(), /no indexed generation/);
  const indexed = await engine.index([{ path: 'lib.rs', source: 'pub fn target() {}' }]);
  await rejected(engine.index([]), /no admissible files/);
  assert.equal((await engine.impact('lib.rs')).generation, indexed.generation);
});

test('concurrent engines keep identical checkouts scoped to their projects', async t => {
  const first = new CodeEngine('first', 'checkout');
  const second = new CodeEngine('second', 'checkout');
  t.after(() => { first.close(); second.close(); });
  const file = { path: 'lib.rs', source: 'pub fn target() {}' };
  const head = 'a'.repeat(40);
  const [, indexed] = await Promise.all([first.index([file], head), second.index([file], head)]);
  const [left, right] = await Promise.all([first.facts(), second.facts()]);
  assert.notEqual(left.symbols[0].id, right.symbols[0].id);

  first.close();
  assert.deepEqual(await second.facts(), right);
  assert.equal((await second.impact(file.path, 'target')).generation, indexed.generation);
});

test('bounded callers follow source order across project identities', async t => {
  const path = 'src/lib.rs';
  const source = [
    'pub fn target() {}',
    'fn first() { target(); target(); }',
    'fn second() { target(); }',
    'fn third() { target(); }',
    'fn fourth() { target(); }',
  ].join('\n');
  for (const project of ['hosted', 'standalone']) {
    const engine = new CodeEngine(project, 'checkout');
    t.after(() => engine.close());
    await engine.index([{ path, source }]);
    const result = await engine.selectProjectCodeV1('callers', 3, 1, path, 'target');
    assert.equal(result.truncated, true);
    assert.deepEqual(result.symbols.map(row => row.name), ['target', 'first', 'second']);
    const names = new Map(result.symbols.map(row => [row.id, row.name]));
    assert.deepEqual(result.relations.map(edge => names.get(edge.source)), ['first', 'first', 'second']);
    const sites = result.relations.map(edge => edge.startByte);
    assert.ok(sites[0] < sites[1] && sites[1] < sites[2]);
  }
});

test('a scoped sample on the same engine restores its sealed generation even after a failed index', async t => {
  const engine = new CodeEngine('project', 'checkout');
  t.after(() => engine.close());
  const path = 'lib.rs';
  const original = await engine.index([{ path, source: 'pub fn original() {}' }]);
  engine.beginSample();
  assert.throws(() => engine.beginSample());
  await assert.rejects(engine.facts(), /no indexed generation/);
  await engine.index([{ path, source: 'pub fn sampled() {}' }]);
  assert.equal((await engine.impact(path)).symbols[0].name, 'sampled');
  // Replacing a sample keeps navigation and the incumbent alive until publication.
  const replacement = await engine.index([{ path, source: 'pub fn replacement() {}' }]);
  const cancelled = engine.index([{ path, source: 'pub fn discarded() {}' }]);
  assert.equal(engine.cancel(), true);
  await assert.rejects(cancelled, { code: 'Cancelled' });
  const current = await engine.impact(path);
  assert.equal(current.generation, replacement.generation);
  assert.equal(current.symbols[0].name, 'replacement');
  engine.endSample();
  assert.equal((await engine.impact(path)).generation, original.generation);
  engine.beginSample();
  await assert.rejects(engine.index([]), /no admissible files/);
  engine.endSample();
  assert.equal((await engine.impact(path)).symbols[0].name, 'original');
  assert.throws(() => engine.endSample());
});

test('test routes follow the active generation across sample replacement and restoration', async t => {
  const engine = new CodeEngine('project', 'checkout');
  t.after(() => engine.close());
  const path = 'lib.rs';
  const index = marker => engine.index([{ path, source: `fn target() {}\n${marker}fn caller() { target(); }` }]);
  const check = async expected => {
    const facts = await engine.facts();
    assert.equal(facts.symbols.find(row => row.name === 'caller').test, expected);
    const impact = await engine.impact(path, 'target');
    assert.deepEqual(impact.tests.map(row => row.name), expected ? ['caller'] : []);
    const selection = await engine.selectProjectCodeV1('tests', 50, 3, path, 'target');
    assert.equal(selection.symbolGroups[0].tests.length, Number(expected));
  };
  await index('#[test]\n');
  await check(true);
  engine.beginSample();
  await index('');
  await check(false);
  await index('#[test]\n');
  await check(true);
  await index('');
  engine.endSample();
  await check(true);
});

test('closing a sample releases its engine without disturbing another checkout', async t => {
  const first = new CodeEngine('project', 'first');
  const second = new CodeEngine('project', 'second');
  t.after(() => { first.close(); second.close(); });
  const path = 'lib.rs';
  await first.index([{ path, source: 'fn original() {}' }]);
  first.beginSample();
  await first.index([{ path, source: 'fn sampled() {}' }]);
  const other = await second.index([{ path, source: 'fn other() {}' }]);
  first.close();
  assert.throws(() => first.endSample(), { code: 'Closing' });
  const current = await second.impact(path);
  assert.equal(current.generation, other.generation);
  assert.deepEqual(current.symbols.map(row => row.name), ['other']);
});

test('bounded native caller reads return unresolved member sites without classifying them', async t => {
  const engine = new CodeEngine('fixture.project', 'fixture.worktree');
  t.after(() => engine.close());
  await engine.index([
    { path: 'chunk.rs', source: 'pub struct Chunk;\nimpl Chunk { pub fn update(&mut self) {} }' },
    { path: 'link.rs', source: 'pub fn caller(new_chunk: &mut Chunk) {\n' +
      '  new_chunk.update();\n'.repeat(201) + '}' },
  ]);
  const metadata = await engine.selectProjectCodeV1('callers', 1, 2, 'chunk.rs', 'update');
  assert.deepEqual(metadata.memberCalls.sources, []);
  assert.equal(metadata.memberCalls.sameNameCount, 1);
  assert.deepEqual(metadata.unresolved, []);
  const result = await engine.selectProjectCodeV1('callers', 1, 2, 'chunk.rs', 'update', {
    member: { exact: 'chunk.update', suffix: '_chunk.update' },
  });
  assert.equal(result.state, 'matched');
  assert.deepEqual(result.symbols.map(row => row.name), ['update']);
  assert.deepEqual(result.relations, []);
  assert.deepEqual(result.memberCalls.sources.map(row => row.name), ['caller']);
  assert.equal(result.memberCalls.sameNameCount, 1);
  assert.equal(result.memberCalls.truncated, true);
  const calls = result.unresolved.filter(row => row.name === 'new_chunk.update');
  assert.equal(calls.length, 200);
  assert.ok(calls.every(row => row.kind === 'calls' && row.source === result.memberCalls.sources[0].id));
  assert.ok(result.unresolved.length <= 201);
});

test('one native walk serves impact and every graph selection with verified calls', async t => {
  const engine = new CodeEngine('fixture.project', 'fixture.worktree');
  t.after(() => engine.close());
  const path = 'src/lib.rs';
  await engine.index([{ path, source: [
    'pub struct Item;', 'pub fn inner() {}', 'pub fn outer() { inner(); }',
    '#[test]', 'fn mentions_item() -> Option<Item> { None }',
    '#[test]', 'fn calls_outer() { outer(); }',
  ].join('\n') }]);
  const byId = new Map((await engine.facts()).symbols.map(row => [row.id, row.name]));
  const select = async (operation, name, filter, depth = 3) => {
    const value = await engine.selectProjectCodeV1(operation, 50, depth, path, name, filter);
    return { ...value, names: value.nodes.map(id => byId.get(id)) };
  };
  // The mention is a real dependency edge, but it does not call anything.
  const mentions = (await engine.facts()).relations.filter(row => byId.get(row.target) === 'Item');
  assert.deepEqual(mentions.map(row => [byId.get(row.source), row.kind]), [['mentions_item', 'returns']]);
  assert.deepEqual((await engine.impact(path, 'Item')).tests, []);
  assert.deepEqual((await engine.impact(path, 'inner')).tests.map(row => row.name), ['calls_outer']);
  const tests = await select('tests', 'inner');
  assert.deepEqual(tests.symbolGroups.map(group => group.tests.map(id => byId.get(id))), [['calls_outer']]);
  assert.deepEqual(tests.names, ['inner', 'outer', 'calls_outer']);
  assert.deepEqual((await select('callers', 'inner', undefined, 1)).names, ['inner', 'outer']);
  assert.deepEqual((await select('callees', 'outer', undefined, 1)).names, ['outer', 'inner']);
  const route = await select('path', 'calls_outer', { to: { path, name: 'inner' } }, 8);
  assert.equal(route.pathSearch.found, true);
  assert.deepEqual(route.names, ['calls_outer', 'outer', 'inner']);
  const same = await select('path', 'inner', { to: { path, name: 'inner' } });
  assert.deepEqual([same.pathSearch.found, same.names], [true, ['inner']]);
  const unreachable = await select('path', 'inner', { to: { path, name: 'outer' } });
  assert.deepEqual([unreachable.pathSearch.found, unreachable.names], [false, []]);
  const affected = await select('affected', undefined, { ranges: [{ start: 2, end: 2 }] });
  assert.deepEqual(affected.symbolGroups.map(group => group.callers.map(id => byId.get(id))), [['outer']]);
  // Overlapping walks share ordered adjacency, but each has its own seed and predecessor map.
  const combined = await select('affected', undefined, { ranges: [{ start: 2, end: 3 }] });
  assert.deepEqual(combined.symbolGroups.map(group => [
    byId.get(group.symbol), group.callers.map(id => byId.get(id)), group.tests.map(id => byId.get(id)),
  ]), [
    ['inner', ['outer'], ['calls_outer']],
    ['outer', ['calls_outer'], ['calls_outer']],
  ]);
  assert.deepEqual(combined.files.map(file => file.path), [path]);
  assert.equal(combined.symbols.length, 3);
  assert.deepEqual(combined.relations.map(row => [byId.get(row.source), byId.get(row.target)]), [
    ['outer', 'inner'], ['calls_outer', 'outer'],
  ]);
  const capped = await engine.selectProjectCodeV1('callees', 1, 1, path, 'outer');
  assert.equal(capped.truncated, true);
  assert.deepEqual(capped.nodes.map(id => byId.get(id)), ['outer']);
  assert.deepEqual(capped.relations, []);
  const reopened = await engine.selectProjectCodeV1('callees', 2, 1, path, 'outer');
  assert.deepEqual(reopened.nodes.map(id => byId.get(id)), ['outer', 'inner']);
  assert.equal(reopened.truncated, false);
  assert.equal(reopened.relations.length, 1);
  const missing = await select('path', 'inner', { to: { name: 'absent' } });
  assert.deepEqual([missing.state, missing.pathSearch.unresolvedEndpoint, missing.names], ['not-found', 'to', []]);

  const missingStart = await select('path', 'absent', { to: { name: 'inner' } });
  assert.deepEqual([missingStart.state, missingStart.pathSearch.unresolvedEndpoint, missingStart.names], ['not-found', 'from', []]);
  const withheld = await select('path', 'inner', { to: { path: 'other.rs', name: 'outer' } });
  assert.deepEqual([withheld.state, withheld.pathSearch, withheld.candidates], ['unavailable', undefined, []]);
  const narrow = await engine.selectProjectCodeV1('path', 2, 3, path, 'calls_outer', { to: { name: 'inner' } });
  assert.deepEqual([narrow.state, narrow.pathSearch], ['unavailable', undefined]);
  const maxName = '😀'.repeat(256);
  assert.equal((await select('callers', maxName)).state, 'not-found');

  const rejected = [
    ['status', 1, 1, path], ['symbols', 201, 1, path], ['callers', 50, 1, path, maxName + 'x'],
    ['callers', 50, 1, path, 'inner', { line: 0 }], ['path', 1, 1, path, 'inner', { to: { name: '' } }],
    ['path', 50, 6, path, 'inner'], ['path', 50, 9, path, 'inner', { to: { name: 'outer' } }],
    ['callers', 50, 1, path, 'inner', { to: { name: 'outer' } }], ['impact', 50, 5, path, 'inner'],
    ['tests', 50, 3, path], ['affected', 50, 3], ['affected', 50, 3, path, undefined, { ranges: [{ start: 3, end: 2 }] }],
    ['callees', 50, 1, path, 'inner', { member: { exact: 'a.b', suffix: '_a.b' } }],
    ['symbols', 50, 1, path, undefined, { ranges: [{ start: 1, end: 1 }] }],
  ];
  for (const args of rejected) {
    assert.throws(() => engine.selectProjectCodeV1(...args), { code: 'InvalidArg' }, JSON.stringify(args));
  }
});

test('impact caps displayed symbols without dropping their callers or counting duplicate sites', async t => {
  const engine = new CodeEngine('fixture.project', 'fixture.worktree');
  t.after(() => engine.close());
  const path = 'src/lib.rs';
  const callers = Array.from({ length: 256 }, (_, i) => ({
    path, name: 'caller_' + String(255 - i).padStart(3, '0'), line: i + 2,
  }));
  const source = ['fn target() {}', ...callers.map(({ name }, i) => (
    `fn ${name}() { target();${i === 0 ? ' target();' : ''} }`
  ))].join('\n');
  await engine.index([{ path, source }]);

  const expected = callers.toReversed();
  const symbol = await engine.impact(path, 'target');
  assert.deepEqual(symbol.callers, expected);
  assert.equal(symbol.coverage.resultLimitReached, false);

  const file = await engine.impact(path);
  assert.equal(file.symbols.length, 256);
  assert.ok(!file.symbols.some(row => row.name === 'target'));
  assert.deepEqual(file.callers, expected);
  assert.equal(file.coverage.resultLimitReached, true);
});

test('impact keeps symbol evidence when attribution exceeds the work budget', async t => {
  const engine = new CodeEngine('fixture.project', 'fixture.worktree');
  t.after(() => engine.close());
  // Each candidate also reaches every later one, so together they reach 180,900 occurrences.
  const source = ['pub fn target() {}', ...Array.from({ length: 600 }, (_, i) => (
    'fn candidate_' + i + '() { target(); ' + (i < 599 ? 'candidate_' + (i + 1) + '(); ' : '') + '}'
  ))].join('\n');
  const marked = { path: 'src/lib.rs', source: 'fn helper() {}\n#[test]\nfn marked() { helper(); }' };
  const indexed = await engine.index([{ path: 'tests/dense.rs', source }, marked]);
  assert.equal(indexed.coverage.testAttributionLimited, true);
  const { symbols } = await engine.facts();
  for (const [name, candidate] of [['target', true], ['marked', true], ['helper', false]]) {
    const row = symbols.find(row => row.name === name);
    assert.equal(row.potentialTest, candidate, name);
    assert.equal(row.test, false);
  }
  const impact = await engine.impact('tests/dense.rs', 'target');
  assert.deepEqual(impact.symbols, [{ path: 'tests/dense.rs', name: 'target', line: 1 }]);
  assert.equal(impact.coverage.testAttributionLimited, true);
  assert.deepEqual(impact.tests, []);
  assert.equal((await engine.selectProjectCodeV1('tests', 50, 3, 'tests/dense.rs', 'target')).state, 'unavailable');
  const expected = Array.from({ length: 600 }, (_, i) => 'candidate_' + i).sort().slice(0, 256);
  assert.deepEqual(impact.callers.map(row => row.name), expected);
  assert.equal(impact.coverage.resultLimitReached, true);

  const next = await engine.index([marked]);
  assert.equal(next.coverage.testAttributionLimited, false);
  const restored = (await engine.facts()).symbols.find(row => row.name === 'marked');
  assert.equal(restored.test, true);
  assert.equal(restored.potentialTest, undefined);
});

test('a dense file of ordinary tests keeps full attribution', async t => {
  const engine = new CodeEngine('fixture.project', 'fixture.worktree');
  t.after(() => engine.close());
  const source = 'pub fn target() {}\n' + Array.from({ length: 1200 }, (_, i) => 'fn case_' + i + '() { target(); }').join('\n');
  const { coverage } = await engine.index([{ path: 'tests/dense.rs', source }]);
  assert.equal(coverage.testAttributionLimited, false);
  const { symbols } = await engine.facts();
  assert.equal(symbols.filter(row => row.test && row.potentialTest === undefined).length, 1201);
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
  assert.equal(testCase.potentialTest, undefined);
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

test('retained CRLF anchors preserve mixed reference evidence across ordinal changes', async t => {
  const engine = new CodeEngine('fixture.project', 'fixture.worktree');
  t.after(() => engine.close());
  const path = 'src/lib.rs';
  const source = ['fn target() {}', '  fn caller() {', '    let _s = "😀";',
    ...Array.from({ length: 68 }, (_, i) => `    target(); missing_${i}();`), '  }'].join('\r\n');
  await engine.index([{ path, source }]);
  const verify = async () => {
    const facts = await engine.facts();
    const caller = facts.symbols.find(row => row.name === 'caller');
    const calls = facts.relations.filter(row => row.kind === 'calls' && row.source === caller.id);
    const missing = facts.unresolved.filter(row => row.source === caller.id);
    assert.equal(calls.length, 68);
    assert.equal(missing.length, 68);
    for (const row of missing) {
      assert.match(row.name, /^missing_\d+$/);
      assert.equal(Buffer.from(source).subarray(row.startByte, row.endByte).toString(), row.name);
    }
    const result = await engine.selectProjectCodeV1('symbols', 5, 1, path, undefined, { line: 72 });
    assert.deepEqual(result.symbols.map(row => row.name), ['caller']);
    assert.equal(result.summary.pending, facts.unresolved.length);
  };
  await verify();
  await engine.indexRetained([{ path: 'ahead.rs', source: 'fn ahead() {}' }], [{ path, digest: digest(source) }]);
  await verify();
  const changed = source.replace('fn target()', 'fn missing_0()');
  await engine.indexRetained([{ path, source: changed }], []);
  const facts = await engine.facts();
  const caller = facts.symbols.find(row => row.name === 'caller');
  const target = facts.symbols.find(row => row.name === 'missing_0');
  const calls = facts.relations.filter(row => row.kind === 'calls' && row.source === caller.id);
  assert.deepEqual(calls.map(row => row.target), [target.id]);
  const unresolved = facts.unresolved.filter(row => row.source === caller.id);
  assert.equal(unresolved.filter(row => row.name === 'target').length, 68);
  assert.equal(unresolved.some(row => row.name === 'missing_0'), false);
  assert.deepEqual((await engine.impact(path, 'missing_0')).callers.map(row => row.name), ['caller']);
});

test('a line that holds a credential is indexed like any other and survives retention', async t => {
  const engine = new CodeEngine('fixture.windows', 'fixture.worktree');
  t.after(() => engine.close());
  const path = 'worker.ts';
  const marker = ['sk', '-test-', '1234567890abcdef'].join('');
  const source = [
    'export function lookup() { return 1; }',
    'export function hidden() { return "' + marker + '"; }',
    'export function invoke() { return lookup(); }',
    '',
  ].join('\n');
  await engine.index([{ path, source, pathRank: 4 }]);
  // Change the retained file's ordinal and display rank independently.
  await engine.indexRetained([{ path: 'ahead.ts', source: 'export function lookup() {}', pathRank: 2 }],
    [{ path, digest: digest(source), pathRank: 0 }]);
  const facts = await engine.facts();
  const impact = await engine.impact(path, 'hidden');
  const outline = await engine.selectProjectCodeV1('symbols', 10, 1, path);
  assert.ok(facts.symbols.some(row => row.path === path && row.name === 'hidden'));
  assert.deepEqual(impact.symbols, [{ path, name: 'hidden', line: 2 }]);
  assert.equal(impact.sourceDigest, digest(source));
  assert.deepEqual(outline.symbols.map(row => row.name), ['lookup', 'hidden', 'invoke']);
  assert.equal(outline.truncated, false);
  const matches = await engine.selectProjectCodeV1('symbols', 10, 1, undefined, 'lookup');
  assert.deepEqual(matches.symbols.map(row => row.path), [path, 'ahead.ts']);
});

test('candidate limits preserve ambiguity across batches and distinguish empty ranges', async t => {
  const engine = new CodeEngine('fixture.project', 'fixture.worktree');
  t.after(() => engine.close());
  const path = 'first.rs';
  const source = ['fn duplicate() {}', ...Array.from({ length: 260 }, (_, i) => `fn f${i}() {}`)].join('\n');
  await engine.index([
    { path: 'last.rs', pathRank: 2, source: 'fn duplicate() {}' },
    { path, pathRank: 1, source },
  ]);
  const choice = await engine.selectProjectCodeV1('callers', 1, 1, undefined, 'duplicate');
  assert.deepEqual([choice.state, choice.truncated, choice.symbols.map(row => row.path)], ['ambiguous', true, [path]]);
  const last = await engine.selectProjectCodeV1('symbols', 1, 1, path, undefined, { line: 261 });
  assert.deepEqual(last.symbols.map(row => row.name), ['f259']);
  const none = await engine.selectProjectCodeV1('affected', 1, 1, path, undefined, { ranges: [] });
  assert.deepEqual([none.symbolGroups, none.nodes, none.truncated], [undefined, [], false]);
  const all = await engine.selectProjectCodeV1('affected', 1, 1, path);
  assert.equal(all.truncated, true);
  assert.equal(all.symbolGroups.length, 1);
});

test('Python imports survive call removal and rebind only to a current declaration', async t => {
  const engine = new CodeEngine('fixture.project', 'fixture.worktree');
  t.after(() => engine.close());
  const target = { path: 'src/defs.py', source: 'def greet():\n    pass\n' };
  const path = 'src/use.py';
  const statement = 'from defs import (\n    greet as alias,\n)';
  const source = '# 😀\n' + statement + '\n';
  const withCall = source + 'def invoke():\n    alias()\n';
  await engine.index([target, { path, source: withCall }]);
  const first = await engine.facts(true);
  const id = first.symbols.find(row => row.name === 'greet').id;
  assert.equal(first.imports[0].targetSymbol, id);
  await engine.indexRetained([{ path, source }], [{ path: target.path, digest: digest(target.source) }]);
  const facts = await engine.facts(true);
  const [row] = facts.imports;
  assert.equal(row.moduleChecked, true);
  assert.equal(row.targetPath, target.path);
  assert.equal(row.targetSymbol, id);
  assert.equal(Buffer.from(source).subarray(row.statementStart, row.statementEnd).toString(), statement);
  assert.equal(facts.relations.some(edge => edge.kind === 'calls'), false);
  await engine.indexRetained([{ ...target, source: target.source.replace('greet', 'other') }],
    [{ path, digest: digest(source) }]);
  const [changed] = (await engine.facts(true)).imports;
  assert.equal(changed.targetPath, target.path);
  assert.equal(changed.targetSymbol, undefined);
});

test('facts, selections and reach keep their property order and leave absent values out', async t => {
  const engine = new CodeEngine('fixture.project', 'fixture.worktree');
  t.after(() => engine.close());
  await engine.index([
    { path: 'a.ts', source: 'export function target() { return 1; }\nexport class Box { run() { return target(); } }\n' },
    { path: 'b.ts', source: 'import "./a";\nimport { target as t, gone } from "./a";\nimport lost from "nowhere";\n' +
      'export function caller(box: any) { t(); box.run(); absent(); }\n' },
    { path: 'c.rs', source: 'fn plain() {}\n#[test]\nfn checks() { plain(); }\n' },
  ]);
  const json = value => JSON.stringify(value);
  const keys = value => Object.keys(value).join(' ');
  const facts = await engine.facts(true);
  const symbol = name => facts.symbols.find(row => row.name === name);
  const { id, identity, ...rest } = symbol('checks');
  assert.match(id, /^symbol\.v1\.sha256:[0-9a-f]{64}$/);
  assert.match(identity, /^sha256:[0-9a-f]{64}$/);
  assert.equal(keys(symbol('checks')).slice(0, 12), 'id identity ');
  const shown = { name: 'checks', qualifiedName: 'c.rs::checks', kind: 'function', path: 'c.rs',
    startLine: 3, endLine: 3, startByte: 14, endByte: 47, visibility: 'private', test: true, signature: 'fn checks()' };
  assert.equal(json(rest), json(shown));
  assert.equal(keys(facts), 'notRead files symbols relations imports unresolved');
  assert.equal(keys(facts.files[0]), 'path digest language');
  assert.equal(json(facts.relations.find(row => row.source === symbol('run').id)), json({ source: symbol('run').id,
    target: symbol('target').id, kind: 'calls', authority: 'syntax_exact', startByte: 73, endByte: 79 }));
  assert.equal(json(facts.unresolved.find(row => row.name === 'absent')), json({ source: symbol('caller').id,
    name: 'absent', kind: 'calls', startByte: 134, endByte: 140 }));
  const whole = { statementStart: 14, statementEnd: 54 };
  assert.equal(json(facts.imports), json([
    { path: 'b.ts', specifier: './a', moduleChecked: true, startByte: 0, targetPath: 'a.ts', statementStart: 0, statementEnd: 13 },
    { path: 'b.ts', specifier: './a', moduleChecked: true, startByte: 23, targetPath: 'a.ts', targetSymbol: symbol('target').id,
      importedName: 'target', ...whole },
    { path: 'b.ts', specifier: './a', moduleChecked: true, startByte: 36, targetPath: 'a.ts', importedName: 'gone', ...whole },
    { path: 'b.ts', specifier: 'nowhere', moduleChecked: true, startByte: 62, importedName: 'default',
      statementStart: 55, statementEnd: 82 },
  ]));
  assert.equal(json((await engine.facts()).imports[1]),
    json({ path: 'b.ts', specifier: './a', moduleChecked: false, startByte: 23, importedName: 'target' }));
  for (const [name, property] of Object.entries(Object.getOwnPropertyDescriptors(facts.symbols[0]))) {
    assert.deepEqual([property.writable, property.enumerable, property.configurable], [true, true, true], name);
  }

  const always = 'summary state symbols candidates nodes files relations unresolved unresolvedImports truncated unresolvedTruncated';
  const select = (...args) => engine.selectProjectCodeV1(...args);
  const status = await select('status', 1, 1);
  assert.equal(keys(status), always);
  assert.equal(keys(status.summary), 'nodes edges files pending indexedLanguages');
  const callers = await select('callers', 50, 2, 'a.ts', 'run', { member: { exact: 'box.run', suffix: '_box.run' } });
  assert.equal(keys(callers), always + ' memberCalls');
  assert.equal(keys(callers.memberCalls), 'sources sameNameCount incompleteSources truncated');
  assert.equal(json(callers.memberCalls.sources[0]), json(symbol('caller')));
  // A selection never claims that a declaration is a test.
  assert.equal(json((await select('symbols', 50, 1, 'c.rs', 'checks')).symbols), json([{ id, identity, ...shown, test: false }]));
  const references = await select('references', 50, 1, 'a.ts', 'target');
  assert.equal(json(references.relations.slice(2)), json([
    { source: 'file:b.ts', target: symbol('target').id, kind: 'imports', authority: 'name_resolved', startByte: 23, endByte: 23, name: 'target' },
    { source: 'file:a.ts', target: symbol('target').id, kind: 'contains', authority: 'file_membership', startByte: 0, endByte: 0 },
  ]));
  const affected = await select('affected', 50, 3, 'c.rs');
  assert.equal(keys(affected), always + ' symbolGroups');
  assert.equal(json(affected.symbolGroups), json([
    { symbol: symbol('plain').id, callers: [id], tests: [id] }, { symbol: id, callers: [], tests: [] },
  ]));
  const path = await select('path', 50, 3, 'c.rs', 'checks', { to: { name: 'plain' } });
  assert.equal(keys(path), always + ' pathSearch');
  assert.equal(json(path.pathSearch), json({ found: true, visitedSymbols: 2, walkTruncated: false }));
  assert.equal(json((await select('path', 50, 3, 'c.rs', 'checks', { to: { name: 'none' } })).pathSearch),
    json({ found: false, visitedSymbols: 0, walkTruncated: false, unresolvedEndpoint: 'to' }));
  assert.equal(json(await engine.reached('callers', 1, 2, 'c.rs', 'plain')), json([
    { path: 'c.rs', name: 'plain', qualifiedName: 'c.rs::plain', kind: 'function', visibility: 'private', hop: 0 },
    { path: 'c.rs', name: 'checks', qualifiedName: 'c.rs::checks', kind: 'function', visibility: 'private', hop: 1 },
  ]));

  // Answers own their values, so a new generation leaves them alone.
  const before = json([facts, callers]);
  await engine.index([{ path: 'z.ts', source: 'export const other = 1;' }]);
  assert.equal(json([facts, callers]), before);

  await engine.index([{ path: 'x.ts', source: 'x'.repeat(1024 * 1024 + 1) }]);
  assert.equal(keys(await select('symbols', 1, 1, 'x.ts')), always);
  assert.deepEqual(await engine.reached('callers', 1, 1, 'x.ts', 'target'), []);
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
    pending: facts.unresolved.length, indexedLanguages: ['rust'],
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

test('source admission rejects duplicate paths before reading their payload', t => {
  const engine = new CodeEngine('fixture.project', 'fixture.worktree');
  t.after(() => engine.close());
  const path = 'src/duplicate.ts';
  const first = { path, source: 'export function first() {}' };
  let reads = 0;
  const duplicate = {
    path,
    get source() { reads++; return first.source; },
    get digest() { reads++; return digest(first.source); },
  };
  assert.throws(() => engine.index([first, duplicate]), /duplicate path/);
  assert.throws(() => engine.indexRetained([first], [duplicate]), /duplicate path/);
  assert.equal(reads, 0);
});

test('source capture orders UTF-8 paths and retains only the digest at the same path', async t => {
  const engine = new CodeEngine('fixture.source-order', 'checkout');
  t.after(() => engine.close());
  // UTF-16 sorts the surrogate pair before the fullwidth letter.
  const last = { path: 'src/\u{1f40c}.ts', source: 'export function last() {}' };
  const first = { path: 'src/\uff21.ts', source: 'export function first() {}' };
  const rows = await engine.declarationNames([last, first]);
  assert.deepEqual(rows.map(row => [row.path, row.names]), [
    [first.path, ['first']], [last.path, ['last']],
  ]);
  await engine.index([last, first]);
  const before = await engine.impact(last.path, 'last');
  const edit = { ...first, source: 'export function changed() {}' };
  await assert.rejects(engine.indexRetained([edit], [
    { path: last.path, digest: digest(first.source) },
  ]), { code: 'InvalidArg' });
  assert.deepEqual(await engine.impact(last.path, 'last'), before);
  await engine.indexRetained([edit], [{ path: last.path, digest: digest(last.source) }]);
  assert.equal((await engine.impact(last.path, 'last')).sourceDigest, digest(last.source));
  assert.equal((await engine.impact(first.path, 'changed')).sourceDigest, digest(edit.source));
});

test('a lone surrogate reads as the replacement character in paths, sources and digests', async t => {
  const engine = new CodeEngine('fixture.surrogates', 'checkout');
  t.after(() => engine.close());
  const source = 'pub fn kept() {} // \ud800';
  await engine.index([{ path: 'a\ud800.rs', source }]);
  const { files } = await engine.facts();
  assert.deepEqual(files.map(row => [row.path, row.digest]), [['a\ufffd.rs', digest(source.toWellFormed())]]);
  await engine.indexRetained([], [{ path: 'a\udfff.rs', digest: files[0].digest }]);
  assert.equal((await engine.impact('a\ufffd.rs', 'kept')).selection, 'symbol');
  assert.throws(() => engine.index([{ path: 'a\ud800.rs', source }, { path: 'a\ufffd.rs', source }]), /duplicate path/);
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

test('retained nested symbol spans follow Unicode whitespace edits', async t => {
  const engine = new CodeEngine('fixture.unicode-nested', 'fixture.worktree');
  const cold = new CodeEngine('fixture.unicode-nested', 'fixture.worktree');
  t.after(() => { engine.close(); cold.close(); });
  const path = 'src/container.ts';
  const fixture = [
    'export class Container {',
    '  render() {',
    '    return "ready";',
    '  }',
    '}',
    '',
  ].join('\n');
  const stable = { path: 'src/stable.ts', source: 'export const kept = "ready";\n' };
  const versions = [' ', '\u00A0', '\u2003', '\u3000'].map(space => space + fixture);
  const head = 'c'.repeat(40);
  await engine.index([{ path, source: versions[0] }, stable], head);
  const baseline = (await engine.facts(true)).symbols
    .filter(row => row.path === path)
    .sort((left, right) => left.startByte - right.startByte)
    .map(({ name, qualifiedName, startByte, endByte, startLine }) =>
      ({ name, qualifiedName, startByte, endByte, startLine }));
  assert.deepEqual(baseline.map(row => [row.name, row.qualifiedName]), [
    ['Container', path + '::Container'],
    ['render', path + '::Container::render'],
  ]);

  for (const source of versions.slice(1)) {
    await engine.indexRetained([{ path, source }],
      [{ path: stable.path, digest: digest(stable.source) }], head);
    await cold.index([{ path, source }, stable], head);
    const retained = await engine.facts(true);
    const fresh = await cold.facts(true);
    assert.deepEqual(retained, fresh);

    const shift = Buffer.byteLength(source) - Buffer.byteLength(versions[0]);
    const expected = baseline.map(row => ({
      ...row,
      startByte: row.startByte + shift,
      endByte: row.endByte + shift,
    }));
    const actual = retained.symbols
      .filter(row => row.path === path)
      .sort((left, right) => left.startByte - right.startByte)
      .map(({ name, qualifiedName, startByte, endByte, startLine }) =>
        ({ name, qualifiedName, startByte, endByte, startLine }));
    assert.deepEqual(actual, expected);
  }
});

test('retained Java calls select imported overloads by argument count', async t => {
  const engine = new CodeEngine('fixture.java', 'checkout');
  const cold = new CodeEngine('fixture.java', 'checkout');
  t.after(() => { engine.close(); cold.close(); });
  const helper = {
    path: 'app/Helper.java',
    source: [
      'package app;',
      'public class Helper {',
      '  public static void greet(String name) {}',
      '  public static void greet(String name, int times) {}',
      '}',
      '',
    ].join('\n'),
  };
  const caller = {
    path: 'other/Main.java',
    source: 'package other;\nimport static app.Helper.greet;\nclass Main { void invoke() { greet("Alice"); } }\n',
  };
  const targets = facts => facts.relations.filter(edge => edge.kind === 'calls').map(edge => {
    const target = facts.symbols.find(symbol => symbol.id === edge.target);
    return [target.path, target.name, target.startLine];
  });
  await engine.index([helper, caller]);
  assert.deepEqual(targets(await engine.facts(true)), [[helper.path, 'greet', 3]]);

  const edit = { ...caller, source: caller.source.replace('"Alice"', '"Alice", /* count */ 2') };
  await engine.indexRetained([edit], [{ path: helper.path, digest: digest(helper.source) }]);
  const after = await engine.facts(true);
  assert.deepEqual(targets(after), [[helper.path, 'greet', 4]]);
  await cold.index([helper, edit]);
  assert.deepEqual(after, await cold.facts(true));
});

test('retained Kotlin member edits expose file calls from nested local functions', async t => {
  const engine = new CodeEngine('fixture.kotlin', 'checkout');
  const cold = new CodeEngine('fixture.kotlin', 'checkout');
  t.after(() => { engine.close(); cold.close(); });
  const path = 'nested.kt';
  const source = [
    'fun target() {}',
    'fun free() {}',
    'class Outer {',
    '  val target = 2',
    '  class Inner {',
    '    fun run() {',
    '      fun local() { target(); free() }',
    '      local()',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n');
  await engine.index([{ path, source }]);
  const caller = { path, name: 'run', line: 6 };
  const before = await engine.facts(true);
  assert.equal(before.relations.filter(edge => edge.kind === 'calls').length, 1);
  assert.ok(!before.unresolved.some(ref => ref.kind === 'calls' && ref.name === 'target'));
  assert.deepEqual((await engine.impact(path, 'free')).callers, [caller]);

  const edit = { path, source: source.replace('val target', 'val masked') };
  await engine.indexRetained([edit], []);
  assert.deepEqual((await engine.impact(path, 'target')).callers, [caller]);
  assert.deepEqual((await engine.impact(path, 'free')).callers, [caller]);
  await cold.index([edit]);
  assert.deepEqual(await engine.facts(true), await cold.facts(true));
});

test('retained Zig edits keep method callers separate from file callers', async t => {
  const engine = new CodeEngine('fixture.zig', 'checkout');
  const cold = new CodeEngine('fixture.zig', 'checkout');
  t.after(() => { engine.close(); cold.close(); });
  const path = 'mixed.zig';
  const source = [
    'fn pick() u32 { return 1; }',
    'fn other() u32 { return 2; }',
    'pub const Point = struct {',
    '  x: u32,',
    '  pub fn val() u32 { return pick(); }',
    '};',
    'fn run() u32 { return pick(); }',
    '',
  ].join('\n');
  await engine.index([{ path, source }]);
  const top = { path, name: 'run', line: 7 };
  const method = { path, name: 'val', line: 5 };
  assert.deepEqual((await engine.impact(path, 'pick')).callers, [top, method]);

  const edit = { path, source: source.replace('return pick();', 'return other();') };
  await engine.indexRetained([edit], []);
  assert.deepEqual((await engine.impact(path, 'pick')).callers, [top]);
  assert.deepEqual((await engine.impact(path, 'other')).callers, [method]);
  await cold.index([edit]);
  assert.deepEqual(await engine.facts(true), await cold.facts(true));
});

test('retained shader edits rebind callers and match a fresh index', async t => {
  const engine = new CodeEngine('fixture.shaders', 'fixture.worktree');
  const cold = new CodeEngine('fixture.shaders', 'fixture.worktree');
  t.after(() => { engine.close(); cold.close(); });
  const stable = [
    { path: 'light.glsl', source: 'void light() {}\nvoid main() { light(); }\n' },
    { path: 'shade.hlsl', source: 'void shade() {}\nvoid main() { shade(); }\n' },
  ];
  const path = 'pass.wgsl';
  const source = 'fn blur() {}\nfn sharpen() {}\n@compute @workgroup_size(1) fn main() { blur(); }\n';
  const initial = await engine.index([...stable, { path, source }]);
  assert.deepEqual((await engine.impact(path, 'blur')).callers, [{ path, name: 'main', line: 3 }]);

  const edit = { path, source: source.replace('{ blur(); }', '{\n  /* détail */ sharpen();\n}') };
  const updated = await engine.indexRetained([edit], stable.map(file => ({
    path: file.path, digest: digest(file.source),
  })));
  assert.notEqual(updated.generation, initial.generation);
  const previous = await engine.impact(path, 'blur');
  assert.equal(previous.selection, 'symbol');
  assert.deepEqual(previous.callers, []);
  const impact = await engine.impact(path, 'sharpen');
  assert.equal(impact.generation, updated.generation);
  assert.deepEqual(impact.callers, [{ path, name: 'main', line: 3 }]);
  for (const [file, name] of [['light.glsl', 'light'], ['shade.hlsl', 'shade']]) {
    assert.deepEqual((await engine.impact(file, name)).callers, [{ path: file, name: 'main', line: 2 }]);
  }
  const facts = await engine.facts(true);
  const target = facts.symbols.find(row => row.name === 'sharpen');
  const call = facts.relations.find(row => row.kind === 'calls' && row.target === target.id);
  assert.equal(Buffer.from(edit.source).subarray(call.startByte, call.endByte).toString(), 'sharpen');
  await cold.index([...stable, edit]);
  assert.deepEqual(facts, await cold.facts(true));
});

test('retained edits rebind calls and import evidence to the current roster', async t => {
  const retain = ({ path, source }) => ({ path, digest: digest(source) });
  const withoutGeneration = ({ generation, ...result }) => result;
  const engine = new CodeEngine('fixture.incremental', 'fixture.worktree');
  t.after(() => engine.close());
  const firstHead = '1'.repeat(40);
  const nextHead = '2'.repeat(40);
  const definition = { path: 'defs.ts', source: 'export function greet() { return 1; }\n' };
  const statement = 'import { greet } from "./defs";';
  const caller = {
    path: 'use.ts',
    source: '/* 😀 */ ' + statement + '\nexport function invoke() { greet(); }\n',
  };
  const unaffected = Array.from({ length: 8 }, (_, i) => ({
    path: 'unit' + i + '.ts',
    source: 'export function unit' + i + '() {}\n',
  }));
  const stable = [...unaffected, caller];
  await engine.index([...stable, definition], firstHead);
  const original = (await engine.facts(true)).imports[0].targetSymbol;
  assert.ok(original);

  async function compare(supplied, retained, targetPath, importText, head) {
    const indexed = await engine.indexRetained(supplied, retained.map(retain), head);
    const cold = new CodeEngine('fixture.incremental', 'fixture.worktree');
    try {
      const expected = await cold.index([...supplied, ...retained], head);
      assert.deepEqual(withoutGeneration(indexed), withoutGeneration(expected));
      assert.equal(indexed.headCommit, head);
      const facts = await engine.facts(true);
      assert.deepEqual(facts, await cold.facts(true));
      const [binding] = facts.imports;
      assert.equal(binding.moduleChecked, true);
      assert.equal(binding.targetPath, targetPath);
      const source = [...supplied, ...retained].find(file => file.path === caller.path).source;
      assert.equal(
        Buffer.from(source).subarray(binding.statementStart, binding.statementEnd).toString(),
        importText,
      );
      if (targetPath) {
        const symbol = facts.symbols.find(row => row.path === targetPath && row.name === 'greet');
        assert.equal(binding.targetSymbol, symbol.id);
        const actual = await engine.impact(targetPath, 'greet');
        assert.equal(actual.generation, indexed.generation);
        assert.deepEqual(actual.callers.map(row => row.name), ['invoke']);
        assert.deepEqual(withoutGeneration(actual), withoutGeneration(await cold.impact(targetPath, 'greet')));
      } else {
        assert.equal(binding.targetSymbol, undefined);
        assert.ok(facts.unresolved.some(row => row.name === 'greet' && row.kind === 'calls'));
      }
      return { facts, indexed };
    } finally {
      cold.close();
    }
  }

  const sameSources = await compare([], [...stable, definition], definition.path, statement, nextHead);
  assert.equal(sameSources.facts.imports[0].targetSymbol, original);
  const bodyEdit = { ...definition, source: definition.source.replace('return 1', 'return 2') };
  const body = await compare([bodyEdit], stable, definition.path, statement, nextHead);
  assert.notEqual(body.facts.imports[0].targetSymbol, original);
  await compare([], stable, undefined, statement, nextHead);
  await compare([definition], stable, definition.path, statement, nextHead);

  const moved = { ...definition, path: 'moved.ts' };
  const movedStatement = statement.replace('./defs', './moved');
  const retargeted = { ...caller, source: caller.source.replace(statement, movedStatement) };
  await compare([moved, retargeted], unaffected, moved.path, movedStatement, nextHead);
  const latest = await compare([caller], [...unaffected, moved], undefined, statement, nextHead);

  // Tokens from removed, edited, or cancelled generations have no authority.
  await assert.rejects(engine.indexRetained([], [retain(definition)]), /do not match the active generation/);
  await assert.rejects(engine.indexRetained([], [retain(retargeted)]), /do not match the active generation/);
  const cancelled = engine.indexRetained([bodyEdit], [...stable, moved].map(retain), nextHead);
  assert.throws(() => engine.indexRetained([definition], stable.map(retain)), /in-flight/);
  assert.equal(engine.cancel(), true);
  await assert.rejects(cancelled, { code: 'Cancelled' });
  assert.deepEqual(await engine.facts(true), latest.facts);
  assert.equal((await engine.impact(caller.path, 'invoke')).generation, latest.indexed.generation);
  await compare([bodyEdit], [...stable, moved], definition.path, statement, nextHead);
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

test('rankBatch releases partial inputs and keeps queued records independent of JS mutations', async () => {
  const full = 'é'.repeat(8192);
  const row = { ...fact, content: full, entities: [] };
  const invalid = { ...row, updatedAt: Infinity };
  let readContent = false;
  const badCount = { retrievalCount: -1, get content() { readContent = true; return full; } };
  assert.throws(() => rankBatch('', [], [badCount], 1), { code: 'InvalidArg' });
  assert.equal(readContent, false);
  assert.throws(() => rankBatch(full, [], [row, invalid], 1), { code: 'InvalidArg' });

  const pending = rankBatch(full, [], Array(7).fill(row), 1);
  row.content = 'changed';
  row.entities.push('another entity');
  row.trust = 0;
  const other = rankBatch('sqlite', [], [], 1);
  assert.throws(() => rankBatch('', [], [invalid], 1), { code: 'QueueFull' });
  const [scores, empty] = await Promise.all([pending, other]);
  assert.deepEqual(empty, []);
  assert.deepEqual(scores.map(score => score.scoreMillionths), Array(7).fill(1_000_000));
});

test('rankBatch releases both admission slots after a candidate getter throws', async () => {
  const candidate = {
    ...fact,
    get retrievalCount() {
      throw new Error('candidate getter failed');
    },
  };
  assert.throws(() => rankBatch('', [], [candidate], 1), /candidate getter failed/);
  assert.deepEqual(await Promise.all([
    rankBatch('', [], [], 1),
    rankBatch('', [], [], 1),
  ]), [[], []]);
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

test('rankBatch detaches each listener when a shared signal outlives its jobs', async () => {
  const controller = new AbortController();
  const { signal } = controller;
  const outstanding = () => getEventListeners(signal, 'abort').length;
  const first = rankBatch('sqlite', [], [fact], 1, signal);
  const second = rankBatch('', [], [], 1, signal);
  assert.equal(outstanding(), 2);
  assert.throws(() => rankBatch('', [], [], 1, signal), { code: 'QueueFull' });
  assert.equal(outstanding(), 2);
  await Promise.all([first, second]);
  assert.equal(outstanding(), 0);
  controller.abort();
  await assert.rejects(rankBatch('', [], [], 1, signal), { code: 'Cancelled' });
  assert.equal(outstanding(), 0);
});

test('rankBatch removes a listener registered by a throwing addEventListener override', async () => {
  const controller = new AbortController();
  const { signal } = controller;
  const addEventListener = signal.addEventListener;
  const failure = new Error('addEventListener failed');
  signal.addEventListener = function (...args) {
    addEventListener.apply(this, args);
    throw failure;
  };

  const removeEventListener = signal.removeEventListener;
  signal.removeEventListener = function (...args) {
    removeEventListener.apply(this, args);
    throw new Error('cleanup must not replace the registration error');
  };

  assert.throws(() => rankBatch('', [], [], 1, signal), error => error === failure);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  assert.deepEqual(await Promise.all([
    rankBatch('', [], [], 1),
    rankBatch('', [], [], 1),
  ]), [[], []]);
  controller.abort();
});

test('rankBatch rejects a failed removal and ignores a late abort from the retained listener', async () => {
  const controller = new AbortController();
  const { signal } = controller;
  const failure = new Error('removeEventListener failed');
  signal.removeEventListener = () => { throw failure; };

  await assert.rejects(rankBatch('', [], [], 1, signal), error => error === failure);
  const listeners = getEventListeners(signal, 'abort');
  assert.equal(listeners.length, 1);
  const pending = [rankBatch('', [], [], 1), rankBatch('', [], [], 1)];
  controller.abort();
  AbortSignal.prototype.removeEventListener.call(signal, 'abort', listeners[0]);
  assert.deepEqual(await Promise.all(pending), [[], []]);
});

test('rankBatch shares capacity across Node workers until settlement', async () => {
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const { rankBatch } = require(workerData.addon);
    const jobs = [rankBatch('', [], [], 1), rankBatch('', [], [], 1)];
    // Hold the JS settlement callbacks even if native work has finished.
    parentPort.postMessage('admitted');
    if (Atomics.wait(workerData.gate, 0, 0, 5000) === 'timed-out') throw Error('missing release');
    Promise.all(jobs).then(() => {
      parentPort.ref();
      parentPort.postMessage('settled');
    });
  `, { eval: true, workerData: { addon: resolve(addon), gate } });
  try {
    assert.deepEqual(await once(worker, 'message'), ['admitted']);
    assert.throws(() => rankBatch('', [], [], 1), { code: 'QueueFull' });
    const settled = once(worker, 'message');
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
    assert.deepEqual(await settled, ['settled']);
    assert.deepEqual(await Promise.all([rankBatch('', [], [], 1), rankBatch('', [], [], 1)]), [[], []]);
  } finally {
    await worker.terminate();
  }
});

test('rankBatch releases both admission slots after an unsettled worker terminates', () => {
  const script = `
    const assert = require('node:assert/strict');
    const { once } = require('node:events');
    const { Worker } = require('node:worker_threads');
    const addon = process.argv[1];
    const { rankBatch } = require(addon);

    (async () => {
      const gate = new Int32Array(new SharedArrayBuffer(4));
      const worker = new Worker(\`
        const { parentPort, workerData } = require('node:worker_threads');
        const { rankBatch } = require(workerData.addon);
        const jobs = [rankBatch('', [], [], 1), rankBatch('', [], [], 1)];
        // Hold the JS settlement callbacks even if native work has finished.
        parentPort.postMessage('admitted');
        if (Atomics.wait(workerData.gate, 0, 0, 5000) === 'timed-out') throw Error('missing termination');
        Promise.all(jobs).then(() => parentPort.postMessage('settled'));
      \`, { eval: true, workerData: { addon, gate } });
      try {
        assert.deepEqual(await once(worker, 'message'), ['admitted']);
        await worker.terminate();
        assert.deepEqual(
          await Promise.all([rankBatch('', [], [], 1), rankBatch('', [], [], 1)]),
          [[], []],
        );
        process.stdout.write('released');
      } finally {
        await worker.terminate();
      }
    })().catch(error => {
      console.error(error);
      process.exitCode = 1;
    });
  `;
  const result = execFileSync(process.execPath, ['-e', script, resolve(addon)], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(result, 'released');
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

test('partial paths have the same order across repository identities', async t => {
  const files = ['z.rs', 'b.rs', 'a.rs', 'd.rs'].map(path => ({
    path, source: 'fn broken(v: V) { v.(ok()); } fn ok() {}',
  }));
  for (const project of ['standalone', 'companion']) {
    const engine = new CodeEngine(project, 'workspace');
    t.after(() => engine.close());
    const indexed = await engine.index(files);
    assert.deepEqual(indexed.partialPaths, ['a.rs', 'b.rs', 'd.rs', 'z.rs']);
  }
});

test('partial extraction paths survive reuse and clear after a repair', async t => {
  const engine = new CodeEngine('partial-paths', 'workspace');
  t.after(() => engine.close());
  const broken = { path: 'broken.rs', source: 'fn broken(v: V) { v.(ok()); } fn ok() {}', pathRank: 0 };
  const healthy = { path: 'healthy.rs', source: 'fn healthy() {}', pathRank: 1 };
  const indexed = await engine.index([broken, healthy]);
  assert.deepEqual(indexed.partialPaths, [broken.path]);
  const retained = await engine.indexRetained([{ ...healthy, source: 'fn other() {}' }],
    [{ path: broken.path, digest: digest(broken.source), pathRank: 0 }]);
  assert.deepEqual(retained.partialPaths, [broken.path]);
  const repaired = await engine.index([{ ...broken, source: 'fn repaired() {}' }, healthy]);
  assert.deepEqual(repaired.partialPaths, []);
});

test('a file that did not parse lists only the uses that the answer does not show', async t => {
  const engine = new CodeEngine('fixture.partial-account', 'workspace');
  t.after(() => engine.close());
  const files = [
    { path: 'a.ts', source: [
      'export function other(x: number) { return x; }',
      'export function used(x: number) { return other(x); }',
    ].join('\n') },
    { path: 'b.ts', source: [
      "import { used } from './a';",
      "export function f(o: any) { return used(1) + o.used(2) + 'used'.length; }",
      'export function g(h: any) { return h(used); }',
      'export const bad = used used(;',
    ].join('\n') },
    { path: 'c.ts', source: [
      "import { used } from './d';",
      'export function h() { return used(); }',
      'export const bad = ;',
    ].join('\n') },
    { path: 'd.ts', source: 'export function used() {}' },
    { path: 'e.ts', source: [
      "import { other as used } from './a';",
      'export function i() { return used(1); }',
      'export const bad = ;',
    ].join('\n') },
  ];
  assert.deepEqual((await engine.index(files)).partialPaths, ['b.ts', 'c.ts', 'e.ts']);
  const open = async (operation, depth, name) => {
    const { places } = await engine.account(operation, depth, files, tmpdir(), [], 'a.ts', name);
    assert.ok(places.every(({ form }) => form === 'in code that did not parse'));
    return places.map(({ path, line, name }) => `${path}:${line} ${name}`);
  };
  // The member and the string stay beside the call. The import of c.ts leads elsewhere.
  const listed = ['b.ts:2 used', 'b.ts:2 used', 'b.ts:4 used', 'b.ts:4 used', 'c.ts:1 used', 'c.ts:2 used'];
  assert.deepEqual(await open('references', 1, 'used'), [...listed, 'e.ts:1 used', 'e.ts:2 used']);
  // A function that is handed on is no call.
  assert.deepEqual(await open('callers', 1, 'used'),
    [...listed.toSpliced(2, 0, 'b.ts:3 used'), 'e.ts:1 used', 'e.ts:2 used']);
  // Here `used` calls `other`, which the answer shows. The renamed import stays.
  assert.deepEqual((await open('callers', 2, 'other')).filter(place => /^e.*(other|used)$/.test(place)),
    ['e.ts:1 other', 'e.ts:1 used']);
});

// The full engine includes Lua, which the core code-index test profile deliberately omits.
test('Lua local functions publish calls on their enclosing function without binding shadows', async t => {
  const engine = new CodeEngine('fixture.lua', 'fixture.local');
  t.after(() => engine.close());
  const source = [
    'function work() end',
    'function start() end',
    'function helper() end',
    'function callback() end',
    'function run(callback)',
    '  local function helper()',
    '    work()',
    '    callback()',
    '  end',
    '  helper()',
    '  start()',
    'end',
    '',
  ].join('\n');
  await engine.index([{ path: 'run.lua', source }]);
  const facts = await engine.facts(true);
  const names = new Map(facts.symbols.map(symbol => [symbol.id, symbol.name]));
  const calls = facts.relations.filter(edge => edge.kind === 'calls')
    .map(edge => [names.get(edge.source), names.get(edge.target), source.slice(edge.startByte, edge.endByte)]);
  assert.deepEqual(calls.sort(), [['run', 'start', 'start'], ['run', 'work', 'work']]);
});

test('Python direct instance calls bind within a class and abstain after self is reassigned', async t => {
  const engine = new CodeEngine('fixture.python', 'fixture.receiver');
  t.after(() => engine.close());
  const source = [
    'class Reader:',
    '    def start(self):',
    '        self._peek()',
    '    def _peek(self): pass',
    'class Other:',
    '    def start(self):',
    '        self = Reader()',
    '        self._rebound()',
    '    def _rebound(self): pass',
    '    def _peek(self): pass',
    '',
  ].join('\n');
  await engine.index([{ path: 'reader.py', source }]);
  const facts = await engine.facts(true);
  const names = new Map(facts.symbols.map(symbol => [symbol.id, symbol.qualifiedName]));
  const calls = facts.relations.filter(edge => edge.kind === 'calls')
    .map(edge => [names.get(edge.source), names.get(edge.target)]);
  assert.deepEqual(calls.filter(([, name]) => name.endsWith('::_peek') || name.endsWith('::_rebound')),
    [['reader.py::Reader::start', 'reader.py::Reader::_peek']]);
});

test('parallel name accounting keeps withheld files in request order', async t => {
  const engine = new CodeEngine('fixture.account', 'checkout');
  t.after(() => engine.close());
  const path = 'src/lib.rs';
  const sources = [{ path, source: 'pub fn target() {}' }];
  await engine.index(sources);
  const others = Array.from({ length: 130 }, (_, i) => 'src/other' + i + '.rs');
  const hosted = others.filter((_, i) => i % 2 === 0).map(path => ({
    path, bytes: Buffer.from('fn unrelated() {}'), size: 17, missing: false,
  }));
  const account = await engine.account('callers', 1, sources, 'unused', others, path, 'target', undefined, hosted);
  assert.deepEqual(account.unreadable, others.filter((_, i) => i % 2 === 1));
});

test('a file that ends inside a comment does not refuse the files beside it', async t => {
  const engine = new CodeEngine('fixture.unterminated', 'checkout');
  t.after(() => engine.close());
  // The parser inserts the end of the file after `p`, a token whose name is a NUL byte.
  const indexed = await engine.index([
    { path: 'damaged.go', source: 'p /*\n\tB' },
    { path: 'whole.go', source: 'package app\n\nfunc Whole() {}\n' },
  ]);
  assert.deepEqual(indexed.partialPaths, ['damaged.go']);
  assert.equal((await engine.impact('whole.go', 'Whole')).selection, 'symbol');
});

test('an unfinished import does not refuse the files beside it', async t => {
  const engine = new CodeEngine('fixture.unfinished-imports', 'checkout');
  t.after(() => engine.close());
  const files = [
    ['side.ts', "import '';"],
    ['default.ts', "import x from '';"],
    ['forward.ts', "export * from '';"],
    ['alias.ts', "import { a as } from './whole';"],
    ['quoted.ts', "import { '' as b } from './whole';"],
    ['require.js', "const q = require('');"],
    ['pattern.js', "const { a: } = require('./whole');"],
    ['path.go', 'package app\nimport "example.org/"'],
  ].map(([path, source]) => ({ path, source: source + '\n' }));
  const indexed = await engine.index([...files, { path: 'whole.ts', source: 'export function whole() {}\n' }]);
  assert.equal(indexed.coverage.filesIndexed, files.length + 1);
  assert.equal((await engine.impact('whole.ts', 'whole')).selection, 'symbol');
});

test('accounting clears declaration homes between files with identical default exports', async t => {
  const engine = new CodeEngine('fixture.homes', 'checkout');
  t.after(() => engine.close());
  const sources = ['a.ts', 'b.ts'].map(path => ({ path, source: 'export default function target() {}' }));
  await engine.index(sources);
  for (const { path } of sources) {
    const answer = await engine.account('callers', 1, sources, 'unused', [], path, 'target', undefined, []);
    assert.deepEqual(answer.places.map(row => [row.path, row.form]), [[path, 'a default export']]);
  }
});

test('accounting isolates equal import and call spans across files', async t => {
  const engine = new CodeEngine('fixture.bindings', 'checkout');
  t.after(() => engine.close());
  const sources = [
    { path: 'a.ts', source: 'export function target() {}' },
    { path: 'bound.ts', source: "import { target } from './a';\nfunction use() { target(); }" },
    { path: 'open.ts', source: "import { target } from './z';\nfunction use() { target(); }" },
  ];
  await engine.index(sources);
  const answer = await engine.account('callers', 1, sources, 'unused', [], 'a.ts', 'target', undefined, []);
  assert.deepEqual(answer.places.map(row => [row.path, row.line]), [['open.ts', 1], ['open.ts', 2]]);
});

test('accounting follows transitive overrides and forgets removed base links', async t => {
  const engine = new CodeEngine('fixture.account', 'checkout');
  t.after(() => engine.close());
  const path = 'src/lib.ts';
  const read = async base => {
    const source = [
      'class Base { run() {} }',
      'class Middle extends Base {}',
      `class Child ${base} { run() {} }`,
      'function execute(base: Base) { base.run() }',
    ].join('\n');
    const sources = [{ path, source }];
    await engine.index(sources);
    const answer = await engine.account('callers', 1, sources, 'unused', [], path,
      'src/lib.ts::Child::run', undefined, []);
    return answer.places.map(row => [row.line, row.name]);
  };
  assert.deepEqual(await read('extends Middle'), [[4, 'run']]);
  assert.deepEqual(await read(''), []);
});

test('reach includes the frontier while accounting only follows names inside it', async t => {
  const engine = new CodeEngine('fixture.reach', 'checkout');
  t.after(() => engine.close());
  const path = 'src/lib.rs';
  const sources = [{ path, source: 'pub fn target() {}\npub fn caller() { target(); }' }];
  await engine.index(sources);
  const rows = await engine.reached('callers', 1, 1, path, 'target');
  assert.deepEqual(rows.map(row => [row.name, row.hop]), [['target', 0], ['caller', 1]]);
  const text = 'caller\r\n' + 'target\r\n'.repeat(25);
  const hosted = [{ path: 'notes.txt', bytes: Buffer.from(text), size: text.length, missing: false }];
  const account = depth => engine.account('callers', depth, sources, 'unused', ['notes.txt'],
    path, 'target', undefined, hosted);
  const shallow = await account(1);
  assert.deepEqual(shallow.places.map(row => row.line), Array.from({ length: 20 }, (_, i) => i + 2));
  assert.equal(shallow.morePlaces, 5);
  const deep = await account(2);
  assert.deepEqual(deep.places.map(row => row.line), Array.from({ length: 20 }, (_, i) => i + 1));
  assert.equal(deep.places[0].name, 'caller');
  assert.equal(deep.morePlaces, 6);
});

test('accounting withholds observations when matching declarations alone exceed the visit limit', async t => {
  const engine = new CodeEngine('fixture.account.seeds', 'checkout');
  t.after(() => engine.close());
  const path = 'lib.rs';
  const source = Array.from({ length: 2001 }, (_, i) => `pub fn item${i}() {}`).join('\n');
  const sources = [{ path, source }];
  await engine.index(sources);
  const hosted = [{ path: 'notes.txt', bytes: Buffer.from('item0'), size: 5, missing: false }];
  const read = end => engine.account('affected', 1, sources, 'unused', ['notes.txt'], path, undefined,
    { ranges: [{ start: 1, end }] }, hosted);
  const complete = await read(2000);
  assert.equal(complete.truncated, false);
  assert.ok(complete.places.some(row => row.path === 'notes.txt' && row.name === 'item0'));
  assert.deepEqual(await read(2001), { truncated: true, places: [], morePlaces: 0, unreadable: [] });
});

test('accounting withholds partial observations when the caller walk is truncated', async t => {
  const engine = new CodeEngine('fixture.account.capacity', 'checkout');
  t.after(() => engine.close());
  const path = 'lib.rs';
  const callers = Array.from({ length: 2000 }, (_, i) => 'pub fn f' + i + '() { target(); }');
  const sources = [{ path, source: ['pub fn target() {}', ...callers].join('\n') }];
  await engine.index(sources);
  const hosted = [{ path: 'notes.txt', bytes: Buffer.from('target'), size: 6, missing: false }];
  const read = name => engine.account('callers', 2, sources, 'unused', ['notes.txt'], path, name, undefined, hosted);
  assert.deepEqual(await read('target'), { truncated: true, places: [], morePlaces: 0, unreadable: [] });
  assert.equal((await read('f0')).truncated, false);
});

test('later accounting batches can displace earlier names without losing omissions', async t => {
  const engine = new CodeEngine('fixture.batches', 'checkout');
  t.after(() => engine.close());
  const path = 'src/lib.rs';
  const sources = [{ path, source: 'pub fn zebra() {}\npub fn alpha() { zebra(); }' }];
  await engine.index(sources);
  // Names arrive alphabetically, but every zebra precedes every alpha.
  const text = 'zebra\r\n'.repeat(18) + 'alpha\r\n'.repeat(300);
  const hosted = [{ path: 'notes.txt', bytes: Buffer.from(text), size: text.length, missing: false }];
  const result = await engine.account('callers', 2, sources, 'unused', ['notes.txt'],
    path, 'zebra', undefined, hosted);
  assert.deepEqual(result.places.map(row => row.name), [...Array(18).fill('zebra'), 'alpha', 'alpha']);
  assert.deepEqual(result.places.map(row => row.line), Array.from({ length: 20 }, (_, i) => i + 1));
  assert.equal(result.morePlaces, 298);
});

// The places that syntax leaves open in one file beside the index, for names that `home` declares.
async function openPlaces(t, home, path, source, { operation = 'references', name, filter } = {}) {
  const engine = new CodeEngine('fixture.name-sites', 'checkout');
  t.after(() => engine.close());
  await engine.index([home]);
  const bytes = Buffer.from(source);
  const hosted = [{ path, bytes, size: bytes.length, missing: false }];
  const { places, truncated, morePlaces, unreadable } = await engine.account(operation, 1, [], 'unused', [path],
    home.path, name, filter, hosted);
  assert.deepEqual({ truncated, morePlaces, unreadable }, { truncated: false, morePlaces: 0, unreadable: [] });
  assert.ok(places.every(place => place.path === path));
  return places;
}

const FORMS = {
  import: 'an import that was not resolved', value: 'a use that is no resolved call', member: 'a member of something',
  export: 'an export', type: 'a type', comment: 'a comment', string: 'a string or comment', text: 'text',
  broken: 'in code that did not parse', default: 'a default export',
};
const homeTs = { path: 'home.ts', source: 'export function it() {}\n' };
const homeRs = { path: 'home.rs', source: 'pub fn it() {}\n' };

async function expectForms(t, home, path, lines, expected) {
  const places = await openPlaces(t, home, path, lines.join('\n') + '\n', { name: 'it' });
  assert.deepEqual(places.map(({ line, form }) => `${line}:${form}`),
    expected.map(entry => entry.replace(/\w+$/, form => FORMS[form])), `${path}\n${lines.join('\n')}`);
}

test('TypeScript names keep locals, closing tags, members and values apart', async t => {
  // The parameter of line 3, the inner declaration of line 9 and its use are locals.
  await expectForms(t, homeTs, 'a.tsx', [
    "import { it, that as x } from './a';",
    'it(); [it]; const y = { it };',
    'function f(it: number) { return it; }',
    'a.it(); const key = { it: 1 }; a.b.it;',
    'const { it: z } = a;',
    '// it',
    "const text = 'it' + `it ${it}`;",
    'export { it };',
    'function g(q = it) { { const it = 1; it; } it; }',
    'const w = <it.X></it.X>;',
    'let v: typeof it;',
  ], ['1:import', '2:value', '2:value', '2:value', '4:member', '4:member', '4:member', '5:member', '6:comment',
    '7:string', '7:string', '7:value', '8:export', '9:value', '9:value', '10:value', '10:value', '11:type']);
  await expectForms(t, homeTs, 'a.tsx', ['const w = <it></it>;'], ['1:value']);
});

test('a name that leaves or enters a file differently is followed or disclosed', async t => {
  await expectForms(t, homeTs, 'a.ts', ["import { it as other } from './a';", 'other(); [other];', 'export { other };'],
    ['1:import', '1:import', '2:value', '2:value', '3:export']);
  await expectForms(t, homeTs, 'a.ts', ["export { it as that } from './a';"], ['1:export']);
  await expectForms(t, homeTs, 'a.ts', ['export default function it() {}'], []);
  await expectForms(t, homeTs, 'a.ts', ["const { it } = await import('./a');", 'it();'], ['1:member', '2:value']);
  await expectForms(t, homeRs, 'a.rs', ['pub use a::it as that;', 'use b::it as those;', 'fn f() { those(); }'],
    ['1:export', '2:import', '2:import', '3:value']);
});

test('Rust names are seen through macros, attributes and nested scopes', async t => {
  // Lines 1 and 3 declare the name. In g and h it is a local, except for the call that initializes it.
  await expectForms(t, homeRs, 'a.rs', [
    'pub fn it() {}',
    '#[serde(default = "it")]',
    'struct S { it: u8 }',
    'fn f(s: S) { s.it; vec![it(1), s.it, S { it: 1 }]; map(it); }',
    'fn g() { let it = it(); it; }',
    'fn h() { it(); fn it() {} }',
    'mod tests { use super::it; }',
  ], ['2:value', '4:member', '4:value', '4:member', '4:member', '4:value', '5:value', '7:import']);
  await expectForms(t, homeRs, 'a.rs', ['#[error("no it here")]', '#[with("a::it")]', 'use it::{a, b};', 'use a::it::b;'],
    ['1:comment', '2:comment', '3:import', '4:import']);
  await expectForms(t, homeRs, 'a.rs', ['#[serde(default = "util::it")]', 'struct S;'], ['1:comment']);
});

test('requested aliases keep their name and other aliases follow the import', async t => {
  const home = { path: 'home.ts', source: ['alpha', 'beta', 'first'].map(name => `export function ${name}() {}\n`).join('') };
  const source = "import { alpha as first, beta as second } from './lib';\nfirst(); second();\n";
  const places = await openPlaces(t, home, 'a.ts', source,
    { operation: 'affected', filter: { ranges: [{ start: 1, end: 3 }] } });
  assert.deepEqual(places.map(({ line, name, form }) => [line, name, form]), [
    [1, 'alpha', FORMS.import], [1, 'first', FORMS.import], [1, 'beta', FORMS.import], [1, 'beta', FORMS.import],
    [2, 'first', FORMS.value], [2, 'beta', FORMS.value],
  ]);
});

test('shadowing one alias leaves another alias of the same name visible', async t => {
  await expectForms(t, homeTs, 'a.ts', ["import { it as left } from './a';", "import { it as right } from './b';",
    'function f(left: number) { right(); left(); }'], ['1:import', '1:import', '2:import', '2:import', '3:value']);
});

test('markup, data and unknown languages are read by their words alone', async t => {
  for (const path of ['a.svelte', 'a.astro', 'a.md', 'a.json', 'a.toml', 'a.unknown', 'a.TS', 'Dockerfile.it']) {
    await expectForms(t, homeTs, path, ['it it'], ['1:text', '1:text']);
  }
  // A path without a dot is its own extension.
  await expectForms(t, homeTs, 'ts', ['it();'], ['1:value']);
  await expectForms(t, homeTs, 'a.ts', ['it(;'], ['1:broken']);
  // Past 1 MiB, or with lines of more than 400 bytes on average, a file is not worth a parse.
  await expectForms(t, homeTs, 'a.ts', ['it();', ' '.repeat(1024 * 1024)], ['1:text']);
  await expectForms(t, homeTs, 'a.ts', ['it();' + ' '.repeat(5000)], ['1:text']);
});

test('accounting reads the checkout itself when no host did', async t => {
  const engine = new CodeEngine('fixture.disk', 'checkout');
  const root = mkdtempSync(join(tmpdir(), 'tracedecay-account-'));
  t.after(() => {
    engine.close();
    rmSync(root, { recursive: true, force: true });
  });
  await engine.index([homeTs]);
  const wide = text => Buffer.from('\ufeff' + text, 'utf16le');
  const files = {
    'deep/a b.txt': 'one\nit\n',
    'little.txt': wide('é\nit\n'),
    'big.txt': wide('é\nit\n').swap16(),
    'latin.txt': Buffer.from('caf\xe9 it\n', 'latin1'),
    'data.bin': Buffer.from('\n\0it\0\n'),
    'unmarked.txt': wide('\nit\n').subarray(2),
    'long.txt': 'x'.repeat(3 * 1024 * 1024) + '\nit\n',
    'code.ts': 'it();\n',
    'silent.txt': 'other\n',
    'empty.txt': '',
  };
  mkdirSync(join(root, 'deep'));
  mkdirSync(join(root, 'folder'));
  for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
  const withheld = ['folder'];
  if (process.platform !== 'win32') {
    symlinkSync('code.ts', join(root, 'link.ts'));
    symlinkSync('nowhere', join(root, 'dangling.ts'));
    withheld.push('link.ts', 'dangling.ts', 'code.ts/below.ts');
    if (process.getuid() !== 0) {
      writeFileSync(join(root, 'locked.ts'), 'it();\n', { mode: 0 });
      withheld.push('locked.ts');
    }
    // Nobody writes to it, so waiting for it would never end.
    execFileSync('mkfifo', [join(root, 'pipe')]);
  }
  const others = [...Object.keys(files), 'gone.ts', 'gone/deeper.ts', 'pipe', join(root, 'code.ts'), ...withheld];
  const read = (sources, supplied) => engine.account('references', 1, sources, root, others, 'home.ts', 'it', undefined, supplied);
  const account = await read([]);
  assert.deepEqual(account.unreadable, withheld);
  assert.deepEqual(account.places.map(({ path, line, form }) => [path, line, form]), [
    ['deep/a b.txt', 2, FORMS.text], ['little.txt', 2, FORMS.text], ['big.txt', 2, FORMS.text], ['latin.txt', 1, FORMS.text],
    ['data.bin', 0, FORMS.text], ['unmarked.txt', 0, FORMS.text], ['long.txt', 2, FORMS.text],
    ['code.ts', 1, FORMS.value], [join(root, 'code.ts'), 1, FORMS.value],
  ]);
  // Supplied text wins over the same path on disk, and is never decoded.
  const edited = await read([{ path: 'code.ts', source: '\n\nit();\n\0' }]);
  assert.deepEqual(edited.places.filter(({ path }) => path === 'code.ts').map(({ line }) => line), [3, 3]);
  // A host that read the checkout answers for all of it.
  const hosted = await read([], [
    { path: 'code.ts', bytes: Buffer.from('it();\n'), size: 6, missing: false },
    { path: 'code.ts', bytes: Buffer.from('\nit();\n'), size: 7, missing: false },
  ]);
  assert.deepEqual(hosted.places.map(({ path, line }) => [path, line]), [['code.ts', 2]]);
  assert.deepEqual(hosted.unreadable, others.filter(path => path !== 'code.ts'));
});

test('cancelling an account withholds every place and leaves the engine usable', async t => {
  const engine = new CodeEngine('fixture.account.cancel', 'checkout');
  t.after(() => engine.close());
  await engine.index([homeTs]);
  const bytes = Buffer.from('it();\n'.repeat(170_000));
  const hosted = Array.from({ length: 96 }, (_, i) => ({ path: `f${i}.ts`, bytes, size: bytes.length, missing: false }));
  const read = files => engine.account('references', 1, [], 'unused', files.map(({ path }) => path), 'home.ts', 'it', undefined, files);
  for (const wait of [0, 30]) {
    const running = read(hosted);
    if (wait) await delay(wait);
    assert.equal(engine.cancel(), true);
    await assert.rejects(running, { code: 'Cancelled', message: 'code engine job was cancelled' });
  }
  const { places, morePlaces } = await read([{ path: 'a.ts', bytes: Buffer.from('it();\n'), size: 6, missing: false }]);
  assert.deepEqual([places.length, morePlaces], [1, 0]);
});

test('a read cancelled at any moment settles as cancelled and any other answers in full', async t => {
  const engine = new CodeEngine('fixture.read.cancel', 'checkout');
  t.after(() => engine.close());
  const files = Array.from({ length: 64 }, (_, i) => ({
    path: `f${i}.ts`,
    source: Array.from({ length: 40 }, (_, k) => `export function f${i}_${k}() { return f${i}_${(k + 1) % 40}(); }`).join('\n'),
  }));
  await engine.index(files);
  const reads = [
    () => engine.facts(true),
    () => engine.impact('f0.ts', 'f0_0'),
    () => engine.account('callers', 1, files, 'unused', [], 'f0.ts', 'f0_0', undefined, []),
  ];
  for (const read of reads) {
    const expected = await read();
    const started = performance.now();
    await read();
    const span = performance.now() - started;
    let cancelled = 0;
    // The last steps wait beyond the end of the job, so some cancellations
    // arrive when its entry has already stored an answer.
    for (let step = 0; step < 48; step++) {
      const running = read();
      const until = performance.now() + (span * step) / 32;
      while (performance.now() < until);
      if (engine.cancel()) {
        cancelled += 1;
        await assert.rejects(running, { code: 'Cancelled', message: 'code engine job was cancelled' });
      } else assert.deepEqual(await running, expected);
    }
    assert.ok(cancelled > 0);
  }
});

test('accounting distinguishes type references from calls without hiding unresolved values', async t => {
  const engine = new CodeEngine('fixture.judge', 'checkout');
  t.after(() => engine.close());
  const path = 'src/main.ts';
  const sources = [{ path, source: 'export function target() {}\nconst ref = target;\ntarget();' }];
  await engine.index(sources);
  const text = [
    'const alias = target;',
    'function local(target: string) { return target; }',
    'type N = typeof target;',
    '// target',
    'const value = "target";',
    'obj.target();',
  ].join('\n');
  const hosted = [{ path: 'other.ts', bytes: Buffer.from(text), size: text.length, missing: false }];
  for (const op of ['callers', 'references', 'impact']) {
    const answer = await engine.account(op, 1, sources, 'unused', ['other.ts'], path, 'target', undefined, hosted);
    assert.deepEqual(answer.places.map(row => [row.path, row.line, row.form]), [
      [path, 2, 'a use that is no resolved call'],
      ['other.ts', 1, 'a use that is no resolved call'],
      ...(op === 'callers' ? [] : [['other.ts', 3, 'a type']]),
      ['other.ts', 4, 'a comment'],
      ['other.ts', 5, 'a string or comment'],
      ['other.ts', 6, 'a member of something'],
    ]);
  }
});

test('import projection preserves the final binding after a full batch', async t => {
  const engine = new CodeEngine('fixture.project', 'fixture.worktree');
  t.after(() => engine.close());
  const names = Array.from({ length: 1024 }, (_, i) => 'other as alias' + i);
  const source = "import {" + names.join(', ') + ", target} from './a';";
  await engine.index([
    { path: 'a.ts', source: 'export function target() {} export function other() {}' },
    { path: 'b.ts', source },
  ]);
  const facts = await engine.facts(true);
  assert.equal(facts.imports.length, 1025);
  assert.equal(facts.imports.at(-1).importedName, 'target');
  const result = await engine.selectProjectCodeV1('references', 50, 1, 'a.ts', 'target');
  assert.deepEqual(result.relations.filter(row => row.kind === 'imports')
    .map(row => [row.source, row.name, row.authority]), [['file:b.ts', 'target', 'name_resolved']]);
});

test('impact follows module imports after bindings and excludes function-local uses', async t => {
  const engine = new CodeEngine('fixture.project', 'fixture.worktree');
  t.after(() => engine.close());
  await engine.index([
    { path: 'a.ts', source: 'export function target() {}' },
    { path: 'b.ts', source: "import {target} from './a'; export function run(){target()}" },
    { path: 'c.ts', source: "import {target} from './a'; export const value = 1;" },
    { path: 'd.ts', source: "import './b'; import './c';" },
  ]);
  const select = operation => engine.selectProjectCodeV1(operation, 50, 4, 'a.ts', 'target');
  const imports = result => result.relations.filter(row => row.kind === 'imports')
    .map(row => [row.source, row.name, row.authority]);
  const bindings = [['file:b.ts', 'target', 'name_resolved'], ['file:c.ts', 'target', 'name_resolved']];
  assert.deepEqual(imports(await select('impact')), [...bindings, ['file:d.ts', './c', 'module_resolved']]);
  assert.deepEqual(imports(await select('references')), bindings);
});

test('references show the file only when there is no enclosing declaration', async t => {
  const engine = new CodeEngine('fixture.project', 'fixture.worktree');
  t.after(() => engine.close());
  await engine.index([{ path: 'a.ts', source: 'export class Container { method() {} }' }]);
  for (const depth of [1, 3]) {
    const references = name => engine.selectProjectCodeV1('references', 50, depth, 'a.ts', name);
    const outer = await references('Container');
    const inner = await references('method');
    const parents = result => result.relations.map(row => [row.kind, row.authority, row.source]);
    assert.deepEqual(parents(outer), [['contains', 'file_membership', 'file:a.ts']]);
    assert.deepEqual(parents(inner), [['contains', 'syntax_exact', outer.symbols[0].id]]);
  }
});
