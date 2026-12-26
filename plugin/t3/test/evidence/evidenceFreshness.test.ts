import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from '@rstest/core';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Schema from 'effect/Schema';
import { checkEvidence, readFileBytes, type EvidenceSources } from '../../src/core/evidenceFreshness.ts';
import { ProjectCodeQueryResult } from '../../src/core/projectCode.ts';

const checkoutPath = '/work/checkout';
const encoder = new TextEncoder();
type Files = Readonly<Record<string, string>>;
type ReadFile = Pick<EvidenceSources, 'readFile'>;
type Answer = typeof ProjectCodeQueryResult.Type;
const sha256 = (text = '') => createHash('sha256').update(text).digest('hex');
const notFound = () => Object.assign(new Error('missing'), { code: 'ENOENT' });

function symbol(path: string, name = 'greet') {
  return {
    id: `${path}#${name}`, name, qualifiedName: name, kind: 'function', language: 'typescript', path,
    startLine: 1, endLine: 1, startColumn: 0, endColumn: 10, signature: null, isExported: true,
  };
}

// A decoded answer, so every fixture is one the shared schema accepts.
function answer(sources: Files, { operation = 'callers', digests, extraNodes = [] }: {
  operation?: string;
  digests?: { path: string; digest: string; verified: boolean }[];
  extraNodes?: string[];
} = {}) {
  const paths = Object.keys(sources);
  const nodes = [...paths, ...extraNodes].map(path => symbol(path));
  return Schema.decodeUnknownSync(ProjectCodeQueryResult)({
    operation, checkoutPath, matches: [], nodes,
    edges: nodes.slice(1).map(node => ({
      source: node.id, target: nodes[0]?.id, kind: 'calls', confidence: null, resolvedBy: null,
      provenance: 'tree-sitter', evidenceGrade: 'static-candidate', line: 1, column: 0,
      referenceName: 'greet', candidateTargets: [],
    })),
    files: [...paths, ...extraNodes].map(path => ({ path })), unresolvedReferences: [],
    selection: { state: 'matched', candidates: nodes.slice(0, 1) },
    sourceDigests: digests ?? paths.map(path => ({ path, digest: sha256(sources[path]), verified: true })),
    stats: null,
    coverage: {
      state: 'partial', catalogRevision: 'test', relationSemantics: 'static-candidates',
      columnEncoding: 'utf16-code-units', languages: ['typescript'], filesListed: paths.length,
      filesIndexed: paths.length, filesSkipped: 0, filesUnsupported: 0, filesFailed: 0,
      pendingReferences: 0, resultLimitReached: false, limitations: [],
    },
    index: {
      state: 'partial', indexedCommit: null, headCommit: null, generation: 1, indexedAt: null,
      changedFiles: 0, changedPaths: [],
    },
  });
}

// Reads from an in-memory checkout and records every requested path.
function memoryFiles(files: Files) {
  const reads: string[] = [];
  const readFile = (absolute: string) => Effect.suspend(() => {
    reads.push(absolute);
    const path = absolute.slice(checkoutPath.length + 1);
    const text = files[path];
    return text !== undefined ? Effect.succeed(encoder.encode(text)) : Effect.fail(notFound());
  });
  return { reads, readFile };
}

const check = (files: ReadFile, result: Answer, root = checkoutPath) =>
  Effect.runPromise(checkEvidence({ checkoutPath: root, readFile: files.readFile })(result));

test('an answer whose cited files are unchanged is returned whole', async () => {
  const sources = { 'src/a.ts': 'export function greet() {}\n', 'src/b.ts': 'greet();\n' };
  const result = answer(sources);
  const files = memoryFiles(sources);
  const checked = await check(files, result);
  assert.ok(checked.state === 'current');
  assert.equal(checked.result, result);
  assert.deepEqual(files.reads.sort(), [join(checkoutPath, 'src/a.ts'), join(checkoutPath, 'src/b.ts')]);
});

test('a cited file edited after indexing withholds the answer and reports both digests', async () => {
  const sources = { 'src/a.ts': 'export function greet() {}\n', 'src/b.ts': 'greet();\n' };
  const result = answer(sources, { operation: 'impact' });
  const edited = 'greet();\ngreet();\n';
  const checked = await check(memoryFiles({ ...sources, 'src/b.ts': edited }), result);
  assert.deepEqual(checked, {
    state: 'stale', operation: 'impact', unverified: [],
    changed: [{ path: 'src/b.ts', indexedDigest: sha256(sources['src/b.ts']), currentDigest: sha256(edited) }],
  });
});

test('a deleted cited file is stale with a null current digest', async () => {
  const sources = { 'src/a.ts': 'export function greet() {}\n', 'src/b.ts': 'greet();\n' };
  const checked = await check(memoryFiles({ 'src/a.ts': sources['src/a.ts'] }), answer(sources, { operation: 'tests' }));
  assert.deepEqual(checked, {
    state: 'stale', operation: 'tests', unverified: [],
    changed: [{ path: 'src/b.ts', indexedDigest: sha256(sources['src/b.ts']), currentDigest: null }],
  });
});

test('an unverified digest makes the answer stale even when the bytes still match', async () => {
  const sources = { 'src/a.ts': 'export function greet() {}\n', 'src/b.ts': 'greet();\n' };
  const digests = [
    { path: 'src/a.ts', digest: sha256(sources['src/a.ts']), verified: true },
    { path: 'src/b.ts', digest: sha256(sources['src/b.ts']), verified: false },
  ];
  const files = memoryFiles(sources);
  const checked = await check(files, answer(sources, { operation: 'references', digests }));
  assert.deepEqual(checked, { state: 'stale', operation: 'references', changed: [], unverified: ['src/b.ts'] });
  assert.deepEqual(files.reads, [join(checkoutPath, 'src/a.ts')]);
});

test('a shown path without a digest, another checkout or an unreadable file is never current', async () => {
  const sources = { 'src/a.ts': 'export function greet() {}\n' };
  const uncited = answer(sources, { operation: 'affected', extraNodes: ['src/uncited.ts'] });
  assert.deepEqual(await check(memoryFiles(sources), uncited),
    { state: 'stale', operation: 'affected', changed: [], unverified: ['src/uncited.ts'] });

  const files = memoryFiles(sources);
  assert.deepEqual(await check(files, answer(sources), '/work/other'),
    { state: 'stale', operation: 'callers', changed: [], unverified: ['src/a.ts'] });
  assert.deepEqual(files.reads, [], 'evidence from another checkout is not read from this one');

  const denied = { readFile: () => Effect.fail(Object.assign(new Error('denied'), { code: 'EACCES' })) };
  assert.deepEqual(await check(denied, answer(sources, { operation: 'callees' })),
    { state: 'stale', operation: 'callees', changed: [], unverified: ['src/a.ts'] });
});

test('fifty cited files are hashed with at most eight reads in flight', async () => {
  const sources = Object.fromEntries(Array.from({ length: 50 }, (_, index) => [`src/f${index}.ts`, `// ${index}\n`]));
  const result = answer(sources, { operation: 'callees' });
  let active = 0, peak = 0, calls = 0;
  const readFile = (absolute: string) => Effect.gen(function* () {
    calls += 1;
    active += 1;
    peak = Math.max(peak, active);
    yield* Effect.sleep('2 millis');
    active -= 1;
    const index = Number(absolute.match(/f(\d+)\.ts$/)?.[1]);
    return encoder.encode(index === 49 ? 'edited' : sources[`src/f${index}.ts`]);
  });
  const checked = await check({ readFile }, result);
  assert.equal(calls, 50);
  assert.equal(peak, 8);
  assert.deepEqual(checked, {
    state: 'stale', operation: 'callees', unverified: [],
    changed: [{ path: 'src/f49.ts', indexedDigest: sha256(sources['src/f49.ts']), currentDigest: sha256('edited') }],
  });
});

test('interrupting the check interrupts pending reads and returns no verdict', async () => {
  const sources = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`src/f${index}.ts`, `${index}`]));
  let started = 0, interrupted = 0;
  const readFile = () => Effect.suspend(() => {
    started += 1;
    return Effect.never;
  }).pipe(Effect.onInterrupt(() => Effect.sync(() => { interrupted += 1; })));
  const exit = await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(checkEvidence({ checkoutPath, readFile })(answer(sources)));
    yield* Effect.sleep('5 millis');
    yield* Fiber.interrupt(fiber);
    return yield* Fiber.await(fiber);
  }));
  assert.ok(Exit.hasInterrupts(exit));
  assert.equal(started, 8);
  assert.equal(interrupted, 8);
});

test('the node reader hashes real bytes and reports deletion as missing', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tracedecay-evidence-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const source = 'export const value = "🧪";\n';
  await writeFile(join(root, 'a.ts'), source);
  const result = { ...answer({ 'a.ts': source }), checkoutPath: root };
  const run = () => Effect.runPromise(checkEvidence({ checkoutPath: root, readFile: readFileBytes })(result));
  assert.equal((await run()).state, 'current');
  await unlink(join(root, 'a.ts'));
  const checked = await run();
  assert.ok(checked.state === 'stale');
  assert.deepEqual(checked.changed, [{ path: 'a.ts', indexedDigest: sha256(source), currentDigest: null }]);
});
