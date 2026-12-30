import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, test, rs, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Scope from 'effect/Scope';
import { makeCodeEngines, ownCodeEngines } from '../../src/core/codeEngines.mjs';
import { loadNativeEngine, type NativeEngine } from '../nativeFixture.ts';
import { nativeAddon } from '../engineResources.mjs';

afterEach(() => { rs.restoreAllMocks(); });

const CodeEngine = loadNativeEngine(nativeAddon);

function observe(options: { refuse?: ReadonlySet<string> } = {}) {
  const opened: NativeEngine[] = [];
  const alive = new Map<NativeEngine, string>();
  const log: [string, string | undefined][] = [];
  for (const method of ['cancel', 'close'] as const) {
    const original = CodeEngine.prototype[method];
    rs.spyOn(CodeEngine.prototype, method).mockImplementation(function (this: NativeEngine) {
      log.push([method, alive.get(this)]);
      if (method === 'close') alive.delete(this);
      return original.call(this);
    });
  }
  const open = (root: string) => {
    const id = options.refuse?.has(root) ? 'x'.repeat(8192) : root.slice(1);
    const engine = new CodeEngine('pool', id);
    opened.push(engine);
    alive.set(engine, root);
    log.push(['open', root]);
    return engine;
  };
  return { opened, alive, log, open };
}

function engines(t: TestContext, options?: Parameters<typeof observe>[0]) {
  const observed = observe(options);
  const owner = ownCodeEngines({ open: observed.open });
  t.onTestFinished(owner.close);
  return { ...owner, ...observed, engines: owner.engines as unknown as Pool, run: Effect.runSync };
}

type Source = { path: string; source: string; sha: string; size: number };
type Current = { checkout: { root: string }; indexed: { generation: number }; fingerprint: string; generation: number };
type Slot = { current?: Current };
type NativeRun = <A>(use: (engine: NativeEngine) => Promise<A>) => Effect.Effect<A, unknown>;
type Pool = {
  index(checkout: { root: string }, snapshot: ReturnType<typeof sample>): Effect.Effect<Slot, unknown>;
  outline(checkout: { root: string }, snapshot: { files: Source[]; head: string | undefined; fingerprint: string }, selector: object):
    Effect.Effect<{ current: { indexed: object; stats: object; indexedLanguages: string[]; pending: number } }, unknown>;
  peek(root: string): Effect.Effect<Slot | undefined>;
  release(root: string): Effect.Effect<void>;
  releaseWhere(predicate: (slot: Slot) => boolean): Effect.Effect<void>;
  runNative<A>(slot: Slot, use: (engine: NativeEngine) => Promise<A>): Effect.Effect<A, unknown>;
  temporary<A, E, R>(root: string, use: (native: NativeRun) => Effect.Effect<A, E, R>): Effect.Effect<A, E | unknown, R>;
};

const checkout = { root: '/a' };
function sample(name: string, functions = 1) {
  const source = Array.from({ length: functions }, (_, i) => 'pub fn ' + name + (i || '') + '() {}\n').join('');
  return { fingerprint: name, files: [{ path: 'lib.rs', sha: createHash('sha256').update(source).digest('hex'), source }] };
}
const indexCheckout = (pool: Pool, root: string) => Effect.runPromise(pool.index({ root }, sample('fixture')));

test('the owner retains two checkouts and evicts the least recently used before opening another', async t => {
  const { engines: pool, run, log, alive } = engines(t);
  const a = await indexCheckout(pool, '/a');
  await indexCheckout(pool, '/b');
  assert.equal(run(pool.peek('/a')), a);
  assert.equal(await indexCheckout(pool, '/a'), a);
  await indexCheckout(pool, '/c');
  assert.deepEqual(log, [['open', '/a'], ['open', '/b'], ['cancel', '/b'], ['close', '/b'], ['open', '/c']]);
  assert.equal(run(pool.peek('/b')), undefined);
  assert.equal(alive.size, 2);
});

test('an outline after an edit parses only what changed and equals one from scratch', async t => {
  const { engines: pool, opened, run } = engines(t);
  const file = (path: string, source: string): Source =>
    ({ path, source, sha: createHash('sha256').update(source).digest('hex'), size: Buffer.byteLength(source) });
  const files = new Map([
    file('a.ts', 'export function first() {}\nexport function second() {}\n'), file('b.ts', 'let small;\n'),
    file('broken.ts', 'export function broken( { class'), file('page.vue', '<template/>\n'), file('lib.rs', '#[test]\nfn works() {}\n'),
    // UTF-16 puts these two the other way round.
    file('\ue000.ts', 'export const privateUse = 1;\n'), file('\u{1f600}.ts', 'export const astral = 1;\n'),
  ].map(row => [row.path, row]));
  const outline = rs.spyOn(CodeEngine.prototype, 'outline');
  const ask = async (step: string, head?: string) => {
    outline.mockClear();
    const { current } = await Effect.runPromise(pool.outline(checkout, { files: [...files.values()], head, fingerprint: step }, {}));
    const sent = (outline.mock.calls[0]?.[0] as Source[]).map(({ path }) => path);
    const engine = new CodeEngine('pool', 'a');
    const { summary: { nodes, edges, files: count, indexedLanguages, pending }, ...scratch } = await engine.outline([...files.values()], undefined, head);
    assert.deepEqual(current.indexed, { headCommit: head, ...scratch }, step);
    assert.deepEqual([current.stats, current.indexedLanguages, current.pending],
      [{ ...current.stats, nodes, edges, files: count }, indexedLanguages, pending], step);
    // Both engines answer from what they just outlined.
    const slot = run(pool.peek(checkout.root));
    assert.ok(slot);
    assert.deepEqual(await Effect.runPromise(pool.runNative(slot, held => held.facts(true))), await engine.facts(true), step);
    engine.close();
    return sent;
  };
  const put = (path: string, source: string) => files.set(path, file(path, source));
  assert.equal((await ask('first')).length, 7);
  put('a.ts', 'export function renamed() {}\n');
  assert.deepEqual(await ask('edited'), ['a.ts']);
  put('page.vue', '<template></template>\n');
  assert.deepEqual(await ask('only an unsupported file changed', 'a'.repeat(40)), ['page.vue']);
  files.delete('a.ts');
  put('moved.ts', 'export function renamed() {}\n');
  await ask('renamed');
  put('lib.rs', '// ' + 'x'.repeat(1024 * 1024) + '\nfn works() {}\n');
  await ask('grown past the limit');
  put('lib.rs', 'fn works() {}\n');
  put('broken.ts', 'export function broken() {}\n');
  await ask('repaired');
  assert.equal(opened.length, 1);
});

test('peeking never opens an engine and a refused open is not retained', async t => {
  const refuse = new Set(['/broken']);
  const { engines: pool, run, opened } = engines(t, { refuse });
  assert.equal(run(pool.peek('/a')), undefined);
  await assert.rejects(indexCheckout(pool, '/broken'), { code: 'InvalidArg' });
  assert.equal(run(pool.peek('/broken')), undefined);
  refuse.clear();
  const slot = await indexCheckout(pool, '/broken');
  assert.equal(run(pool.peek('/broken')), slot);
  assert.equal(opened.length, 1);
});

test('release and predicate release close only the selected checkouts', async t => {
  const { engines: pool, run, log } = engines(t);
  await indexCheckout(pool, '/a');
  await indexCheckout(pool, '/b');
  run(pool.releaseWhere(({ current }) => current?.checkout.root === '/b'));
  assert.deepEqual(log.slice(2), [['cancel', '/b'], ['close', '/b']]);
  run(pool.release('/a'));
  run(pool.release('/a'));
  assert.equal(run(pool.peek('/a')), undefined);
  assert.deepEqual(log.slice(4), [['cancel', '/a'], ['close', '/a']]);
});

test('closing the owner cancels and closes every retained engine exactly once', async t => {
  const { engines: pool, close, log } = engines(t);
  await indexCheckout(pool, '/a');
  await indexCheckout(pool, '/b');
  await close();
  await close();
  assert.deepEqual(log.slice(2).sort(), [['cancel', '/a'], ['cancel', '/b'], ['close', '/a'], ['close', '/b']].sort());
});

test('a temporary engine leaves retained checkouts warm and closes after its read', async t => {
  const { engines: pool, run, log } = engines(t);
  await indexCheckout(pool, '/a');
  await indexCheckout(pool, '/b');
  const value = await Effect.runPromise(pool.temporary('/c', native => Effect.gen(function* () {
    yield* native(engine => engine.index([{ path: 'lib.rs', source: 'pub fn sampled() {}' }]));
    return yield* native(engine => engine.impact('lib.rs'));
  })));
  assert.equal(value.symbols[0]?.name, 'sampled');
  assert.deepEqual(log.slice(2), [['open', '/c'], ['close', '/c']]);
  await assert.rejects(Effect.runPromise(pool.temporary('/d', () => Effect.fail(new Error('read failed')))),
    /read failed/);
  assert.deepEqual(log.slice(4), [['open', '/d'], ['close', '/d']]);
  assert.ok(run(pool.peek('/a')) && run(pool.peek('/b')));
});

test('invalidating a checkout during a sample leaves the replacement generation alone', async t => {
  const { engines: pool, log } = engines(t);
  const index = (name: string) => pool.index(checkout, sample(name));
  await Effect.runPromise(index('original'));
  const replacement = await Effect.runPromise(pool.temporary('/a', () =>
    Effect.andThen(pool.release('/a'), index('replacement'))));
  assert.deepEqual(log, [['open', '/a'], ['cancel', '/a'], ['close', '/a'], ['open', '/a']]);
  const result = await Effect.runPromise(pool.runNative(replacement, engine => engine.impact('lib.rs')));
  assert.equal(result.symbols[0]?.name, 'replacement');
});

const published = (pool: Pool) => Effect.gen(function* () {
  const slot = yield* pool.peek(checkout.root);
  assert.ok(slot?.current);
  const { generation, symbols: [symbol] } = yield* pool.runNative(slot, engine => engine.impact('lib.rs'));
  assert.ok(symbol);
  const { name } = symbol;
  assert.equal(slot.current.indexed.generation, generation, 'the recorded generation is the native one');
  assert.equal(slot.current.fingerprint, name, 'the recorded roster describes the native generation');
  return { name, current: slot.current };
});
const interrupt = <A, E>(fiber: Fiber.Fiber<A, E>) => Effect.runPromise(Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber))));

test('every cancelled successor leaves the published generation ready for the next one', async t => {
  const { engines: pool, log } = engines(t);
  await Effect.runPromise(pool.index(checkout, sample('original')));
  const before = await Effect.runPromise(published(pool));
  const { index } = CodeEngine.prototype;
  // The second attempt fails if a slot can cancel only its first job.
  for (const attempt of [1, 2]) {
    const started = Promise.withResolvers<void>();
    const mock = rs.spyOn(CodeEngine.prototype, 'index').mockImplementation(function (this: NativeEngine, ...args) {
      const job = index.apply(this, args);
      started.resolve();
      return job;
    });
    const fiber = Effect.runFork(pool.index(checkout, sample('candidate', 4000)));
    await started.promise;
    assert.ok(Exit.hasInterrupts(await interrupt(fiber)));
    const job = mock.mock.results[0];
    assert.ok(job?.type === 'return');
    await assert.rejects(job.value, { code: 'Cancelled' });
    mock.mockRestore();
    const after = await Effect.runPromise(published(pool));
    assert.equal(after.current, before.current);
    assert.deepEqual(log, [['open', '/a'], ...Array(attempt).fill(['cancel', '/a'])]);
  }
  await Effect.runPromise(pool.index(checkout, sample('successor')));
  const next = await Effect.runPromise(published(pool));
  assert.equal(next.name, 'successor');
  assert.equal(next.current.generation, before.current.generation + 1);
});

test('an interruption that loses to promotion keeps the successor with its own roster', async t => {
  const { engines: pool, log } = engines(t);
  await Effect.runPromise(pool.index(checkout, sample('original')));
  const { index } = CodeEngine.prototype;
  const promoted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const mock = rs.spyOn(CodeEngine.prototype, 'index').mockImplementation(async function (this: NativeEngine, ...args) {
    const indexed = await index.apply(this, args);
    promoted.resolve();
    await release.promise;
    return indexed;
  });
  const fiber = Effect.runFork(pool.index(checkout, sample('successor')));
  await promoted.promise;
  const interrupted = interrupt(fiber);
  release.resolve();
  assert.ok(Exit.hasInterrupts(await interrupted));
  mock.mockRestore();
  assert.equal((await Effect.runPromise(published(pool))).name, 'successor');
  // Restoring the first bytes must index them again, not reuse the successor.
  await Effect.runPromise(pool.index(checkout, sample('original')));
  assert.equal((await Effect.runPromise(published(pool))).name, 'original');
  assert.deepEqual(log, [['open', '/a'], ['cancel', '/a']]);
});

test('an interrupted first index closes its engine, and an interrupted sample restores the retained one', async t => {
  const { engines: pool, log, run } = engines(t);
  const hold = () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    rs.spyOn(CodeEngine.prototype, 'index').mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      throw new Error('stopped');
    });
    return { started: started.promise, release: release.resolve };
  };
  const first = hold();
  const indexing = Effect.runFork(pool.index(checkout, sample('original')));
  await first.started;
  const stopped = interrupt(indexing);
  first.release();
  await stopped;
  assert.equal(run(pool.peek(checkout.root)), undefined);
  assert.deepEqual(log, [['open', '/a'], ['cancel', '/a'], ['close', '/a']]);

  await Effect.runPromise(pool.index(checkout, sample('original')));
  const before = await Effect.runPromise(published(pool));
  const second = hold();
  const sampling = Effect.runFork(pool.temporary(checkout.root, native => native(engine => engine.index([]))));
  await second.started;
  const abandoned = interrupt(sampling);
  second.release();
  await abandoned;
  assert.equal((await Effect.runPromise(published(pool))).current, before.current);
  assert.deepEqual(log.slice(3), [['open', '/a'], ['cancel', '/a']]);
});

test('interrupting a temporary read cancels its native work before closing it', async t => {
  const { engines: pool, log } = engines(t);
  const { promise: running, resolve: started } = Promise.withResolvers<() => void>();
  const fiber = Effect.runFork(pool.temporary('/c', native => native(() => new Promise<void>(started))));
  const settle = await running;
  const interrupted = Effect.runPromise(Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber))));
  assert.deepEqual(log, [['open', '/c'], ['cancel', '/c']]);
  settle();
  const exit = await interrupted;
  assert.ok(Exit.hasInterrupts(exit));
  assert.deepEqual(log, [['open', '/c'], ['cancel', '/c'], ['close', '/c']]);
});

test('an aborted caller signal interrupts a temporary read', async t => {
  const { engines: pool, log } = engines(t);
  const stop = new AbortController();
  const pending = Effect.runPromise(pool.temporary('/c', native => native(async () => stop.abort())),
    { signal: stop.signal });
  await assert.rejects(pending);
  assert.deepEqual(log, [['open', '/c'], ['cancel', '/c'], ['close', '/c']]);
});

test('a scope supplied by the caller owns the engines it retains', async () => {
  const { log, open } = observe();
  const scope = Effect.runSync(Scope.make());
  const pool = Effect.runSync(Scope.provide(makeCodeEngines({ capacity: 1, open }), scope)) as unknown as Pool;
  try {
    await indexCheckout(pool, '/a');
    await indexCheckout(pool, '/b');
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
  assert.deepEqual(log, [['open', '/a'], ['cancel', '/a'], ['close', '/a'],
    ['open', '/b'], ['cancel', '/b'], ['close', '/b']]);
});
