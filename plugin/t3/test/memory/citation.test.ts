import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from '@rstest/core';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { citedFiles, citedSource, citedStates, codeAnalysis, validateCitation } from '../../src/citation.ts';
import { remember } from '../../src/impact.ts';

const worktree = 'a'.repeat(64);
const digest = 'b'.repeat(64);
const command = { path: 'src/defs.ts', worktree, digest, note: 'Keep this function', projectRevision: 0 };
const ready = {
  state: 'ready', path: command.path, worktree, digest, sourceDigest: 'source', generation: 'g1', head: null,
  reused: false, selection: 'file', symbols: [], callers: [], tests: [], omitted: 0,
  coverage: {
    state: 'partial', scope: 'supplied_files', relationSemantics: 'static_candidates', filesListed: 1,
    filesIndexed: 1, filesPartial: 0, filesUnsupported: 0, edgeAbstentions: 0,
    testProviderState: 'ready', testAttributionLimited: false, resultLimitReached: false,
  },
};

async function validate(answer: unknown, cited: typeof command & { repository?: string } = command) {
  const calls: unknown[][] = [];
  const queryProjectWorker = (...args: unknown[]) => {
    calls.push(args);
    return typeof answer === 'function' ? answer() : Effect.succeed(answer);
  };
  const exit = await Effect.runPromise(Effect.result(validateCitation({ command: cited, queryProjectWorker })));
  return { outcome: exit._tag === 'Success' ? 'saved' : exit.failure, calls };
}

test('a citation matching the engine checkout and source is accepted', async () => {
  const { outcome, calls } = await validate(ready);
  assert.equal(outcome, 'saved');
  assert.deepEqual(calls, [['project', 'engine', { path: command.path }]]);
});

test('a named repository answers for a save, and another repository with the same bytes is a conflict', async () => {
  const named = { ...command, repository: 'web' };
  const { outcome, calls } = await validate(ready, named);
  assert.equal(outcome, 'saved');
  assert.deepEqual(calls, [['project', 'engine', { path: command.path }, 'web']]);
  // T3 answers from the named repository. Its file can hold the cited bytes under another worktree.
  assert.equal((await validate({ ...ready, worktree: 'c'.repeat(64) }, named)).outcome, 'conflict');
  for (const state of ['unavailable', 'repository-required'])
    assert.equal((await validate({ state }, named)).outcome, 'unavailable', state);
  assert.equal((await validate(() => Effect.fail('unavailable'), named)).outcome, 'unavailable');
});

test('a forged or stale worktree or digest is a conflict', async () => {
  assert.equal((await validate(ready, { ...command, worktree: 'c'.repeat(64) })).outcome, 'conflict');
  assert.equal((await validate(ready, { ...command, digest: 'c'.repeat(64) })).outcome, 'conflict');
  assert.equal((await validate({ ...ready, digest: 'd'.repeat(64) })).outcome, 'conflict');
});

test('a missing, invalid or changing source is a conflict', async () => {
  for (const state of ['missing', 'invalid-path', 'changed'])
    assert.equal((await validate({ state })).outcome, 'conflict', state);
});

test('analysis the engine cannot vouch for is unavailable, never saved', async () => {
  for (const state of ['unavailable', 'unindexed'])
    assert.equal((await validate({ state })).outcome, 'unavailable', state);
  assert.equal((await validate({ ...ready, path: 'src/other.ts' })).outcome, 'unavailable');
  assert.equal((await validate({ ...ready, worktree: 'A'.repeat(64) })).outcome, 'unavailable');
  assert.equal((await validate({ ...ready, digest: undefined })).outcome, 'unavailable');
  assert.equal((await validate({ ...ready, state: 'fresh' })).outcome, 'unavailable');
  assert.equal((await validate(null)).outcome, 'unavailable');
  assert.equal((await validate('ready')).outcome, 'unavailable');
  assert.equal((await validate(() => Effect.fail('unavailable'))).outcome, 'unavailable');
});

test('without a project worker, impact analysis is unavailable', async () => {
  assert.deepEqual(await Effect.runPromise(codeAnalysis(undefined).read({ path: command.path })),
    { state: 'unavailable' });
});

test('cited files the reader cannot vouch for are unavailable, and a timeout or an unknown question says that nobody looked', async () => {
  const check = (answer: Effect.Effect<Schema.Json, unknown>) => Effect.runPromise(citedFiles(() => answer, [command.path]));
  const files = [{ path: command.path, digest }];
  assert.deepEqual(await check(Effect.succeed({ state: 'cited-files', worktree, files })), new Map([[command.path, { worktree, digest }]]));
  for (const answer of [Effect.fail('unavailable'), Effect.succeed({ state: 'unavailable', cause: 'missing', retryable: false })])
    assert.deepEqual(await check(answer), new Map());
  assert.deepEqual(await Effect.runPromise(citedFiles(undefined, [command.path])), new Map());
  // A reader of another release answers `invalid-path` to a question it does not know.
  for (const answer of [{ state: 'unavailable', cause: 'timeout', retryable: true }, { state: 'invalid-path' }, null,
    { state: 'cited-files', worktree: 'A', files }]) assert.equal(await check(Effect.succeed(answer)), null);
});

test('a citation is checked in the repository whose checkout it names', async () => {
  const id = (root: string) => createHash('sha256').update(root).digest('hex');
  const cwd = '/project', path = command.path, ours = 'c'.repeat(64);
  const checkouts: Record<string, string> = { default: digest, one: ours, two: digest };
  const roots: Record<string, string> = { default: cwd, one: '/project/one', two: '/project/two' };
  const asked: string[] = [];
  let listed = 0;
  const worker = (_worker: string, _resource: string, input: unknown, repository = 'default') => {
    asked.push(repository);
    assert.deepEqual(input, { citedFiles: [path] });
    return Effect.succeed({ state: 'cited-files', worktree: id(roots[repository]!), files: [{ path, digest: checkouts[repository]! }] });
  };
  const repositories = Effect.sync(() => {
    listed += 1;
    return ['one', 'two'].map(name => ({ id: name, root: roots[name]! }));
  });
  const cite = (root: string, value: string) => ({ path, worktree: id(root), digest: value });
  const check = async (...citations: ReturnType<typeof cite>[]) => {
    asked.length = listed = 0;
    const states = await Effect.runPromise(citedStates(worker, citations, { cwd, repositories }));
    return citations.map(citation => states.get(citation));
  };

  // The same path in three checkouts, each with its own bytes.
  assert.deepEqual(await check(cite(cwd, digest), cite(roots.one!, ours), cite(roots.one!, digest), cite(roots.two!, digest)),
    ['matching', 'matching', 'changed', 'matching']);
  assert.deepEqual(asked, ['default', 'one', 'two']);
  // The thread's own checkout needs no list of the others.
  assert.deepEqual(await check(cite(cwd, digest)), ['matching']);
  assert.deepEqual([asked, listed], [['default'], 0]);
  // A checkout nobody registered here is still another one.
  assert.deepEqual(await check(cite('/elsewhere', digest)), ['other-worktree']);
  assert.deepEqual(asked, ['default']);
});

test('a citation of a generated file holds while its file or the manifest that impact named holds', () => {
  const manifest = 'd'.repeat(64), other = 'e'.repeat(64), held = { path: command.path, worktree, digest, manifest };
  assert.equal(citedSource({ worktree, digest }, held), 'matching');
  assert.equal(citedSource({ worktree, digest: manifest }, held), 'matching');
  assert.equal(citedSource({ worktree, digest: other }, held), 'changed');
  assert.equal(citedSource({ worktree: other, digest: manifest }, held), 'other-worktree');
  assert.equal(citedSource({ worktree, digest }, undefined), 'unavailable');
});

test('the versioned remember receipt accepts only a committed decision revision', () => {
  const decodeReceipt = Schema.decodeUnknownSync(remember.output);
  assert.equal(remember.version, '2');
  assert.deepEqual(decodeReceipt({ decisionRevision: 1 }), { decisionRevision: 1 });
  for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])
    assert.throws(() => decodeReceipt({ decisionRevision: value }));
  const legacyReply = { path: command.path, worktree, digest, note: command.note, revision: 1,
    threadId: 'thread', authoredAt: '2026-12-12T00:00:00Z' };
  assert.throws(() => decodeReceipt(legacyReply));
  assert.throws(() => decodeReceipt({ decisionRevision: 1, ...legacyReply }));
});
