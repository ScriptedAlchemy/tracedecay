const assert = require('node:assert/strict');
const { createHook } = require('node:async_hooks');
const { execFileSync } = require('node:child_process');
const { appendFileSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { setTimeout: wait } = require('node:timers/promises');
const { native: { WordIndex, WordView } } = require('./support/graph.cjs');

const nowhere = process.platform === 'win32' ? 'NUL' : '/dev/null';
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
  GIT_CONFIG_GLOBAL: nowhere, GIT_CONFIG_NOSYSTEM: '1' };

const sources = {
  'plain.ts': 'export const plain = 1;\n',
  'bare.ts': 'export const bare = 1;',
  'accents.ts': '// Größe\nexport const größe = "\\nused";\n',
  'marked.ts': '\ufeffexport const marked = 1;\n',
  'latin.c': Buffer.from('// caf\xe9\nint latin(void);\n', 'latin1'),
  'wide.cs': Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('class Wide {}\n', 'utf16le')]),
  'data.c': 'int data;\0\n',
  'empty.ts': '',
  'mixed.ts': 'export const one = 1;\r\nexport const two = 2;\n',
  'generated.ts': '// @generated\nexport const made = 1;\n',
};
const states = ['edited', 'restored', 'staged', 'stagedThenEdited', 'assumed', 'skipped', 'deleted'];

/** A linked worktree as `git checkout` leaves it, with or without carriage returns. */
function checkout(t, crlf) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'td-blobs-')));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const main = join(folder, 'main'), root = join(folder, 'tree');
  const run = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args],
    { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  run(folder, 'init', '-q', main);
  for (const [path, text] of Object.entries(sources)) writeFileSync(join(main, path), text);
  for (const state of states) writeFileSync(join(main, state + '.ts'), `export const before = '${state}';\n`);
  run(main, '-c', 'core.autocrlf=false', 'add', '.');
  run(main, 'commit', '-qm', 'one');
  run(main, 'config', 'core.autocrlf', String(crlf));
  run(main, 'worktree', 'add', '-q', '--detach', root);
  return { root, git: (...args) => run(root, ...args) };
}

const gitIndex = (git, before, args = ['cat-file', '--batch']) =>
  ({ program: 'git', args, env, entries: git('ls-files', '--stage', '--debug', '-z'), before, converted: [] });

/** All that a view tells about these files. */
function told(view) {
  const names = ['plain', 'bare', 'größe', 'used', 'marked', 'latin', 'Wide', 'data', 'one', 'two', 'made', 'generated header', 'before', 'after', ...states];
  return { holders: view.holders(names), sizes: view.sizes(), leftOut: view.leftOut(), data: view.data(), links: view.links(), rank: view.rank(['before']) };
}

for (const crlf of [false, true]) test(`unchanged files read from Git hold the same words as on disk ${crlf ? 'with' : 'without'} carriage returns`, async t => {
  const { root, git } = checkout(t, crlf);
  const paths = readdirSync(root).filter(name => name !== '.git');
  assert.equal(paths.length, Object.keys(sources).length + states.length);
  // The files were written just before the index. A later time stands for an index that was written later.
  const later = Date.now() + 60_000;
  const both = async (paths, index) => {
    const git = await new WordIndex().refresh(root, paths, 1, undefined, undefined, index);
    assert.deepEqual(told(git), told(await new WordIndex().refresh(root, paths, 1)));
    return git.fromGit;
  };
  assert.equal(statSync(join(root, 'plain.ts')).size, sources['plain.ts'].length + Number(crlf));
  assert.equal(await both(paths, gitIndex(git, later)), paths.length);
  assert.equal(await both(paths, gitIndex(git, 0)), 0, 'an index as old as the files proves nothing');
  assert.equal(await both(paths, { ...gitIndex(git, later), converted: ['plain.ts'] }), paths.length - 1);
  // A shallow or partial clone can lack a blob, and Git can fail or be gone.
  const lost = gitIndex(git, later);
  const [blob] = git('rev-parse', 'HEAD:plain.ts').split('\n');
  assert.equal(await both(paths, { ...lost, entries: lost.entries.replace(blob, '1'.repeat(40)) }), paths.length - 1);
  assert.equal(await both(paths, gitIndex(git, later, ['--no-such-option'])), 0);
  assert.equal(await both(paths, { ...lost, program: join(root, 'no-git') }), 0);

  const settled = Date.now() + 1;
  await wait(20);
  const file = state => join(root, state + '.ts'), text = state => `export const after! = '${state}';\n`;
  writeFileSync(file('edited'), text('edited'));
  const { atime, mtime } = statSync(file('restored'));
  writeFileSync(file('restored'), `export const after! = 'restored';${crlf ? '\r' : ''}\n`);
  utimesSync(file('restored'), atime, mtime);
  writeFileSync(file('staged'), text('staged'));
  writeFileSync(file('stagedThenEdited'), text('staged'));
  git('-c', 'core.safecrlf=false', 'add', 'staged.ts', 'stagedThenEdited.ts');
  appendFileSync(file('stagedThenEdited'), 'after\n');
  git('update-index', '--assume-unchanged', 'assumed.ts');
  git('update-index', '--skip-worktree', 'skipped.ts');
  writeFileSync(file('assumed'), text('assumed'));
  writeFileSync(file('skipped'), text('skipped'));
  rmSync(file('deleted'));
  writeFileSync(join(root, 'untracked.ts'), text('untracked'));
  writeFileSync(join(root, 'intended.ts'), text('intended'));
  git('add', '-N', 'intended.ts');
  // Only the unchanged files and the staged one count, once the index is newer than them.
  const all = [...paths, 'untracked.ts', 'intended.ts'];
  const now = await both(all, gitIndex(git, process.platform === 'win32' ? settled : later));
  assert.equal(now, Object.keys(sources).length + Number(process.platform !== 'win32'));

  // Git only fills the index. After that, the times on disk decide as before.
  const index = new WordIndex();
  await index.refresh(root, ['plain.ts'], 1, undefined, undefined, gitIndex(git, later));
  writeFileSync(join(root, 'plain.ts'), 'export const fresh = 1;\n');
  const [holder] = (await index.refresh(root, ['plain.ts'], 2, undefined, undefined, gitIndex(git, later))).holders(['fresh']);
  assert.deepEqual([...holder.files], [0]);
});

test('parallel source batches preserve complete rows and bound generated header matching', async () => {
  const buffers = Array.from({ length: 97 }, (_, i) => {
    const header = i === 0 ? '// @generated\r\n'
      : i === 32 ? '\n'.repeat(9) + '// @generated\n'
      : i === 64 ? '\n'.repeat(10) + '// @generated\n'
      : i === 96 ? ' '.repeat(999) + 'ü @generated\n'
      : '';
    return { path: 'unit' + i + '.ts', text: header + 'export const item' + i + ' = 1;' };
  });
  const index = new WordIndex();
  const view = await index.refresh('test', buffers.map(row => row.path), 1, buffers);
  assert.equal(view.changed, buffers.length);
  assert.equal(view.pending, 0);
  const [header, ...names] = view.holders(['generated header', ...buffers.map((_, i) => 'item' + i)]);
  assert.deepEqual([...header.files], [0, 32]);
  names.forEach((held, i) => assert.deepEqual([...held.files], [i]));
});

test('cancelling a queued refresh twice leaves its ticket reusable', async () => {
  const index = new WordIndex();
  const buffers = [{ path: 'unit.ts', text: 'export const recovered = 1;' }];
  const refresh = () => index.refresh('test', ['unit.ts'], 7, buffers);
  // Node creates the result promise after ticket registration and before
  // queueing the native work. Cancel there so a fast worker cannot win.
  const hook = createHook({
    init(_, type) {
      if (type !== 'PROMISE') return;
      hook.disable();
      index.cancel(7);
      index.cancel(7);
    },
  });
  let pending;
  hook.enable();
  try {
    pending = refresh();
  } finally {
    hook.disable();
  }
  await assert.rejects(pending, { code: 'Cancelled' });
  const view = await refresh();
  assert.deepEqual([...view.holders(['recovered'])[0].files], [0]);
});

test('a stopped refresh hides cached words until their files are checked again', async () => {
  const index = new WordIndex();
  const buffers = Array.from({ length: 65 }, (_, i) => ({ path: i + '.ts', text: 'export const prior = 1;' }));
  const paths = buffers.map(row => row.path);
  await index.refresh('test', paths, 1, buffers);
  const edited = paths.map(path => ({ path, text: 'export const updated = 2;' }));
  const stopped = await index.refresh('test', paths, 2, edited, 0);
  assert.equal(stopped.pending, paths.length);
  assert.equal(stopped.changed, 0);
  assert.deepEqual([...stopped.holders(['prior'])[0].files], []);
  const resumed = await index.refresh('test', paths, 3, edited);
  assert.equal(resumed.pending, 0);
  assert.deepEqual([...resumed.holders(['updated'])[0].files], paths.map((_, i) => i));
});

test('an index keeps refreshing after the process has given out all its slots once', async () => {
  // Each reader of a refresh holds one of the 65,536 slots of the process while it reads.
  const index = new WordIndex(), files = [{ path: 'a.ts', text: 'alpha' }];
  for (let ticket = 1; ticket <= 65_537; ticket++) await index.refresh('slots', ['a.ts'], ticket, files);
  const view = await index.refresh('slots', ['a.ts'], 65_538, files);
  assert.equal(view.holders(['alpha']).length, 1);
});

test('retained word queries survive replacement and clearing shared rows', async t => {
  const root = mkdtempSync(join(tmpdir(), 'td-words-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const index = new WordIndex();
  const paths = ['one.ts', 'two.ts', 'split.ts', 'empty.ts'];
  const buffers = paths.map((path, i) => ({ path, text: [
    'export function alpha_beta() { return used; }',
    'export function alpha_beta() { return used; }',
    'const alpha = 1; const beta = 2;',
    '',
  ][i] }));
  const old = await index.refresh(root, paths, 1, buffers);
  const current = await index.refresh(root, paths, 2, [{path: paths[0], text: 'const replaced = 42;'}, ...buffers.slice(1)]);
  index.clear();
  assert.deepEqual([...current.holdingParts(['alpha', 'beta'])], [1, 2]);
  assert.deepEqual([...old.holdingParts(['alpha', 'beta'])], [0, 1, 2]);
  const ranked = old.rank(['alpha', 'beta']);
  assert.deepEqual([...ranked.files], [0, 1, 2]);
  assert.deepEqual([...ranked.scores], [7, 7, 3]);
  assert.deepEqual([...ranked.every], [1, 1, 1]);
  assert.equal(ranked.declared[2], 0);
  const [use, missing, repeated] = old.holders(['used', 'absent', 'used']);
  assert.deepEqual([...use.files], [0, 1]);
  assert.deepEqual([...use.evidence], [0, 0]);
  assert.deepEqual(repeated, use);
  assert.equal(missing.files.length, 0);
});

test('word queries return independent JS typed arrays even for duplicate and empty results', async () => {
  const index = new WordIndex();
  const paths = ['item.ts'];
  const view = await index.refresh('test', paths, 1, [{ path: paths[0], text: 'const uniqueName = 1;' }]);
  index.clear();
  const ranked = view.rank(['unique']);
  assert.deepEqual(Object.keys(ranked), ['files', 'scores', 'declared', 'every']);
  assert.deepEqual(ranked.files, Uint32Array.of(0));
  for (const key of ['scores', 'declared', 'every']) {
    assert.equal(ranked[key].constructor, Uint8Array);
    assert.equal(ranked[key].length, 1);
  }
  assert.deepEqual(view.holdingParts(['missing']), new Uint32Array());
  assert.deepEqual(view.holders([]), []);
  const [first, second, empty] = view.holders(['uniqueName', 'uniqueName', 'missing']);
  const evidence = second.evidence[0];
  first.files[0] = 42;
  first.evidence[0] = 255;
  ranked.files[0] = 13;
  assert.deepEqual(second, { files: Uint32Array.of(0), evidence: Uint8Array.of(evidence) });
  assert.deepEqual(empty, { files: new Uint32Array(), evidence: new Uint8Array() });
  assert.deepEqual(view.rank(['unique']).files, Uint32Array.of(0));
});

test('vocabulary scores compact names, repeated parts and expanding Unicode folds', async () => {
  const names = ['AlphaBeta', 'alpha_beta', 'AlphaBetaExtra', 'BetaAlpha', 'alpha', 'Größe', 'İsim'];
  const buffers = names.map((name, i) => ({ path: i + '.ts', text: 'export const ' + name + ' = 1;' }));
  const view = await new WordIndex().refresh('test', buffers.map(row => row.path), 1, buffers);
  const ranked = view.rank(['alpha', 'beta']);
  assert.deepEqual([...ranked.files], [0, 1, 2, 3, 4]);
  assert.deepEqual([...ranked.scores], [7, 7, 5, 4, 3]);
  assert.deepEqual([...view.holdingParts(['alpha', 'beta'])], [0, 1, 2, 3]);
  assert.deepEqual([...view.rank(['alpha', 'alpha']).scores], [4, 4, 4, 4, 6]);
  assert.deepEqual([...view.rank(['beta']).scores], [2, 2, 2, 3]);
  assert.deepEqual([...view.holdingParts(['größe'])], [5]);
  assert.deepEqual([...view.rank(['i\u0307sim']).files], [6]);
  assert.deepEqual([...view.holdingParts([])], []);
});

test('old views keep exact spellings after vocabulary growth across refreshes', async () => {
  const index = new WordIndex();
  const first = await index.refresh('test', ['first.ts'], 1, [
    { path: 'first.ts', text: 'const Entry = entry + Größe;' },
  ]);
  const buffers = Array.from({ length: 320 }, (_, i) => ({
    path: i + '.ts', text: 'const Entry' + i + ' = Entry + entry;',
  }));
  const next = await index.refresh('test', buffers.map(row => row.path), 2, buffers);
  const [upper, lower, absent, unicode] = first.holders(['Entry', 'entry', 'Entry319', 'Größe']);
  assert.deepEqual([...upper.files], [0]);
  assert.deepEqual([...lower.files], [0]);
  assert.deepEqual([...absent.files], []);
  assert.deepEqual([...unicode.files], [0]);
  const [last, shared, wrongCase] = next.holders(['Entry319', 'Entry', 'entry319']);
  assert.deepEqual([...last.files], [319]);
  assert.equal(shared.files.length, buffers.length);
  assert.deepEqual([...wrongCase.files], []);
});

test('hosted checkout eviction preserves refreshed roots and previously returned views', async () => {
  const index = new WordIndex();
  const load = (root, version, name) => {
    const bytes = Buffer.from('export const ' + name + ' = 1;');
    return index.refresh(root, ['a.ts'], 1, undefined, undefined, undefined,
      [{ path: 'a.ts', bytes, version, size: bytes.length, missing: false }]);
  };
  const original = await load('root0', '', 'OriginalName');
  for (let i = 1; i < 16; i++) await load('root' + i, '', 'NeighborName');
  assert.equal((await load('root0', '', 'OriginalName')).changed, 0);
  await load('root16', '', 'NewestName');
  assert.equal((await load('root0', '', 'OriginalName')).changed, 0);
  assert.equal((await load('root1', '', 'NeighborName')).changed, 1);
  const replaced = await load('root0', 'new', 'ChangedName');
  assert.equal(replaced.changed, 1);
  assert.deepEqual([...replaced.holders(['ChangedName'])[0].files], [0]);
  assert.equal((await load('root0', undefined, 'UnknownVersion')).changed, 1);
  assert.equal((await load('root0', undefined, 'UnknownVersion')).changed, 1);
  index.clear();
  assert.deepEqual([...original.holders(['OriginalName'])[0].files], [0]);
  assert.deepEqual([...replaced.holders(['OriginalName'])[0].files], []);
});

test('checkout scans keep long word lists, escape suffixes and bare module uses', async () => {
  const buffers = [
    { path: 'names.txt', text: Array.from({ length: 257 }, (_, i) => 'word' + i).join(' ') },
    { path: 'escapes.ts', text: '// \\nused café—right $sigil' },
    { path: 'bare.ts', text: "import * as util from './tools/index';\nexport { util };" },
    { path: 'qualified.ts', text: "import * as util from './tools/index';\nexport const f = util\u00a0.foo;" },
  ];
  const view = await new WordIndex().refresh('test', buffers.map(row => row.path), 1, buffers);
  const names = ['word127', 'word128', 'word255', 'word256', 'nused', 'used', 'café', 'right', '$sigil', 'sigil', 'whole module tools'];
  assert.deepEqual(view.holders(names).map(row => [...row.files]),
    [[0], [0], [0], [0], [1], [1], [1], [1], [1], [1], [2]]);
});

test('mentions find a name wherever Git finds a word, and many names at once hold what each one does', async () => {
  const texts = ['hit(); hit();', 'überhit', 'hit漢 mis\u00e9hit\u00e9d', 'hits _hit hit2', 'a.hit$b', 'export class hit {}', '\u00a0hit\u00b2', ''];
  const buffers = texts.map((text, i) => ({ path: i + '.ts', text }));
  const view = await new WordIndex().refresh('test', buffers.map(row => row.path), 1, buffers);
  const git = texts.flatMap((text, i) => /(?<![A-Za-z0-9_])hit(?![A-Za-z0-9_])/.test(text) ? [i] : []);
  assert.deepEqual([...view.mentions(['hit'])[0].files], git);
  assert.deepEqual([...view.holders(['hit'])[0].files], [0, 4, 5]);
  const names = ['hit', 'absent', 'hits', '_hit', 'hit', ...Array.from({ length: 80 }, (_, i) => 'none' + i)];
  assert.deepEqual(view.holders(names), names.map(name => view.holders([name])[0]));
  assert.deepEqual(view.mentions(names), names.map(name => view.mentions([name])[0]));
});

test('labels count a combining mark as part of a word, but not a superscript', async () => {
  const buffers = [
    { path: 'marked.ts', text: "import * as cafe\u0301 from './pkg';\nexport { cafe\u0301 };" },
    { path: 'longer.ts', text: '// @generated\u0301\nexport const one = 1;' },
    { path: 'exact.ts', text: '// @generated\nexport const two = 2;' },
    // A superscript is a number, but it does not continue a word.
    { path: 'noted.ts', text: '// @generated\u00b2\nexport const three = 3;' },
  ];
  const view = await new WordIndex().refresh('test', buffers.map(row => row.path), 1, buffers);
  const [module, header] = view.holders(['whole module pkg', 'generated header']);
  assert.deepEqual([...module.files], [0]);
  assert.deepEqual([...header.files], [2, 3]);
});

test('a single row combines repeated declarations, uses and star exports', async () => {
  const buffers = [
    { path: 'api.ts', text: "export * from './lib';\nexport class Café {}\n" + 'new Café();\n'.repeat(1024) },
    { path: 'user.ts', text: 'new Café();' },
  ];
  const view = await new WordIndex().refresh('test', buffers.map(row => row.path), 1, buffers);
  const [name, star] = view.holders(['Café', 'export *']);
  assert.deepEqual([...name.files], [0, 1]);
  assert.deepEqual([...name.evidence], [4, 0]);
  assert.deepEqual([...star.files], [0]);
  assert.deepEqual([...star.evidence], [0]);
});

test('word arguments fail synchronously before a ticket is registered', async () => {
  const index = new WordIndex();
  assert.throws(() => index.cancel(), {
    code: 'NumberExpected', message: 'Failed to convert napi value Undefined into rust type `u32`',
  });
  assert.throws(() => index.refresh('test', {}, 1), {
    code: 'ArrayExpected', message: 'Failed to get Array length',
  });
  assert.throws(() => index.refresh('test', [], 1, [{}]), {
    code: 'InvalidArg', message: 'Missing field `path`',
  });
  assert.throws(() => index.refresh('test', [], 1, [{path: 'a', text: 1}]), {
    code: 'StringExpected', message: 'Failed to convert JavaScript value `Number 1 ` into rust type `String` on Buffer.text',
  });
  const view = await index.refresh('test', [], 1);
  for (const method of ['rank', 'holdingParts', 'holders', 'mentions']) {
    assert.throws(() => view[method]([1]), {
      code: 'StringExpected', message: 'Failed to convert JavaScript value `Number 1 ` into rust type `String`',
    });
  }
});

test('hosted refresh withholds disk content and prefers the last editor buffer', async t => {
  const root = mkdtempSync(join(tmpdir(), 'td-hosted-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  writeFileSync(join(root, 'disk.ts'), 'const leaked = 1;');
  const view = await new WordIndex().refresh(root, ['disk.ts', 'edit.ts', 'missing.ts', 'wide.ts'], 1,
    [{path: 'edit.ts', text: 'obsolete'}, {path: 'edit.ts', text: 'visible'}], null, null, [
      {path: 'missing.ts', size: 0, missing: true},
      {path: 'wide.ts', size: 10, missing: false, bytes: Uint8Array.of(254, 255, 0, 87, 0, 105, 0, 100, 0, 101)},
    ]);
  assert.deepEqual([...view.leftOut()], [0]);
  assert.deepEqual(view.holders(['leaked', 'obsolete', 'visible', 'Wide']).map(row => [...row.files]), [[], [], [1], [3]]);
  const sizes = view.sizes();
  sizes.fill(42);
  assert.deepEqual([...view.sizes()], [0, 7, 0, 10]);
});

test('a hosted file that came without its bytes is read when they come', async () => {
  const index = new WordIndex(), file = { path: 'late.ts', size: 5, version: 'v1', missing: false };
  const refresh = (ticket, hosted) => index.refresh('late', ['late.ts'], ticket, [], null, null, [hosted]);
  assert.deepEqual([...(await refresh(1, file)).leftOut()], [0]);
  const view = await refresh(2, { ...file, bytes: Buffer.from('later') });
  assert.deepEqual([[...view.leftOut()], view.holders(['later'])[0].files.length], [[], 1]);
  // The words of a version that was read need no bytes again.
  assert.equal((await refresh(3, file)).holders(['later'])[0].files.length, 1);
});

// Windows has no small limit of open files to run into.
if (process.platform !== 'win32') test('a file that could not be opened once is read by the next refresh', t => {
  const root = mkdtempSync(join(tmpdir(), 'td-words-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'late.ts'), 'export const late = 1;\n');
  const script = `
    const { openSync, closeSync } = require('node:fs'), { resolve } = require('node:path');
    const { WordIndex } = require(resolve(process.env.TRACEDECAY_ENGINE_ADDON));
    const index = new WordIndex(), refresh = ticket => index.refresh(process.argv[1], ['late.ts'], ticket);
    (async () => {
      const held = [];
      try { for (;;) held.push(openSync('/dev/null')); } catch {}
      const refused = await refresh(1);
      held.forEach(closeSync);
      console.log(JSON.stringify([refused.leftOut().length, (await refresh(2)).leftOut().length]));
    })();`;
  const run = 'ulimit -n 100 && exec "$0" "$@"';
  assert.equal(execFileSync('sh', ['-c', run, process.execPath, '-e', script, root],
    { encoding: 'utf8' }).trim(), '[1,0]');
});

test('word views are created only by refresh and hosted bytes must be Uint8Array', async () => {
  assert.throws(() => new WordView(), { message: 'Class contains no `constructor`, can not new it!' });
  const index = new WordIndex();
  assert.throws(() => index.refresh('test', ['a'], 1, null, null, null,
    [{path: 'a', bytes: new Uint32Array(), size: 0, missing: false}]), {
    code: 'InvalidArg', message: 'Expected Uint8Array, got Uint32Array on CheckoutSource.bytes',
  });
  const view = await index.refresh('test', [], 1);
  assert.ok(view instanceof WordView);
  assert.throws(() => Object.getOwnPropertyDescriptor(WordView.prototype, 'bytes').get.call(index));
});

test('an empty vocabulary remains queryable after the index has been filled and cleared', async () => {
  const index = new WordIndex();
  const empty = await index.refresh('empty', [], 1);
  const full = await index.refresh('empty', ['a.ts'], 2, [{path: 'a.ts', text: 'const visible = 1;'}]);
  index.clear();
  assert.deepEqual([...empty.rank(['visible']).files], []);
  assert.deepEqual([...empty.holdingParts(['visible'])], []);
  assert.deepEqual([...empty.holders(['visible'])[0].files], []);
  assert.deepEqual([...full.holders(['visible'])[0].files], [0]);
});
