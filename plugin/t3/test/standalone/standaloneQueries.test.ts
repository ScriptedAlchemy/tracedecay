import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, realpath, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, rs, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Schema from 'effect/Schema';
import * as Scope from 'effect/Scope';
import { districtSurvey, inStreetOrder } from '../../../../dashboard/scripts/bramblewick-index/districts.mjs';
import { createReader } from '../../engine.mjs';
import { ProjectCodeQuery, ProjectCodeQueryResult } from '../../src/core/projectCode.ts';
import { StandaloneSurvey } from '../../src/core/survey.ts';
import { checkoutIdentity } from '../../src/core/standaloneIdentity.ts';
import { makeReads, standaloneReads } from '../../src/core/readLimits.ts';
import { openStandaloneQuerySession } from '../../src/core/standaloneQuerySession.ts';
import type { Client, ClientOptions, FileImpactResult, SourceResult, SurveyResult } from '../../../../sdks/typescript/src/standalone.d.ts';
import type { NativeEngine } from '../nativeFixture.ts';
import type { SourceRange } from '../../src/core/sourceRange.ts';
import { createClient as openClient, openStandaloneQueries as openQueries } from '../../standalone.ts';
import { checkoutAddon } from '../engineResources.mjs';

type CodeResult = typeof ProjectCodeQueryResult.Type;
type QueryService = {
  checkoutId: string;
  projectCode(input: unknown): Effect.Effect<CodeResult, unknown>;
  survey(input: unknown): Effect.Effect<typeof StandaloneSurvey.Type, unknown>;
  source(input: unknown): Effect.Effect<SourceResult, unknown>;
  analysis(input: unknown): Effect.Effect<FileImpactResult['analysis'], unknown>;
  sourceRange(input: unknown): Effect.Effect<SourceRange, unknown>;
};
assert.ok(openClient && openQueries);
// The published declarations are generated without `readonly`.
const createClient = openClient as unknown as (options: ClientOptions) => Promise<Client>;
const openStandaloneQueries = openQueries as (input: { root: string }) => Effect.Effect<QueryService, unknown, Scope.Scope>;

const cli = resolve(import.meta.dirname, '../../standalone.ts');
const symbol = { name: 'greet', filePath: 'src/nested/defs.ts' };
const symbols = { operation: 'symbols', filePath: symbol.filePath };
const callers = { operation: 'callers', symbol };
const street = { directory: 'src', offset: 0, branches: false, filesOnly: true };
const decodeQuery = Schema.decodeUnknownSync(ProjectCodeQuery);
const decodeCode = Schema.decodeUnknownSync(ProjectCodeQueryResult);
const decodeSurvey = Schema.decodeUnknownSync(StandaloneSurvey);
const invalid = { _tag: 'FeatureProjectStorageError', reason: 'invalid-input' };
const unavailable = { _tag: 'FeatureProjectStorageError', reason: 'unavailable' };

async function fixture(t: TestContext) {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-standalone-queries-')));
  t.onTestFinished(() => rm(scratch, { recursive: true, force: true }));
  const root = join(scratch, 'main');
  const linked = join(scratch, 'linked checkout');
  const home = join(scratch, 'home');
  await mkdir(home);
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home,
    XDG_CONFIG_HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: scratch, env });
  git('init', '-q', '-b', 'main', root);
  git('-C', root, 'worktree', 'add', '-q', '--orphan', '-b', 'topic', linked);
  for (const checkout of [root, linked]) {
    await mkdir(join(checkout, 'src/nested'), { recursive: true });
    await writeFile(join(checkout, symbol.filePath), 'export function greet() { return 42; }\n');
  }
  const caller = 'src/use.ts';
  await writeFile(join(root, caller), 'import { greet } from "./nested/defs";\nexport function invoke() { return greet(); }\n');
  await writeFile(join(linked, caller), 'import { greet } from "./nested/defs";\nexport function topicCaller() { return greet(); }\n');
  await writeFile(join(linked, 'src/worktree.txt'), 'Only in the linked checkout\n');
  const run = (checkout: string, ...args: string[]) => spawnSync(process.execPath, [cli, checkout, ...args], {
    cwd: scratch, env, encoding: 'utf8', timeout: 15_000,
  });
  function read<Result = unknown>(checkout: string, flag: string, input: object): Result {
    const { status, stdout, stderr, error } = run(checkout, flag, JSON.stringify(input));
    assert.ifError(error);
    assert.equal(status, 0, stderr);
    return JSON.parse(stdout);
  }
  return { root, linked, home, scratch, caller, git, run, read };
}

test('the SDK treats undefined as absent only for optional input fields', async t => {
  const { root } = await fixture(t);
  const sdk = await createClient({ root, history: undefined, deadlineMs: undefined });
  const selector = Object.freeze({ ...symbol, line: undefined });
  const source = await sdk.source({ symbol: selector, maxBytes: undefined });
  assert.equal(source.state, 'source');
  assert.equal(source.text, 'export function greet() { return 42; }\n');
  const graph = await sdk.projectCode({ operation: 'callers', symbol: selector, depth: undefined, limit: undefined });
  assert.ok(graph.nodes.some(node => node.name === 'invoke'));
  const page = await sdk.survey({ ...street, search: undefined, limit: undefined, continuation: undefined });
  assert.ok(page.entries.some(entry => entry.path === symbol.filePath));
  const { analysis } = await sdk.fileImpact({ path: symbol.filePath, symbol: undefined });
  assert.equal(analysis.state, 'ready');
  assert.equal(analysis.selection, 'file');

  const unknown = { root, other: undefined };
  await assert.rejects(createClient(unknown), invalid);
  for (const input of [{ symbol: { ...symbol, name: undefined } }, { symbol: { ...symbol, other: undefined } },
    { symbol, maxBytes: null }, { symbol, maxBytes: 0 }]) await assert.rejects(sdk.source(input as never), invalid);
  const wrongOperation = { operation: 'status', limit: undefined } as const;
  await assert.rejects(sdk.projectCode(wrongOperation), invalid);
  await assert.rejects(sdk.projectCode({ operation: 'affected', filePath: symbol.filePath, lineRanges: Array(1) }), invalid);
  await assert.rejects(sdk.survey({ ...street, search: 'greet', locate: symbol.filePath }), invalid);
});

test('a survey page holds up to its limit, and long paths make a page shorter instead of failing it', async t => {
  const { root } = await fixture(t);
  if (process.platform === 'win32') execFileSync('git', ['-C', root, 'config', 'core.longpaths', 'true']);
  // A survey accepts paths up to 360 bytes. Windows refuses to create the longest ones without its own setting.
  const length = process.platform === 'win32' ? 60 : 170;
  const folder = 'src/' + 'x'.repeat(length) + '/';
  const names = Array.from({ length: 190 }, (_, index) => folder + 'y'.repeat(length) + (index + 100));
  await mkdir(join(root, folder));
  await Promise.all(names.map(name => writeFile(join(root, name), '')));
  const sdk = await createClient({ root });
  for (const extra of [{}, { filesOnly: true }]) {
    const query = { directory: folder.slice(0, -1), offset: 0, branches: false, ...extra };
    assert.equal((await sdk.survey(query)).entries.length, 12);
    assert.equal((await sdk.survey({ ...query, limit: 5 })).entries.length, 5);
    const listed: string[] = [];
    const sizes: number[] = [];
    let after: SurveyResult['next'] | undefined;
    while (after !== null) {
      const page: SurveyResult = await sdk.survey({ ...query, limit: 200, ...after });
      listed.push(...page.entries.map(row => row.path));
      sizes.push(page.entries.length);
      after = page.next;
    }
    assert.deepEqual(listed.sort(), names);
    if (process.platform !== 'win32') assert.ok(sizes.length > 1 && sizes[0]! > 12, String(sizes));
  }
  for (const limit of [1, 200]) for (const locate of names.slice(10, 12)) {
    const { entries } = await sdk.survey({ directory: folder.slice(0, -1), offset: 0, branches: false, locate, limit });
    assert.ok(entries.some(row => row.path === locate && row.ordinal !== undefined), `${limit} holds the located file`);
  }
  for (const limit of [0, 201, 1.5]) await assert.rejects(sdk.survey({ directory: '', offset: 0, branches: false, limit }));
});

test('standalone survey continuations reject changed listings and mismatched scope at the same HEAD', async t => {
  const { root, linked, git, read, run } = await fixture(t);
  const paths = Array.from({ length: 15 }, (_, index) => `src/entry-${index + 10}.ts`);
  const branches = paths.map(path => path.split('/')[1]!.slice(0, -3));
  await Promise.all(paths.map(path => writeFile(join(root, path), '')));
  git('-C', root, 'add', '.');
  git('-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'seed');
  git('-C', linked, 'reset', '--hard', 'main');
  for (const branch of branches) git('-C', root, 'branch', branch);
  if (process.platform === 'win32') git('-C', root, 'config', 'core.longpaths', 'true');
  const longFolder = join(root, 'src', 'x'.repeat(190));
  await mkdir(longFolder);
  await writeFile(join(longFolder, 'x'.repeat(190)), '');

  const sdk = await createClient({ root });
  const other = await createClient({ root: linked });
  const base = { directory: 'src', offset: 0, branches: false };
  // A page is a stretch of street: the folder's own files where their doors stand, then its folders.
  const tracked = git('-C', root, 'ls-files').toString().trim().split('\n');
  const doors = inStreetOrder(districtSurvey(tracked), [...paths, 'src/use.ts'].map(path => ({ path, folder: false }))
    .concat({ path: 'src/nested', folder: true })).map((entry: { path: string }) => entry.path);
  const modes: { query: Parameters<Client['survey']>[0]; select: (page: SurveyResult) => (string | null)[]; expected: string[] }[] = [
    { query: base, select: page => page.entries.map(row => row.path), expected: doors },
    { query: { ...base, filesOnly: true }, select: page => page.entries.map(row => row.path),
      expected: [...paths, 'src/use.ts', symbol.filePath] },
    { query: { ...base, search: 'entry-' }, select: page => page.entries.map(row => row.path), expected: paths },
    { query: { ...base, branches: true, search: 'entry-' }, select: page => page.tips.map(row => row.name), expected: branches },
  ];
  const stale = { _tag: 'FeatureProjectStorageError', reason: 'stale' };
  const pending = [];
  for (const { query, select, expected } of modes) {
    const first = await sdk.survey(query);
    assert.ok(first.next);
    assert.equal(first.next.offset, 12);
    const continuation = { ...query, ...first.next };
    const second = await sdk.survey(continuation);
    assert.deepEqual([...select(first), ...select(second)], expected);
    assert.equal(second.next, null);
    if (query === base || query.filesOnly) {
      assert.equal(first.partial, true);
      assert.equal(second.partial, true);
    }
    assert.deepEqual(withoutTime(read<SurveyResult>(root, '--survey', continuation)), withoutTime(second));
    await assert.rejects(sdk.survey({ ...continuation, offset: 13 }), stale);
    await assert.rejects(sdk.survey({ ...query, offset: 12 }), invalid);
    await assert.rejects(sdk.survey({ ...continuation, directory: '' }), stale);
    await assert.rejects(other.survey(continuation), stale);
    pending.push({ first, continuation, query });
  }
  assert.ok(pending[0] && pending[2]);
  await assert.rejects(sdk.survey({ ...pending[0].continuation, filesOnly: true }), stale);
  await assert.rejects(sdk.survey({ ...pending[2].continuation, search: 'entry-1' }), stale);

  const located = await sdk.survey({ ...base, locate: 'src/entry-15.ts' });
  const ordinary = pending[0];
  assert.deepEqual(located.next, ordinary.first.next);
  await rename(join(root, paths[0]!), join(root, 'src/entry-00.ts'));
  git('-C', root, 'branch', '-m', 'entry-10', 'entry-00');

  for (const { first, continuation, query } of pending) {
    await assert.rejects(sdk.survey(continuation), error => {
      assertRecovery(error, 'stale');
      return true;
    });
    const restart = await sdk.survey(query);
    assert.equal(restart.head, first.head);
    assert.notDeepEqual(restart.next, first.next);
  }
  const cli = run(root, '--survey', JSON.stringify(ordinary.continuation));
  assert.ifError(cli.error);
  assert.equal(cli.status, 1, cli.stderr);
  const refusal = JSON.parse(cli.stdout);
  assert.equal(refusal.state, 'stale');
  assert.match(refusal.diagnostic.recovery, /offset 0/);
  assert.equal(refusal.entries, undefined);

  await rename(join(root, 'src'), join(root, 'moved'));
  await assert.rejects(sdk.survey(ordinary.continuation), error => {
    assertRecovery(error, 'unavailable');
    return true;
  });
});

function assertRecovery(error: unknown, reason: string) {
  assert.ok(error instanceof Error && 'reason' in error && 'diagnostic' in error);
  assert.equal(error.reason, reason);
  const { diagnostic } = error;
  assert.ok(diagnostic && typeof diagnostic === 'object' && 'recovery' in diagnostic && typeof diagnostic.recovery === 'string');
  assert.match(diagnostic.recovery, /offset 0/);
}

function withoutTime(value: { observedAt?: number; stats?: { lastUpdated?: number } | null; index?: { indexedAt?: number | null } }) {
  const result = structuredClone(value);
  delete result.observedAt;
  if (result.stats) delete result.stats.lastUpdated;
  if (result.index) delete result.index.indexedAt;
  return result;
}
const names = (result: Pick<CodeResult, 'nodes'>) => result.nodes.map(node => node.name);

test('standalone CLI and scoped service return native symbol, caller, and repository map evidence', async t => {
  const { root, linked, home, caller, read } = await fixture(t);
  // The standalone reader scopes native symbols by the physical checkout identity.
  const { checkoutId } = await Effect.runPromise(checkoutIdentity(root));
  const native = createReader({ workspaceRoot: root, projectId: checkoutId }, checkoutAddon());
  t.onTestFinished(() => native.close());
  const code = (request: unknown) => native.query(null, { projectCode: decodeQuery(request) }).then(decodeCode);
  const survey = () => native.query(null, {
    survey: { ...street, environmentId: 'standalone', standalone: { continuation: null } },
  }).then(decodeSurvey);

  const mainFiles = await readdir(root);
  const linkedFiles = await readdir(linked);
  let closed: QueryService | undefined;
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const service = yield* openStandaloneQueries({ root });
    closed = service;
    assert.equal((yield* service.projectCode({ operation: 'freshness' })).index.state, 'unindexed');
    for (const request of [symbols, callers]) {
      const expected = withoutTime(yield* Effect.promise(() => code(request)));
      const api = yield* service.projectCode(request);
      assert.deepEqual(withoutTime(api), expected);
      assert.deepEqual(withoutTime(decodeCode(read(root, '--project-code', request))), expected);
      assert.equal(api.checkoutPath, root);
      assert.deepEqual(names(api), request === symbols ? ['greet'] : ['greet', 'invoke']);
      if (request === callers) assert.equal(api.edges[0]?.kind, 'calls');
    }
    const map = yield* service.survey(street);
    const expected = withoutTime(yield* Effect.promise(survey));
    assert.deepEqual(withoutTime(map), expected);
    assert.deepEqual(withoutTime(decodeSurvey(read(root, '--survey', street))), expected);
    assert.deepEqual(map.entries.map(entry => [entry.path, entry.folder]), [[caller, false], [symbol.filePath, false]]);

    yield* Effect.promise(() => writeFile(join(root, caller), 'export function changed() {}\n'));
    const stale = yield* service.projectCode({ operation: 'freshness' });
    assert.equal(stale.index.state, 'stale');
    assert.deepEqual(stale.index.changedPaths, [caller]);
    const updated = yield* service.projectCode(callers);
    assert.equal(updated.index.generation, stale.index.generation + 1);
    assert.deepEqual(names(updated), ['greet']);
    assert.deepEqual(names(decodeCode(read(root, '--project-code', callers))), ['greet']);

    const other = yield* openStandaloneQueries({ root: linked });
    const otherMap = yield* other.survey(street);
    assert.equal(otherMap.branch, 'topic');
    assert.notEqual(otherMap.checkoutId, map.checkoutId);
    assert.deepEqual(otherMap.entries.map(entry => entry.path), [caller, 'src/worktree.txt', symbol.filePath]);
    assert.deepEqual(withoutTime(decodeSurvey(read(linked, '--survey', street))), withoutTime(otherMap));
    const otherCode = yield* other.projectCode(callers);
    assert.equal(otherCode.checkoutPath, linked);
    assert.deepEqual(names(otherCode), ['greet', 'topicCaller']);
    assert.deepEqual(withoutTime(decodeCode(read(linked, '--project-code', callers))), withoutTime(otherCode));
    assert.deepEqual(names(yield* service.projectCode(callers)), ['greet']);
    assert.equal((yield* service.projectCode({ operation: 'freshness' })).index.generation, updated.index.generation);
  })));
  assert.ok(closed);
  await assert.rejects(Effect.runPromise(closed.projectCode(callers)), unavailable);
  assert.deepEqual(await readdir(root), mainFiles);
  assert.deepEqual(await readdir(linked), linkedFiles);
  assert.deepEqual(await readdir(home), []);
});

test('standalone CLI and scoped reader agree on import-only impact and module declaration spans', async t => {
  const { root, caller, read } = await fixture(t);
  await writeFile(join(root, caller), 'import { greet } from "./nested/defs";\nexport function invoke() {}\n');
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const service = yield* openStandaloneQueries({ root });
    for (const input of [
      { operation: 'dependencies', filePath: symbol.filePath, direction: 'imported-by' },
      { operation: 'impact', symbol },
      { operation: 'references', symbol },
    ]) {
      const api = yield* service.projectCode(input);
      const cli = decodeCode(read(root, '--project-code', input));
      assert.deepEqual(withoutTime(api), withoutTime(cli));
      if (input.operation === 'dependencies') {
        assert.deepEqual(names(cli), ['defs.ts', 'use.ts', 'invoke', './nested/defs']);
        assert.equal(cli.nodes.at(-1)?.endColumn, 'import { greet } from "./nested/defs";'.length);
      } else {
        assert.deepEqual(cli.edges.map(row => row.kind), input.operation === 'impact' ? ['imports'] : ['imports', 'contains']);
      }
    }
  })));
});

test('standalone queries refuse malformed input, path escape, and options that would create history', async t => {
  const { root, linked, scratch, run } = await fixture(t);
  const alias = 'src/escape.ts';
  await symlink(join(linked, symbol.filePath), join(root, alias));
  const directoryAlias = 'src/escape';
  await symlink(join(linked, 'src'), join(root, directoryAlias), 'dir');
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const service = yield* openStandaloneQueries({ root });
    for (const input of [{ ...callers, worktreePath: linked }, { operation: 'search', text: 'x'.repeat(2049) }]) {
      yield* Effect.promise(() => assert.rejects(Effect.runPromise(service.projectCode(input)), invalid));
    }
    for (const filePath of ['../linked checkout/src/nested/defs.ts', join(linked, symbol.filePath)]) {
      yield* Effect.promise(() => assert.rejects(Effect.runPromise(service.projectCode({ ...symbols, filePath })), invalid));
    }
    yield* Effect.promise(() => assert.rejects(Effect.runPromise(service.projectCode({ ...symbols, filePath: alias })), unavailable));
    for (const input of [{ ...street, directory: '../linked checkout' }, { ...street, filesOnly: 'true' }]) {
      yield* Effect.promise(() => assert.rejects(Effect.runPromise(service.survey(input)), invalid));
    }
    for (const directory of [directoryAlias, 'no-such-folder', symbol.filePath]) {
      yield* Effect.promise(() => assert.rejects(Effect.runPromise(service.survey({ ...street, directory })), unavailable));
    }
    yield* Effect.promise(() => mkdir(join(root, 'empty-folder')));
    assert.deepEqual((yield* service.survey({ ...street, directory: 'empty-folder' })).entries, []);
    // A directory inside the checkout is refused when the reader opens, naming the Git root.
    const inside = join(root, 'src');
    yield* Effect.promise(() => assert.rejects(Effect.runPromise(Effect.scoped(openStandaloneQueries({ root: inside }))), {
      ...invalid, diagnostic: { searched: inside, problem: 'inside-checkout', root,
        recovery: `Run standalone.ts ${JSON.stringify(root)} with the same arguments; ${JSON.stringify(inside)} is inside that checkout.` },
    }));
  })));

  const streetJson = JSON.stringify(street);
  for (const [args, state] of [
    [['--project-code', '{'], 'invalid-input'],
    [['--survey', JSON.stringify({ ...street, search: 'x'.repeat(361) })], 'invalid-input'],
    [['--project-code', ' '.repeat(65536) + '{"operation":"status"}'], 'invalid-input'],
    [['--project-code', JSON.stringify({ ...symbols, filePath: alias })], 'unavailable'],
  ] as const) {
    const result = run(root, ...args);
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    const { diagnostic, ...rest } = JSON.parse(result.stdout);
    assert.deepEqual(rest, { state });
    if (state === 'unavailable') assert.equal(diagnostic.checkoutPath, root);
    else assert.equal(diagnostic, undefined);
  }
  for (const [args, reason] of [
    [['--survey', streetJson, '--history', join(scratch, 'decisions.sqlite')], /Usage:/],
    [['--survey', streetJson, '--project-code', JSON.stringify(callers)], /Usage:/],
    [['--survey', streetJson, '--survey', streetJson], /Usage:/],
  ] as const) {
    const result = run(root, ...args);
    assert.ifError(result.error);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, reason);
  }
  assert.deepEqual((await readdir(scratch)).sort(), ['home', 'linked checkout', 'main']);
});

test('cancelling an active query closes its retained reader and a new scope can query again', async t => {
  const { root } = await fixture(t);
  const controller = new AbortController();
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const service = yield* openStandaloneQueries({ root });
    assert.equal((yield* service.projectCode(callers)).index.state, 'partial');
    const result = Effect.runPromise(service.projectCode(callers), { signal: controller.signal });
    controller.abort();
    yield* Effect.promise(() => assert.rejects(result, /interrupt/i));
    yield* Effect.promise(() => assert.rejects(Effect.runPromise(service.projectCode(callers)), unavailable));
  })));
  const result = await Effect.runPromise(Effect.scoped(openStandaloneQueries({ root }).pipe(
    Effect.flatMap(service => service.projectCode(callers)),
  )));
  assert.deepEqual(names(result), ['greet', 'invoke']);
});

test('a scoped query cannot switch to a replacement repository at the same path', async t => {
  const { root, scratch, git } = await fixture(t);
  const replacement = join(scratch, 'replacement');
  git('init', '-q', replacement);
  await writeFile(join(replacement, 'foreign.ts'), 'export function foreign() {}\n');
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const service = yield* openStandaloneQueries({ root });
    assert.deepEqual(names(yield* service.projectCode(callers)), ['greet', 'invoke']);
    yield* Effect.promise(async () => {
      await rename(root, join(scratch, 'moved'));
      await rename(replacement, root);
    });
    yield* Effect.promise(() => assert.rejects(Effect.runPromise(service.projectCode({
      operation: 'symbols', filePath: 'foreign.ts',
    })), unavailable));
    yield* Effect.promise(() => assert.rejects(Effect.runPromise(service.survey(street)), unavailable));
  })));
});

test('opening a scoped reader binds its Git common directory before the first query', async t => {
  const { root, scratch, git } = await fixture(t);
  const replacement = join(scratch, 'replacement');
  git('init', '-q', replacement);
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const service = yield* openStandaloneQueries({ root });
    yield* Effect.promise(async () => {
      await rename(join(root, '.git'), join(scratch, 'old-git'));
      await rename(join(replacement, '.git'), join(root, '.git'));
    });
    yield* Effect.promise(() => assert.rejects(Effect.runPromise(service.projectCode(callers)), unavailable));
    yield* Effect.promise(() => assert.rejects(Effect.runPromise(service.survey(street)), unavailable));
  })));
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const service = yield* openStandaloneQueries({ root });
    assert.deepEqual(names(yield* service.projectCode(callers)), ['greet', 'invoke']);
    const map = yield* service.survey(street);
    assert.deepEqual(map.entries.map(entry => entry.path), ['src/use.ts', symbol.filePath]);
  })));
});

test('the original CLI still reads and remembers decision history', async t => {
  const { root, linked, scratch, run } = await fixture(t);
  const history = join(scratch, 'decisions.sqlite');
  function read<Result = FileImpactResult>(checkout: string, ...args: string[]): Result {
    const { status, stdout, stderr, error } = run(checkout, ...args);
    assert.ifError(error);
    assert.equal(status, 0, stderr);
    return JSON.parse(stdout);
  }
  const inspected = read(root, symbol.filePath, symbol.name);
  assert.equal(inspected.analysis.state, 'ready');
  assert.deepEqual(inspected.decisions, []);
  const saved = read(linked, symbol.filePath, symbol.name, '--history', history, '--remember', 'Keep this function');
  assert.equal(saved.projectRevision, 1);
  assert.equal(saved.decisions[0]?.source, 'matching');
  assert.equal(read(root, symbol.filePath, '--history', history).decisions[0]?.source, 'other-worktree');
});

async function session(t: TestContext, root: string) {
  const scope = await Effect.runPromise(Scope.make());
  const close = () => Effect.runPromise(Scope.close(scope, Exit.void));
  t.onTestFinished(close);
  const use = await Effect.runPromise(Scope.provide(openStandaloneQuerySession({ root, reads: makeReads(standaloneReads), open: openStandaloneQueries }), scope));
  const run = <Answer, Failure>(read: (service: QueryService) => Effect.Effect<Answer, Failure>, signal?: AbortSignal) =>
    Effect.runPromise(use(read), signal && { signal });
  return { close, run, code: (input: unknown, signal?: AbortSignal) => run(reader => reader.projectCode(input), signal) };
}

type Engine = NativeEngine & {
  indexRetained(changed: { path: string }[], unchanged: { path: string }[], head?: string): ReturnType<NativeEngine['index']>;
};
const { CodeEngine }: { CodeEngine: { prototype: Engine } } = createRequire(import.meta.url)(checkoutAddon());

test('a server retains one native generation across requests and reindexes only the saved file', async t => {
  const { root, caller } = await fixture(t);
  const index = rs.spyOn(CodeEngine.prototype, 'index');
  const retained = rs.spyOn(CodeEngine.prototype, 'indexRetained');
  const close = rs.spyOn(CodeEngine.prototype, 'close');
  const server = await session(t, root);
  assert.equal((await server.code({ operation: 'freshness' })).index.state, 'unindexed');
  assert.equal(index.mock.calls.length, 0);
  const first = await server.code(callers);
  assert.deepEqual(names(first), ['greet', 'invoke']);
  await assert.rejects(server.code({ ...callers, worktreePath: root }), invalid);
  const [again, source, analysis] = await Promise.all([
    server.code(callers), server.run(q => q.source({ symbol })),
    server.run(q => q.analysis({ path: symbol.filePath, symbol: symbol.name })),
  ]);
  assert.deepEqual(again, first);
  assert.equal(source.state, 'source');
  assert.equal(source.index.generation, first.index.generation);
  assert.equal(analysis.state, 'ready');
  assert.equal(analysis.reused, true);
  assert.equal(index.mock.calls.length, 1);
  assert.equal(retained.mock.calls.length, 0);
  assert.equal(close.mock.calls.length, 0);

  const file = join(root, caller);
  const before = await stat(file);
  await writeFile(file, 'import { greet } from "./nested/defs";\nexport function second() { return greet(); }\n');
  await utimes(file, before.atime, before.mtime);
  assert.equal((await stat(file)).size, before.size);
  const stale = await server.code({ operation: 'freshness' });
  assert.equal(stale.index.state, 'stale');
  assert.equal(stale.index.generation, first.index.generation);
  assert.deepEqual(stale.index.changedPaths, [caller]);
  const next = await server.code(callers);
  assert.deepEqual(names(next), ['greet', 'second']);
  assert.equal(next.index.generation, first.index.generation + 1);
  assert.equal(next.index.headCommit, first.index.headCommit);
  assert.deepEqual(await server.code(callers), next);
  assert.equal(index.mock.calls.length, 1);
  assert.equal(retained.mock.calls.length, 1);
  const [changed, unchanged] = retained.mock.calls[0]!;
  assert.deepEqual(changed.map(row => row.path), [caller]);
  assert.deepEqual(unchanged.map(row => row.path), [symbol.filePath]);
  await server.close();
  assert.equal(close.mock.calls.length, 1);
  await assert.rejects(server.code(callers), /interrupt/i);
  assert.equal(index.mock.calls.length, 1);
});

test('cancelling a waiter preserves the active reader and closing a server drains its requests', async t => {
  const { root, linked } = await fixture(t);
  const close = rs.spyOn(CodeEngine.prototype, 'close');
  const main = await session(t, root);
  const other = await session(t, linked);
  const first = await main.code(callers);
  const started = Promise.withResolvers<void>();
  const pending = main.run(q => q.projectCode(callers).pipe(
    Effect.tap(() => Effect.sync(started.resolve)),
    Effect.andThen(Effect.never),
  ));
  await Promise.race([started.promise, pending]);
  const abort = new AbortController();
  const waiting = main.code(callers, abort.signal);
  const topic = await other.code(callers);
  abort.abort();
  await assert.rejects(waiting, /interrupt/i);
  assert.equal(close.mock.calls.length, 0);
  assert.deepEqual(names(topic), ['greet', 'topicCaller']);
  assert.notEqual(topic.checkoutPath, first.checkoutPath);
  const queued = main.code(callers);
  const interrupted = Promise.all([assert.rejects(pending, /interrupt/i), assert.rejects(queued, /interrupt/i)]);
  await main.close();
  await interrupted;
  assert.equal(close.mock.calls.length, 1);
  assert.deepEqual(await other.code(callers), topic);
});

test('active cancellation drains the native job and recovers only in the original checkout', { timeout: 15000 }, async t => {
  const { root, git, scratch } = await fixture(t);
  const server = await session(t, root);
  const started = Promise.withResolvers<void>();
  const original = CodeEngine.prototype.index;
  let settled = false;
  const index = rs.spyOn(CodeEngine.prototype, 'index').mockImplementation(function (this: Engine, ...args) {
    const job = original.apply(this, args);
    started.resolve();
    return job.finally(() => { settled = true; });
  });
  const cancel = rs.spyOn(CodeEngine.prototype, 'cancel');
  const close = rs.spyOn(CodeEngine.prototype, 'close');
  const abort = new AbortController();
  const pending = server.code(callers, abort.signal);
  await Promise.race([started.promise, pending]);
  abort.abort();
  await assert.rejects(pending, /interrupt/i);
  assert.equal(settled, true);
  assert.equal(cancel.mock.calls.length, 1);
  assert.equal(close.mock.calls.length, 1);
  assert.deepEqual(names(await server.code(callers)), ['greet', 'invoke']);
  assert.equal(index.mock.calls.length, 2);

  const second = new AbortController();
  const ready = Promise.withResolvers<void>();
  const running = server.run(() => Effect.sync(ready.resolve).pipe(Effect.andThen(Effect.never)), second.signal);
  await Promise.race([ready.promise, running]);
  second.abort();
  await assert.rejects(running, /interrupt/i);
  assert.equal(close.mock.calls.length, 2);
  await rename(root, join(scratch, 'previous'));
  git('init', '-q', root);
  await mkdir(join(root, 'src/nested'), { recursive: true });
  await writeFile(join(root, symbol.filePath), 'export function foreign() {}\n');
  await assert.rejects(server.code(symbols), unavailable);
  assert.equal(index.mock.calls.length, 2);
  const replacement = await session(t, root);
  assert.deepEqual(names(await replacement.code(symbols)), ['foreign']);
});

test('a session refuses a retargeted alias before dispatch and before publishing source ranges', async t => {
  const { root, linked, scratch, caller } = await fixture(t);
  const alias = join(scratch, 'checkout');
  await symlink(root, alias, 'dir');
  const server = await session(t, alias);
  const range = (q: QueryService) => q.sourceRange({ path: caller, startLine: 1, endLine: 2 });
  assert.match((await server.run(range)).text, /invoke/);
  await assert.rejects(server.run(q => range(q).pipe(
    Effect.tap(() => Effect.promise(async () => {
      await rm(alias);
      await symlink(linked, alias, 'dir');
    })),
  )), unavailable);
  await assert.rejects(server.run(() => { assert.fail('entered a different checkout'); }), unavailable);
});

test('a warm session follows HEAD but refuses a replacement Git directory before a file read', async t => {
  const { root, scratch, git } = await fixture(t);
  const server = await session(t, root);
  const first = await server.code(symbols);
  git('-C', root, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'new HEAD');
  const stale = await server.code({ operation: 'freshness' });
  assert.equal(stale.index.state, 'stale');
  assert.notEqual(stale.index.headCommit, first.index.headCommit);
  const current = await server.code(symbols);
  assert.equal(current.index.indexedCommit, stale.index.headCommit);
  assert.equal(current.index.generation, first.index.generation + 1);
  await rename(join(root, '.git'), join(scratch, 'old-git'));
  git('init', '-q', root);
  await assert.rejects(server.run(() => { assert.fail('dispatched to a different project'); }), unavailable);
});

test('schema and numbered BASIC files reach the native symbol reader', async t => {
  const { root, read } = await fixture(t);
  for (const [filePath, source, expected] of [
    ['types.proto', 'syntax = "proto3"; message Payload { string token = 1; }\n', 'Payload'],
    ['migration.sql', 'CREATE TABLE app.people (id INT);\n', 'people'],
    ['hello.gw', '100 REM Make greeting\n110 PRINT "hello"\n120 RETURN\n', 'Make_greeting'],
    ['hello.bas', '100 REM Make greeting\n110 PRINT "hello"\n120 RETURN\n', 'Make_greeting'],
  ] as const) {
    await writeFile(join(root, filePath), source);
    const result = decodeCode(read(root, '--project-code', { operation: 'symbols', filePath }));
    const node = result.nodes.find(node => node.name === expected);
    assert.ok(node, filePath);
    if (expected === 'Make_greeting') assert.deepEqual([node.endLine, node.endColumn], [4, 0]);
  }
});
