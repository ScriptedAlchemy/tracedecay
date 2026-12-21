import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Scope from 'effect/Scope';
import { makeCodeEngines, ownCodeEngines, retainedCheckouts } from '../src/core/codeEngines.mjs';
import { nativeAddon } from './engineResources.mjs';

const { CodeEngine } = createRequire(import.meta.url)(nativeAddon);

function observe(t, options = {}) {
  const opened = [];
  const alive = new Map();
  const log = [];
  for (const method of ['cancel', 'close']) {
    const original = CodeEngine.prototype[method];
    t.mock.method(CodeEngine.prototype, method, function () {
      log.push([method, alive.get(this)]);
      if (method === 'close') alive.delete(this);
      return original.call(this);
    });
  }
  const open = root => {
    const id = options.refuse?.has(root) ? 'x'.repeat(8192) : root.slice(1);
    const engine = new CodeEngine('pool', id);
    opened.push(engine);
    alive.set(engine, root);
    log.push(['open', root]);
    return engine;
  };
  return { opened, alive, log, open };
}

function engines(t, options) {
  const observed = observe(t, options);
  const owner = ownCodeEngines({ open: observed.open });
  t.after(owner.close);
  return { ...owner, ...observed, run: effect => Effect.runSync(effect) };
}

test('the owner retains two checkouts and evicts the least recently used before opening another', t => {
  const { engines: pool, run, log, alive } = engines(t);
  assert.equal(retainedCheckouts, 2);
  const a = run(pool.retain('/a'));
  run(pool.retain('/b'));
  assert.equal(run(pool.peek('/a')), a);
  assert.equal(run(pool.retain('/a')), a);
  run(pool.retain('/c'));
  assert.deepEqual(log, [['open', '/a'], ['open', '/b'], ['cancel', '/b'], ['close', '/b'], ['open', '/c']]);
  assert.equal(run(pool.peek('/b')), undefined);
  assert.equal(alive.size, 2);
});

test('peeking never opens an engine and a refused open is not retained', t => {
  const refuse = new Set(['/broken']);
  const { engines: pool, run, opened } = engines(t, { refuse });
  assert.equal(run(pool.peek('/a')), undefined);
  assert.throws(() => run(pool.retain('/broken')), { code: 'InvalidArg' });
  refuse.clear();
  const slot = run(pool.retain('/broken'));
  assert.equal(slot.engine, opened[0]);
  assert.equal(opened.length, 1);
});

test('release and predicate release close only the selected checkouts', t => {
  const { engines: pool, run, log } = engines(t);
  run(pool.retain('/a')).current = { keep: true };
  run(pool.retain('/b')).current = { keep: false };
  run(pool.releaseWhere(({ current }) => !current.keep));
  assert.deepEqual(log.slice(2), [['cancel', '/b'], ['close', '/b']]);
  run(pool.release('/a'));
  run(pool.release('/a'));
  assert.equal(run(pool.peek('/a')), undefined);
  assert.deepEqual(log.slice(4), [['cancel', '/a'], ['close', '/a']]);
});

test('closing the owner cancels and closes every retained engine exactly once', async t => {
  const { engines: pool, run, close, log } = engines(t);
  run(pool.retain('/a'));
  run(pool.retain('/b'));
  await close();
  await close();
  assert.deepEqual(log.slice(2).sort(), [['cancel', '/a'], ['cancel', '/b'], ['close', '/a'], ['close', '/b']].sort());
});

test('a temporary engine leaves retained checkouts warm and closes after its read', async t => {
  const { engines: pool, run, log } = engines(t);
  run(pool.retain('/a'));
  run(pool.retain('/b'));
  const value = await Effect.runPromise(pool.temporary('/c', native => Effect.gen(function* () {
    yield* native(engine => engine.index([{ path: 'lib.rs', source: 'pub fn sampled() {}' }]));
    return yield* native(engine => engine.impact('lib.rs'));
  })));
  assert.equal(value.symbols[0].name, 'sampled');
  assert.deepEqual(log.slice(2), [['open', '/c'], ['close', '/c']]);
  await assert.rejects(Effect.runPromise(pool.temporary('/d', () => Effect.fail(new Error('read failed')))),
    /read failed/);
  assert.deepEqual(log.slice(4), [['open', '/d'], ['close', '/d']]);
  assert.ok(run(pool.peek('/a')) && run(pool.peek('/b')));
});

test('invalidating a checkout during a sample leaves the replacement generation alone', async t => {
  const { engines: pool, log } = engines(t);
  const checkout = { root: '/a' };
  const index = name => pool.index(checkout, { files: [{ path: 'lib.rs', source: 'pub fn ' + name + '() {}', sha: name }] });
  await Effect.runPromise(index('original'));
  const replacement = await Effect.runPromise(pool.temporary('/a', () =>
    Effect.andThen(pool.release('/a'), index('replacement'))));
  assert.deepEqual(log, [['open', '/a'], ['cancel', '/a'], ['close', '/a'], ['open', '/a']]);
  const result = await Effect.runPromise(pool.runNative(replacement, engine => engine.impact('lib.rs')));
  assert.equal(result.symbols[0].name, 'replacement');
});

test('interrupting a temporary read cancels its native work before closing it', async t => {
  const { engines: pool, log } = engines(t);
  let started;
  const running = new Promise(resolve => { started = resolve; });
  const fiber = Effect.runFork(pool.temporary('/c', native => native(() => new Promise(started))));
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

test('a scope supplied by the caller owns the engines it retains', t => {
  const { log, open } = observe(t);
  const scope = Effect.runSync(Scope.make());
  const pool = Effect.runSync(Scope.provide(makeCodeEngines({ capacity: 1, open }), scope));
  Effect.runSync(pool.retain('/a'));
  Effect.runSync(pool.retain('/b'));
  Effect.runSync(Scope.close(scope, Exit.void));
  assert.deepEqual(log, [['open', '/a'], ['cancel', '/a'], ['close', '/a'],
    ['open', '/b'], ['cancel', '/b'], ['close', '/b']]);
});
