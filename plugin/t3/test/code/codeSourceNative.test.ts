import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { createReader } from '../../engine.mjs';
import { makeSourceLookup, readCheckoutFile } from '../../src/core/codeSource.ts';
import { ProjectCodeQuery, ProjectCodeQueryResult } from '../../src/core/projectCode.ts';
import { nativeAddon } from '../engineResources.mjs';

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const gitEnv = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const strict = { onExcessProperty: 'error' } as const;

const greetDeclaration = 'export function greet(name: string) {\n  return `hello ${name}`;\n}\n';
const defs = `// Greeting helpers.\n${greetDeclaration}\nexport const farewell = 'bye';\n`;
const otherDeclaration = 'export function greet(name: string) {\n  return `hi ${name}`;\n}\n';
const other = `export function wave() { return 0; }\n\n${otherDeclaration}`;

class StorageError extends Schema.TaggedError<StorageError>()('FeatureProjectStorageError', {
  reason: Schema.Literals(['unavailable', 'invalid-input']),
}) {}
const invalidInput = () => new StorageError({ reason: 'invalid-input' });
const unavailable = () => new StorageError({ reason: 'unavailable' });
const decodeQuery = Schema.decodeUnknownEffect(ProjectCodeQuery, strict);
const decodeResult = Schema.decodeUnknownEffect(ProjectCodeQueryResult, strict);

// The projectCode method of openStandaloneQueries, without its evidence check,
// over a real native reader. Retained mode serves the answer the reader gave
// before a later save, as a worker holding that generation would.
function nativeProjectCode(reader: ReturnType<typeof createReader>, checkoutPath: string) {
  const answers = new Map<string, typeof ProjectCodeQueryResult.Type>();
  const state = { retained: false, queries: [] as (typeof ProjectCodeQuery.Type)[] };
  const projectCode = (input: unknown) => Effect.gen(function* () {
    const query = yield* decodeQuery(input).pipe(Effect.mapError(invalidInput));
    const key = JSON.stringify(query);
    if (state.retained) {
      const answer = answers.get(key);
      assert.ok(answer, `no retained answer for ${key}`);
      return answer;
    }
    state.queries.push(query);
    const value = yield* Effect.tryPromise({ try: () => reader.query(null, { projectCode: query }), catch: unavailable });
    const result = yield* decodeResult(value).pipe(Effect.mapError(unavailable));
    if (result.operation !== query.operation || result.checkoutPath !== checkoutPath) return yield* unavailable();
    answers.set(key, result);
    return result;
  });
  return { projectCode, state };
}

async function fixture(t: TestContext, files: Record<string, string>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-code-source-native-')));
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-code-source-outside-')));
  let reader: ReturnType<typeof createReader> | undefined;
  t.onTestFinished(async () => {
    reader?.close();
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { env: gitEnv, encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '-b', 'main', root], { env: gitEnv });
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  git('add', '-A');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '-qm', 'fixture');
  reader = createReader({ projectId: 'code-source-native', workspaceRoot: root }, nativeAddon);
  await reader.ready;
  const native = nativeProjectCode(reader, root);
  const lookupWith = (readFile: Parameters<typeof makeSourceLookup>[0]['readFile']) => makeSourceLookup({ checkoutPath: root, projectCode: native.projectCode, readFile });
  const source = lookupWith(readCheckoutFile(root));
  return {
    root, outside, native, head: git('rev-parse', 'HEAD'), lookupWith,
    lookup: (input: unknown) => Effect.runPromise(source.lookup(input)),
    refusal: (input: unknown, using = source) => Effect.runPromise(Effect.flip(using.lookup(input))),
    // The symbol and generation the native reader reports for one file.
    declared: async (name: string, filePath: string) => {
      const result = await Effect.runPromise(native.projectCode({ operation: 'symbols', name, filePath }));
      const nodes = result.nodes.filter(node => node.name === name && node.path === filePath);
      assert.equal(nodes.length, 1, JSON.stringify(result).slice(0, 400));
      const [node] = nodes;
      assert.ok(node);
      return { node, result };
    },
  };
}

// Inclusive LF-terminated lines, as sourceRange.ts reads them.
function lines(bytes: Buffer, startLine: number, endLine: number) {
  const all = bytes.toString('utf8').split(/(?<=\n)/);
  return all.slice(startLine - 1, endLine).join('');
}

function assertRefused(error: unknown, reason: string) {
  assert.ok(error && typeof error === 'object' && '_tag' in error && 'reason' in error);
  assert.equal(error._tag, 'FeatureProjectStorageError', String(error));
  assert.equal(error.reason, reason);
  assert.ok(!('text' in error));
}

test('a lookup returns the exact declaration bytes of the indexed symbol', async t => {
  const repo = await fixture(t, { 'src/defs.ts': defs, 'src/caller.ts': 'import { greet } from "./defs";\ngreet("a");\n' });
  const { node, result } = await repo.declared('greet', 'src/defs.ts');
  const bytes = await readFile(join(repo.root, 'src/defs.ts'));
  assert.equal(lines(bytes, node.startLine, node.endLine), greetDeclaration);
  assert.deepEqual(result.sourceDigests.find(row => row.path === 'src/defs.ts'),
    { path: 'src/defs.ts', digest: sha256(bytes), verified: true });

  const answer = await repo.lookup({ symbol: { name: 'greet', filePath: 'src/defs.ts' } });
  assert.deepEqual(answer, {
    state: 'source', checkoutPath: repo.root, symbol: node, path: 'src/defs.ts',
    startLine: node.startLine, endLine: node.endLine, text: greetDeclaration, digest: sha256(bytes),
    truncated: false, index: { generation: result.index.generation, indexedCommit: repo.head },
  });
  assert.equal(result.index.indexedCommit, repo.head);
  // An unchanged checkout keeps its generation instead of indexing again.
  assert.deepEqual(await repo.lookup({ symbol: { name: 'greet', filePath: 'src/defs.ts' } }), answer);
});

test('a save after indexing withholds the text and names both digests', async t => {
  const repo = await fixture(t, { 'src/defs.ts': defs });
  const first = await repo.lookup({ symbol: { name: 'greet', filePath: 'src/defs.ts' } });
  assert.equal(first.state, 'source', JSON.stringify(first));
  const file = join(repo.root, 'src/defs.ts');
  const original = await readFile(file);
  const edited = Buffer.from(defs.replace('hello', 'goodbye'));
  await writeFile(file, edited);

  repo.native.state.retained = true;
  const asked = repo.native.state.queries.length;
  const stale = await repo.lookup({ symbol: { name: 'greet', filePath: 'src/defs.ts' } });
  assert.deepEqual(stale, {
    state: 'stale', checkoutPath: repo.root, path: 'src/defs.ts',
    indexedDigest: sha256(original), currentDigest: sha256(edited),
  });
  assert.ok(!('text' in stale));
  assert.equal(repo.native.state.queries.length, asked, 'the retained generation must not be re-indexed');

  // A live query re-indexes the saved bytes under a newer generation.
  repo.native.state.retained = false;
  const fresh = await repo.lookup({ symbol: { name: 'greet', filePath: 'src/defs.ts' } });
  assert.equal(fresh.state, 'source', JSON.stringify(fresh));
  assert.equal(fresh.text, greetDeclaration.replace('hello', 'goodbye'));
  assert.equal(fresh.digest, sha256(edited));
  assert.ok(fresh.index.generation > first.index.generation);
});

test('a save between the native answer and the source read is reported stale', async t => {
  const repo = await fixture(t, { 'src/defs.ts': defs });
  const file = join(repo.root, 'src/defs.ts');
  const edited = Buffer.from(defs.replace('hello', 'later'));
  const read = readCheckoutFile(repo.root);
  const racing = repo.lookupWith((path: string) => Effect.promise(() => writeFile(file, edited)).pipe(Effect.andThen(read(path))));
  const stale = await Effect.runPromise(racing.lookup({ symbol: { name: 'greet', filePath: 'src/defs.ts' } }));
  assert.deepEqual(stale, {
    state: 'stale', checkoutPath: repo.root, path: 'src/defs.ts',
    indexedDigest: sha256(Buffer.from(defs)), currentDigest: sha256(edited),
  });
});

test('paths outside the checkout are refused as invalid input', async t => {
  const repo = await fixture(t, { 'src/defs.ts': defs });
  await writeFile(join(repo.outside, 'secret.ts'), defs);
  await symlink(join(repo.outside, 'secret.ts'), join(repo.root, 'src/link.ts'));
  await symlink(repo.outside, join(repo.root, 'src/escape'), 'dir');
  const read = readCheckoutFile(repo.root);
  for (const path of ['src/link.ts', 'src/escape/secret.ts', '../secret.ts', 'src/../../secret.ts', join(repo.outside, 'secret.ts')]) {
    assertRefused(await Effect.runPromise(Effect.flip(read(path))), 'invalid-input');
  }
  assert.deepEqual(Buffer.from(await Effect.runPromise(read('src/defs.ts'))), Buffer.from(defs));

  for (const filePath of ['../src/defs.ts', 'src/../../src/defs.ts', join(repo.root, 'src/defs.ts')]) {
    assertRefused(await repo.refusal({ symbol: { name: 'greet', filePath } }), 'invalid-input');
  }
  assert.equal(repo.native.state.queries.length, 0, 'an escaping selector must not reach the reader');
});

test('an indexed file replaced by a symlink out of the checkout is refused', async t => {
  const repo = await fixture(t, { 'src/defs.ts': defs });
  assert.equal((await repo.lookup({ symbol: { name: 'greet', filePath: 'src/defs.ts' } })).state, 'source');
  // Identical bytes outside: only the containment check can refuse the read.
  await writeFile(join(repo.outside, 'defs.ts'), defs);
  await unlink(join(repo.root, 'src/defs.ts'));
  await symlink(join(repo.outside, 'defs.ts'), join(repo.root, 'src/defs.ts'));
  repo.native.state.retained = true;
  assertRefused(await repo.refusal({ symbol: { name: 'greet', filePath: 'src/defs.ts' } }), 'invalid-input');
});

test('a deleted indexed file reports stale and the file reader reports unavailable', async t => {
  const repo = await fixture(t, { 'src/defs.ts': defs });
  const input = { symbol: { name: 'greet', filePath: 'src/defs.ts' } };
  const first = await repo.lookup(input);
  assert.equal(first.state, 'source');
  await unlink(join(repo.root, 'src/defs.ts'));
  repo.native.state.retained = true;

  assertRefused(await Effect.runPromise(Effect.flip(readCheckoutFile(repo.root)('src/defs.ts'))), 'unavailable');
  assert.deepEqual(await repo.lookup(input), {
    state: 'stale', checkoutPath: repo.root, path: 'src/defs.ts',
    indexedDigest: first.digest, currentDigest: null,
  });
});

test('a name declared in two files is ambiguous until the file is named', async t => {
  const repo = await fixture(t, { 'src/defs.ts': defs, 'src/other.ts': other });
  const all = await Effect.runPromise(repo.native.projectCode({ operation: 'symbols', name: 'greet' }));
  assert.deepEqual(all.nodes.filter(node => node.name === 'greet').map(node => node.path).sort(),
    ['src/defs.ts', 'src/other.ts']);

  assert.deepEqual(await repo.lookup({ symbol: { name: 'greet' } }), {
    state: 'ambiguous', checkoutPath: repo.root, candidates: all.nodes,
  });

  const first = await repo.lookup({ symbol: { name: 'greet', filePath: 'src/defs.ts' } });
  const second = await repo.lookup({ symbol: { name: 'greet', filePath: 'src/other.ts' } });
  assert.equal(first.state, 'source');
  assert.equal(second.state, 'source');
  assert.deepEqual([first.state, first.path, first.text], ['source', 'src/defs.ts', greetDeclaration]);
  assert.deepEqual([second.state, second.path, second.text], ['source', 'src/other.ts', otherDeclaration]);
  assert.equal(second.digest, sha256(Buffer.from(other)));
  assert.equal(first.index.generation, second.index.generation);
});
