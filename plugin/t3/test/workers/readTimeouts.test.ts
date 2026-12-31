import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Schema from 'effect/Schema';
import type * as Scope from 'effect/Scope';
import { createReader } from '../../engine.ts';
import { dashboardProjectMethods, type DashboardReader } from '../../src/core/dashboardProjectData.ts';
import { openDashboardProjects, type DashboardProjectError } from '../../src/core/dashboardProjects.ts';
import { CitedFiles } from '../../src/core/impact.ts';
import { Places, RepositoryGraph, Survey, type StandaloneSurvey } from '../../src/core/survey.ts';
import type { ReadLimits } from '../../src/core/readLimits.ts';
import { openStandaloneQueries as openQueries } from '../../standalone.ts';
import { nativeAddon } from '../engineResources.mjs';

type StandaloneReader = {
  readonly checkoutId: string;
  worldPlaces(input: unknown): Effect.Effect<unknown, unknown>;
  worldGraph(input: unknown): Effect.Effect<unknown, unknown>;
  survey(input: unknown): Effect.Effect<typeof StandaloneSurvey.Type, { reason: string }>;
};
const isStandaloneReader = (value: unknown): value is StandaloneReader =>
  typeof value === 'object' && value !== null &&
  'checkoutId' in value && typeof value.checkoutId === 'string' &&
  'worldPlaces' in value && typeof value.worldPlaces === 'function' &&
  'worldGraph' in value && typeof value.worldGraph === 'function' &&
  'survey' in value && typeof value.survey === 'function';
const openStandaloneQueries = (options: { root: string }): Effect.Effect<StandaloneReader, unknown, Scope.Scope> => {
  assert.ok(typeof openQueries === 'function');
  const opened = openQueries(options);
  assert.ok(Effect.isEffect(opened));
  return Effect.map(opened, value => {
    assert.ok(isStandaloneReader(value), 'expected a standalone reader');
    return value;
  }) as Effect.Effect<StandaloneReader, unknown, Scope.Scope>;
};
type DashboardMethods = {
  readonly places: (input: unknown) => Effect.Effect<typeof Places.Type, DashboardProjectError>;
  readonly file: (input: unknown) => Effect.Effect<{ state: 'source' | 'boundary' | 'unsupported' }, DashboardProjectError>;
};
const isDashboardMethods = (value: unknown): value is DashboardMethods =>
  typeof value === 'object' && value !== null &&
  'places' in value && typeof value.places === 'function' &&
  'file' in value && typeof value.file === 'function';
const dashboardMethods = (value: unknown): DashboardMethods => {
  assert.ok(isDashboardMethods(value), 'expected dashboard place and file methods');
  return value;
};

const text = 'export function alpha() { return 1; }\nexport const beta = 2;\n';
const digest = createHash('sha256').update(text).digest('hex');
const timedOut = { state: 'unavailable', cause: 'timeout', retryable: true };
const span = { path: 'alpha.ts', digest, source: true, startLine: 2, endLine: 2 };

async function checkout(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'td-read-timeout-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args],
    { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim();
  git('init', '-q', '-b', 'main', '--template=');
  await writeFile(join(root, 'alpha.ts'), text);
  git('add', '.');
  git('commit', '-qm', 'start');
  const exclude = join(root, '.git/info/exclude');
  await mkdir(join(root, '.git/info'));
  // Git opens this FIFO while it lists files, and waits there until its own deadline.
  const held = <A, E, R>(use: Effect.Effect<A, E, R>) => Effect.acquireUseRelease(
    Effect.sync(() => execFileSync('mkfifo', [exclude])), () => use, () => Effect.promise(() => rm(exclude)));
  // Every Git command reads this file first, so the checkout lookup waits here.
  const config = join(root, '.git/config');
  const heldLookup = <A, E, R>(use: Effect.Effect<A, E, R>) => Effect.acquireUseRelease(
    Effect.promise(async () => { await rename(config, config + '.kept'); execFileSync('mkfifo', [config]); }),
    () => use, () => Effect.promise(() => rename(config + '.kept', config)));
  return { root, head: git('rev-parse', 'HEAD'), held, heldLookup };
}

test.skipIf(process.platform === 'win32')('a slow Git listing is reported as a timeout by every place and graph read, and the next read answers', { timeout: 90_000 }, async t => {
    const { root, head, held } = await checkout(t);
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const reader = yield* openStandaloneQueries({ root });
      const places = (input: object) => reader.worldPlaces({ head, ...input }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Places)));
      for (const input of [span, { path: 'alpha.ts' }, { search: 'alpha' }])
        assert.deepEqual(yield* held(places(input)), timedOut, JSON.stringify(input));
      const graph = yield* held(reader.worldGraph({ head, paths: ['alpha.ts'] })).pipe(Effect.flatMap(Schema.decodeUnknownEffect(RepositoryGraph)));
      assert.equal(graph.state, 'unavailable');
      assert.deepEqual(graph.coverage.limitations, ['Git did not finish reading this checkout in time.']);

      const read = yield* places(span);
      assert.equal(read.state, 'source');
      assert.deepEqual([read.state, read.text], ['source', 'export const beta = 2;\n']);
      // A changed source and an unreadable one keep their own answers.
      assert.deepEqual(yield* places({ ...span, digest: '0'.repeat(64) }), { state: 'stale', cause: 'stale', retryable: true });
      yield* Effect.promise(() => writeFile(join(root, 'data.ts'), Buffer.from([0, 1])));
      const binary = createHash('sha256').update(Buffer.from([0, 1])).digest('hex');
      assert.deepEqual(yield* places({ ...span, path: 'data.ts', digest: binary }), { state: 'unavailable', cause: 'unreadable', retryable: false });
    })));
  });

// A large checkout on a busy machine: Git needs longer than the 5 seconds that a short command gets.
test.skipIf(process.platform === 'win32')('a code query answers when Git takes six seconds to list the checkout, and a shorter read does not wait for it', { timeout: 90_000 }, async t => {
    const { root, held } = await checkout(t);
    const exclude = join(root, '.git/info/exclude');
    // Git waits on the FIFO until someone writes to it. Each listing opens it once.
    const listedAfter = <A>(ms: number, read: () => Promise<A>) => held(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(Effect.promise(read));
      yield* Effect.sleep(ms);
      const writer = yield* Effect.sync(() => spawn('sh', ['-c', 'while :; do : > "$1"; done', 'sh', exclude], { stdio: 'ignore' }));
      return yield* Fiber.join(fiber).pipe(Effect.ensuring(Effect.sync(() => writer.kill('SIGKILL'))));
    }));
    const opened = async (options?: ReadLimits) => {
      const reader = createReader({ projectId: 'large', workspaceRoot: root }, nativeAddon, options);
      t.onTestFinished(() => reader.close());
      await reader.ready;
      return reader;
    };
    const reader = await opened();
    for (const query of [{ operation: 'search', text: 'alpha', limit: 5 }, { operation: 'symbols', filePath: 'alpha.ts' }]) {
      const began = performance.now();
      const answer = await Effect.runPromise(listedAfter(6_000, () => reader.query(null, { projectCode: query })));
      const took = performance.now() - began;
      const { state } = Schema.decodeUnknownSync(Schema.Struct({ state: Schema.optionalKey(Schema.String) }))(answer);
      assert.notEqual(state, 'unavailable', JSON.stringify(answer).slice(0, 300));
      assert.match(JSON.stringify(answer), /alpha/);
      // T3 allows the whole query 18 seconds.
      assert.ok(took < 12_000, `${query.operation} took ${Math.round(took)} ms`);
    }

    // A read with a limit of its own ends there, and the slow Git ends with it.
    const short = await opened({ deadlineMs: 1_000 });
    const began = performance.now();
    const refused = await Effect.runPromise(held(Effect.promise(() =>
      short.query(null, { projectCode: { operation: 'search', text: 'alpha', limit: 5 } }).catch(error => error))));
    assert.ok(performance.now() - began < 3_000);
    assert.doesNotMatch(JSON.stringify(refused), /"name":"alpha"/);
  });

test.skipIf(process.platform === 'win32')('a slow check of cited files ends before its caller stops the reader, and the next one answers', { timeout: 90_000 }, async t => {
    const { root, held, heldLookup } = await checkout(t);
    const reader = createReader({ projectId: 'cited', workspaceRoot: root }, nativeAddon);
    t.onTestFinished(() => reader.close());
    const check = () => reader.query(null, { citedFiles: ['alpha.ts'] });
    const current = await check();
    assert.deepEqual(Schema.decodeUnknownSync(CitedFiles)(current).files, [{ path: 'alpha.ts', digest }]);
    for (const slow of [held, heldLookup]) {
      const began = performance.now();
      assert.deepEqual(await Effect.runPromise(slow(Effect.promise(check))), timedOut);
      // The list of facts waits for 5 seconds.
      assert.ok(performance.now() - began < 4_500);
      assert.deepEqual(await check(), current);
    }
  });

test.skipIf(process.platform === 'win32')('a slow checkout lookup is a timeout, and the same file opens again afterwards', { timeout: 90_000 }, async t => {
    const { root, heldLookup } = await checkout(t);
    const reader = createReader({ projectId: 'slow', workspaceRoot: root }, nativeAddon);
    t.onTestFinished(() => reader.close());
    const survey = { environmentId: 'local', directory: '', offset: 0, branches: false };
    const { checkoutId, head } = Schema.decodeUnknownSync(Survey)(await reader.query(null, { survey }));
    const place = () => reader.query(null, { worldPlaces: { environmentId: 'local', checkoutId, head, path: 'alpha.ts' } });
    const first = await place();
    assert.equal(Schema.decodeUnknownSync(Places)(first).state, 'page');
    assert.deepEqual(await Effect.runPromise(heldLookup(Effect.promise(place))), timedOut);
    assert.deepEqual(await place(), first);
    // A checkout that is really gone is not a slow one.
    await rename(join(root, '.git'), join(root, 'moved'));
    assert.deepEqual(await place(), { state: 'unavailable', cause: 'missing', retryable: false });
  });

test.skipIf(process.platform === 'win32')('a reader whose first checkout lookup was slow binds its checkout on the next read', { timeout: 90_000 }, async t => {
    const { root, head, heldLookup } = await checkout(t);
    // The reader starts its own lookup at once, so Git is held before it exists.
    const reader = await Effect.runPromise(heldLookup(Effect.promise(async () => {
      const opened = createReader({ projectId: 'slow-first', workspaceRoot: root }, nativeAddon);
      await opened.ready;
      return opened;
    })));
    t.onTestFinished(() => reader.close());
    const survey = { environmentId: 'local', directory: '', offset: 0, branches: false };
    // Until Git answers, the reader says it was slow. It does not claim there is no checkout.
    assert.deepEqual(await Effect.runPromise(heldLookup(Effect.promise(() => reader.query(null, { survey })))), timedOut);
    const answer = Schema.decodeUnknownSync(Survey)(await reader.query(null, { survey }));
    assert.equal(answer.head, head);
    const place = await reader.query(null,
      { worldPlaces: { environmentId: 'local', checkoutId: answer.checkoutId, head, path: 'alpha.ts' } });
    assert.equal(Schema.decodeUnknownSync(Places)(place).state, 'page');
  });

test.skipIf(process.platform === 'win32')('standalone queries whose reader met a slow Git open it again on the next read', { timeout: 90_000 }, async t => {
    const { root, heldLookup } = await checkout(t);
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const reader = yield* openStandaloneQueries({ root });
      const survey = reader.survey({ directory: '', offset: 0, branches: false });
      assert.equal((yield* heldLookup(Effect.flip(survey))).reason, 'unavailable');
      assert.equal((yield* survey).count, 1);
    })));
  });

test('a room that outlasts the whole read budget is a timeout, not a thrown deadline', async t => {
  const { root, head } = await checkout(t);
  const reader = createReader({ projectId: 'late', workspaceRoot: root }, nativeAddon, { deadlineMs: 1 });
  t.onTestFinished(() => reader.close());
  await reader.ready;
  const place = { environmentId: 'local', checkoutId: '0'.repeat(64), head, path: 'alpha.ts' };
  assert.deepEqual(await reader.query(null, { worldPlaces: place }), timedOut);
});

test.skipIf(process.platform === 'win32')('a dashboard names a timeout in its own file policy check, never a changed source', { timeout: 90_000 }, async t => {
    const { root, head, held } = await checkout(t);
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const projects = yield* openDashboardProjects(root);
      const reader = yield* openStandaloneQueries({ root });
      const reads: unknown[] = [];
      const counted = { ...reader, worldPlaces: (input: unknown) => { reads.push(input); return reader.worldPlaces(input); } };
      const methods = dashboardMethods(dashboardProjectMethods(projects, (_place, use) => use(counted as unknown as DashboardReader),
        (<A>(operation: A) => operation) as unknown as Parameters<typeof dashboardProjectMethods>[2], () => new Error('invalid'), undefined));
      const { projectId, checkoutId } = projects.main;
      const address = { projectId, checkoutId };
      assert.deepEqual(yield* held(methods.places({ ...address, head, ...span })), { ...timedOut, ...address });
      assert.deepEqual(reads, [], 'The policy check refused before the engine read.');
      const range = { ...address, head, path: 'alpha.ts', startLine: 1, endLine: 1, digest };
      const refused = yield* held(methods.file(range)).pipe(Effect.flip);
      assert.equal(refused.reason, 'timeout');
      assert.equal(JSON.stringify(refused).includes(root), false);
      // Withdrawn access still wins over the reason for the failure.
      const other = yield* held(methods.places({ ...address, projectId: '0'.repeat(64), head, ...span })).pipe(Effect.flip);
      assert.equal(other.reason, 'denied');
      assert.equal((yield* methods.places({ ...address, head, ...span })).state, 'source');
      assert.equal((yield* methods.file(range)).state, 'source');
    })));
  });
