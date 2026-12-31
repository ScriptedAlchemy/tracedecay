// How CodeEngine reads its arguments. Callers match these codes and texts, and
// a getter can observe the order in which properties are read.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');
const { addon, native, open, retain } = require('./support/graph.cjs');

const { CodeEngine } = native;

const file = { path: 'a.rs', source: 'pub fn a() { b(); }\nfn b() {}\n' };
const hosted = { path: 'x.txt', bytes: Buffer.from('b here'), version: 'v', size: 6, missing: false };

async function indexed(t) {
  const engine = open(t);
  await engine.index([file]);
  return engine;
}

const failure = (code, message) => error => {
  assert.ok(error instanceof Error);
  assert.deepEqual({ code: error.code, message: error.message }, { code, message });
  return true;
};
const refuses = (call, code, message) => assert.throws(call, failure(code, message), message);

// Records each property that the addon asks for.
function traced(label, target, reads) {
  return new Proxy(target, {
    get(row, key, receiver) {
      reads.push(label + '.' + String(key));
      return Reflect.get(row, key, receiver);
    },
  });
}

test('the module and its class keep their names, order and property attributes', () => {
  assert.deepEqual(Object.keys(native).sort(), [
    'CHECKOUT_SOURCE_INPUTS', 'CodeEngine', 'WordIndex', 'WordView', 'catalog', 'rankBatch',
  ]);
  assert.equal(native.CHECKOUT_SOURCE_INPUTS, 2);
  const methods = [
    'account', 'beginSample', 'cancel', 'close', 'declarationNames', 'dependencies', 'endSample', 'facts', 'impact', 'index',
    'indexRetained', 'leads', 'loaders', 'map', 'marks', 'outline', 'places', 'program', 'reached', 'roomProgram', 'search',
    'selectProjectCodeV1', 'shapes',
    'syntax', 'unused', 'unusedCandidates', 'unusedExports', 'texts', 'users',
  ];
  assert.deepEqual(Object.getOwnPropertyNames(CodeEngine.prototype), [...methods, 'constructor']);
  for (const name of methods) {
    const { value, ...attributes } = Object.getOwnPropertyDescriptor(CodeEngine.prototype, name);
    assert.deepEqual(attributes, { writable: true, enumerable: true, configurable: true }, name);
    assert.deepEqual([value.name, value.length], [name, 0]);
    assert.throws(() => value.call({}), { name: 'TypeError', message: 'Illegal invocation' });
  }
  const catalog = native.catalog();
  assert.deepEqual(Object.keys(catalog), ['revision', 'languages']);
  assert.deepEqual(Object.keys(catalog.languages[0]), ['name', 'extensions']);
});

test('the constructor checks the project before it reads the worktree', () => {
  const limit = 'string exceeds its UTF-8 byte limit';
  refuses(() => new CodeEngine(), 'StringExpected', '');
  refuses(() => new CodeEngine(new String('p'), 'w'), 'StringExpected', '');
  refuses(() => new CodeEngine('', 7), 'InvalidArg', 'ProjectId must not be empty');
  refuses(() => new CodeEngine('p', 7), 'StringExpected', '');
  refuses(() => new CodeEngine('p', ''), 'InvalidArg', 'WorktreeId must not be empty');
  for (const text of [' p', 'p\u00a0', 'a\0b', 'a\u0085b', 'x'.repeat(513)]) {
    refuses(() => new CodeEngine(text, 'w'), 'InvalidArg', 'ProjectId is not canonical');
    refuses(() => new CodeEngine('p', text), 'InvalidArg', 'WorktreeId is not canonical');
  }
  refuses(() => new CodeEngine('\u00e9'.repeat(2049), 'w'), 'InvalidArg', limit);
  for (const text of ['x'.repeat(512), '\ud800', '\u{1f600}']) new CodeEngine(text, text).close();
});

test('converted arguments fail before the engine, and texts fail after its admission', async t => {
  const engine = await indexed(t);
  const closed = new CodeEngine('fixture.arguments', 'closed');
  closed.close();
  const length = ['ArrayExpected', 'Failed to get Array length'];
  const number = kind => ['NumberExpected', 'Failed to convert napi value ' + kind + ' into rust type `u32`'];
  const flag = ['BooleanExpected', 'Failed to convert napi value into rust type `bool`'];
  const string = ['StringExpected', ''];
  const shut = ['Closing', 'code engine is closed'];
  // The last column is what a closed engine reports for the same arguments.
  for (const [method, args, expected, whenClosed = expected] of [
    ['index', [{}], length],
    ['index', [new Proxy([], {})], length],
    ['index', [[], 7], string, shut],
    ['index', [[{}], ''], ['InvalidArg', 'CommitId must not be empty'], shut],
    ['indexRetained', [[file]], length],
    ['outline', [[{}], undefined, 'a'], ['InvalidArg',
      "Object property 'path' type mismatch. Expect value to be String, but received Undefined"], shut],
    ['outline', [[file], null, ' '], ['InvalidArg', 'CommitId is not canonical'], shut],
    ['outline', [[file], 7], length],
    ['search', [7], length],
    ['search', [['a'], 1, [{ path: '../a', tier: 1 }]], ['InvalidArg', 'snapshot logical path is not canonical']],
    ['search', [['a'], 'x', []], number('String')],
    ['search', [['a'], 201, []], ['InvalidArg', 'invalid bounded page']],
    ['search', [[], 1, []], ['InvalidArg', 'invalid bounded page']],
    ['search', [['a'], 1, [], { frame: { bytes: 1 } }], ['InvalidArg',
      "Object property 'host' type mismatch. Expect value to be Number, but received Undefined"]],
    ['dependencies', ['a.rs', 'both', 1], ['InvalidArg', 'unsupported dependency direction']],
    ['dependencies', ['a.rs', 'imports', 0], ['InvalidArg', 'invalid bounded page']],
    ['map', ['f', ['a.rs'], 7], length],
    ['map', ['f', ['a.rs'], [], undefined, { omitted: 1 }], ['InvalidArg',
      "Object property 'omitted' type mismatch. Expect value to be Option<Boolean>, but received Number"]],
    ['unused', [7, 1], length],
    ['unused', [[['a.rs', 7]], 1], ['StringExpected', 'Failed to convert JavaScript value `Number 7 ` into rust type `String`']],
    ['unused', [[['a.rs', 'b']], 201], ['InvalidArg', 'invalid bounded page']],
    ['unusedExports', [{}], length],
    ['declarationNames', [[], 1], flag],
    ['places', ['../a.rs'], ['InvalidArg', 'snapshot logical path is not canonical']],
    ['places', [undefined, 'x'.repeat(1537)], ['InvalidArg', 'string exceeds its UTF-8 byte limit']],
    ['texts', [{}], length],
    ['users', [{}], length],
    ['users', [[['wanted', 'a.rs'], 7]], length],
    ['users', [[['wanted', 7]]], ['StringExpected', 'Failed to convert JavaScript value `Number 7 ` into rust type `String`']],
    ['leads', [[['a.ts', 'x']], 7], string],
    ['loaders', [[], 1], flag],
    ['marks', ['a.rs', 'a', 'x'], number('String')],
    ['declarationNames', ['abc'], length],
    ['impact', [7], string, shut],
    ['impact', ['a.rs', 7], string, shut],
    ['impact', ['a.rs', 'x'.repeat(4097)], ['InvalidArg', 'string exceeds its UTF-8 byte limit'], shut],
    ['facts', [0], flag],
    ['syntax', [null], string],
    ['syntax', ['c:a.rs'], ['InvalidArg', 'logical paths must be repository-relative']],
    ['syntax', ['a/../b.rs'], ['InvalidArg', 'snapshot logical path is not canonical']],
    ['selectProjectCodeV1', ['nope', 'x', 1], number('String')],
    ['selectProjectCodeV1', ['nope', 1, 1n], number('BigInt')],
    ['reached', [7, 1, 1], string],
    ['reached', ['nope', 1, 1, '../x'], ['InvalidArg', 'unsupported project-code selection']],
    ['reached', ['x'.repeat(17), 1, 1], ['InvalidArg', 'string exceeds its UTF-8 byte limit']],
    ['reached', ['callers', 1, 1, '../x', 7], ['InvalidArg', 'snapshot logical path is not canonical']],
    ['reached', ['callers', 1, 1, 'a.rs'], ['InvalidArg', 'invalid bounded project-code selector']],
    ['account', ['nope', undefined], number('Undefined')],
    ['account', ['nope', 1, {}], length],
    ['account', ['nope', 1, [], 'r', 'abc'], length],
    ['account', ['nope', 1, [], 'r', [], 0, 0, 0, 0], length],
    ['account', ['nope', 1, [{}], 'r', []], ['InvalidArg', 'unsupported project-code selection']],
    ['account', ['callers', 1, [{}], 'r', [], 'a.rs', 'b'], ['InvalidArg',
      "Object property 'path' type mismatch. Expect value to be String, but received Undefined"], shut],
  ]) {
    const label = method + ' ' + String(args.length);
    assert.throws(() => engine[method](...args), failure(...expected), label);
    assert.throws(() => closed[method](...args), failure(...whenClosed), label + ' closed');
    assert.equal(engine.cancel(), false, label + ' must release its admission');
  }
});

test('a busy engine reports the argument error only where that is read first', async t => {
  const engine = await indexed(t);
  const pending = engine.facts();
  const busy = ['GenericFailure', 'code engine already has an in-flight job'];
  refuses(() => engine.impact(7), ...busy);
  refuses(() => engine.index([{}], ''), ...busy);
  refuses(() => engine.syntax(7), 'StringExpected', '');
  refuses(() => engine.reached('nope', 1, 1), 'InvalidArg', 'unsupported project-code selection');
  refuses(() => engine.reached('callers', 1, 1, 'a.rs', 'b'), ...busy);
  refuses(() => engine.beginSample(), ...busy);
  await pending;
});

test('undefined and null omit an argument, but only undefined omits a field of a record', async t => {
  const engine = await indexed(t);
  for (const none of [undefined, null]) {
    assert.equal('headCommit' in await engine.index([file], none), false);
    assert.equal((await engine.impact('a.rs', none)).selection, 'file');
    assert.deepEqual((await engine.facts(none)).imports, []);
    const filter = { line: none, ranges: none, to: none, member: none };
    assert.deepEqual((await engine.reached('callers', 9, 1, none, 'b', filter)).map(row => row.name), ['b', 'a']);
    const target = { to: { path: none, name: 'b', line: none } };
    assert.equal((await engine.selectProjectCodeV1('path', 9, 1, 'a.rs', 'a', target)).state, 'matched');
    await engine.account('callers', 1, [file], '/nonexistent', [], none, 'b', none, none);
  }
  const account = row => () => engine.account('callers', 1, [file], 'r', [], 'a.rs', 'b', undefined, [{ ...hosted, ...row }]);
  await account({ bytes: undefined, version: undefined })();
  refuses(account({ bytes: null }), 'InvalidArg', 'Failed to create reference from TypedArray on CheckoutSource.bytes');
  refuses(account({ version: null }), 'StringExpected',
    'Failed to convert JavaScript value `Null` into rust type `String` on CheckoutSource.version');
  // Numbers become unsigned the way JavaScript does it.
  assert.equal((await engine.selectProjectCodeV1('callers', 1.9, 2 ** 32 + 1, 'a.rs', 'b')).state, 'matched');
});

test('a value of the wrong type is described the way it was before', async t => {
  const engine = await indexed(t);
  const select = filter => () => engine.selectProjectCodeV1('callers', 1, 1, 'a.rs', 'b', filter);
  const mismatch = (name, expected, received) =>
    `Object property '${name}' type mismatch. Expect value to be ${expected}, but received ${received}`;
  for (const [filter, message] of [
    [{ line: '1' }, mismatch('line', 'Option<Number>', 'String')],
    [{ ranges: {} }, mismatch('ranges', 'Option<Object>', 'Object')],
    [{ ranges: new Proxy([], {}) }, mismatch('ranges', 'Option<Object>', 'Object')],
    [{ to() {} }, mismatch('to', 'Option<Object>', 'Function')],
    [{ to: { path: 7, name: 7 } }, mismatch('path', 'Option<String>', 'Number')],
    [{ to: { path: '../x', name: 7 } }, mismatch('name', 'Option<String>', 'Number')],
    [{ member: 7n }, mismatch('member', 'Option<Boolean>', 'BigInt')],
    [{ ranges: [{}] }, 'Missing field `start`'],
    [{ ranges: [{ start: 1 }] }, 'Missing field `end`'],
  ]) refuses(select(filter), 'InvalidArg', message);
  refuses(select({ ranges: [{ start: 1, end: null }] }), 'NumberExpected',
    'Failed to convert napi value Null into rust type `u32` on LineRange.end');
  assert.throws(select({ ranges: [null] }), { name: 'TypeError', message: 'Cannot convert undefined or null to object' });

  const account = (root, others = [], sources = []) => () =>
    engine.account('callers', 1, [file], root, others, 'a.rs', 'b', undefined, sources);
  const text = shown => 'Failed to convert JavaScript value `' + shown + '` into rust type `String`';
  const named = name => Object.defineProperty(() => {}, 'name', { value: name, configurable: true });
  // Following such a name without end would overflow the stack and end the process.
  const itself = named();
  Object.defineProperty(itself, 'name', { value: itself });
  for (const [value, shown] of [
    [named(named('inner')), 'function inner(..) '], [named({ a: 1 }), 'Object {"a":1}'], [itself, 'function (..) '],
    [undefined, 'Undefined'], [true, 'Boolean true '], [-1, 'Number -1 '], [3n, 'BigInt 3 '], [Symbol('s'), 'Symbol'],
    [{ deep: ['x'.repeat(300)] }, 'Object {"deep":["' + 'x'.repeat(300) + '"]}'], [new String('boxed'), 'Object "boxed"'],
    [function named() {}, 'function named(..) '], [(() => () => 1)(), 'function anonymous(..) '],
  ]) {
    refuses(account(value), 'StringExpected', text(shown));
    refuses(account('r', [value]), 'StringExpected', text(shown));
  }
  const circular = {};
  circular.self = circular;
  assert.throws(account(circular), { name: 'TypeError', message: /circular/ });
  const field = 'CheckoutSource.';
  for (const [row, code, message] of [
    [{ path: 7 }, 'StringExpected', text('Number 7 ') + ' on ' + field + 'path'],
    [{ path: undefined }, 'InvalidArg', 'Missing field `path`'],
    [{ bytes: [] }, 'InvalidArg', 'Get TypedArray info failed on ' + field + 'bytes'],
    [{ bytes: new DataView(new ArrayBuffer(1)) }, 'InvalidArg', 'Get TypedArray info failed on ' + field + 'bytes'],
    [{ bytes: new Uint16Array(1) }, 'InvalidArg', 'Expected Uint8Array, got Uint16Array on ' + field + 'bytes'],
    [{ size: '6' }, 'NumberExpected', 'Failed to convert napi value String into rust type `u32` on ' + field + 'size'],
    [{ missing: 0 }, 'BooleanExpected', 'Failed to convert napi value into rust type `bool` on ' + field + 'missing'],
  ]) refuses(account('r', [], [{ ...hosted, ...row }]), code, message);
});

test('properties are read once, in order, and never after a refusal', async t => {
  const engine = await indexed(t);
  const read = async run => {
    const reads = [];
    try { await run((label, target) => traced(label, target, reads)); } catch (error) { assert.ok(error.code, error); }
    return reads.join(' ');
  };
  const big = { path: 'b.rs', source: 'x'.repeat(1024 * 1024 + 1), pathRank: 'x' };
  const filter = trace => trace('filter', { member: true });
  const filtered = 'filter.line filter.ranges filter.to filter.member';
  const checkout = 'hosted.path hosted.bytes hosted.version hosted.size hosted.missing';
  const account = (operation, source) => trace => engine.account(operation, 1, [trace('row', source)], '/nonexistent', [],
    'a.rs', 'b', filter(trace), [trace('hosted', hosted)]);
  for (const [run, expected] of [
    [trace => engine.index([trace('f', file), trace('g', { path: '../b' })]), 'f.path f.source f.pathRank g.path'],
    [trace => engine.index([file, trace('f', file)]), 'f.path'],
    [trace => engine.index([trace('f', big)]), 'f.path f.source f.pathRank'],
    [trace => engine.indexRetained([], [trace('r', { ...retain(file), pathRank: 1 })]), 'r.path r.digest r.pathRank'],
    [trace => engine.indexRetained([], [trace('r', { path: 'a.rs', digest: 'x' })]), 'r.path r.digest'],
    [trace => engine.reached('callers', 1, 1, 'a.rs', 'b', filter(trace)), filtered],
    [trace => engine.reached('path', 1, 1, 'a.rs', 'a', trace('filter', { to: trace('to', { name: 'b' }) })),
      'filter.line filter.ranges filter.to to.path to.name to.line filter.member'],
    [trace => engine.reached('affected', 1, 1, 'a.rs', undefined, { ranges: [trace('range', { start: 1, end: 1 })] }),
      'range.start range.end'],
    [trace => engine.reached('nope', 1, 1, 'a.rs', 'b', filter(trace)), ''],
    [account('callers', file), `${checkout} ${filtered} row.path row.source row.pathRank`],
    [account('callers', { ...file, path: '' }), `${checkout} ${filtered} row.path`],
    [account('nope', file), checkout],
  ]) assert.equal(await read(run), expected);
});

test('a getter that throws reaches the caller unchanged and leaves the engine idle', async t => {
  const engine = await indexed(t);
  const thrown = new RangeError('getter failed');
  const row = (key, rest) => Object.defineProperty({ ...rest }, key, { enumerable: true, get() { throw thrown; } });
  const element = Object.defineProperty([], 0, { get() { throw thrown; } });
  const reached = filter => () => engine.reached('callers', 1, 1, 'a.rs', 'b', filter);
  for (const call of [
    () => engine.index([row('source', file)]),
    () => engine.index(element),
    () => engine.indexRetained([], [row('digest', { path: 'a.rs' })]),
    reached(row('line')), reached(row('ranges')), reached(row('to')), reached(row('member')),
    reached({ to: row('name') }), () => engine.search(['b'], 1, [], { frame: row('host', { bytes: 1 }) }), reached({ ranges: [row('end', { start: 1 })] }),
    () => engine.account('callers', 1, [], 'r', element, 'a.rs', 'b'),
    () => engine.account('callers', 1, [], 'r', [], 'a.rs', 'b', undefined, [row('size', hosted)]),
  ]) assert.throws(call, error => error === thrown);
  assert.throws(() => engine.index([{ get path() { throw 7; } }]), error => error === 7);
  assert.equal(engine.cancel(), false);
  assert.equal((await engine.impact('a.rs')).selection, 'file');
});

test('calls made by a getter see the admission of the call that reads it', async t => {
  const act = (engine, name) => {
    try {
      const result = engine[name]();
      if (result instanceof Promise) result.catch(() => {});
      return result;
    } catch (error) { return error.code; }
  };
  // A roster is read after admission, a filter before it.
  for (const [name, duringRoster, duringFilter, outcome] of [
    ['facts', 'GenericFailure', Promise, 'GenericFailure'],
    ['cancel', true, false, undefined],
    ['close', undefined, undefined, 'Closing'],
    ['beginSample', 'GenericFailure', undefined, 'GenericFailure'],
  ]) {
    const engine = await indexed(t);
    let seen;
    const running = engine.account('callers', 1, [{ ...file, get source() { seen = act(engine, name); return file.source; } }],
      '/nonexistent', [], 'a.rs', 'b');
    assert.equal(seen, duringRoster, name);
    if (name === 'cancel' || name === 'close') await assert.rejects(running, { code: 'Cancelled' });
    else await running;

    const second = await indexed(t);
    const filtered = (async () => second.reached('callers', 1, 1, 'a.rs', 'b', { get line() { seen = act(second, name); } }))();
    const code = await filtered.then(() => undefined, error => error.code);
    if (duringFilter === Promise) assert.ok(seen instanceof Promise);
    else assert.equal(seen, duringFilter, name);
    assert.equal(code, outcome, name);
  }
});

test('results list optional properties last and leave absent ones out', async t => {
  const engine = await indexed(t);
  const coverage = [
    'notRead', 'state', 'scope', 'relationSemantics', 'filesListed', 'filesIndexed', 'filesPartial', 'filesUnsupported',
    'edgeAbstentions', 'testProviderState', 'testAttributionLimited', 'resultLimitReached',
  ];
  const large = { path: 'big.rs', source: 'x'.repeat(1024 * 1024 + 1) };
  const other = { path: 'x.none', source: 'x' };
  const index = await engine.index([file, large], 'head');
  assert.deepEqual(Object.keys(index), ['generation', 'partialPaths', 'coverage', 'headCommit']);
  assert.deepEqual(Object.keys(index.coverage), coverage);
  assert.deepEqual(index.coverage.notRead.map(row => Object.keys(row)), [['path', 'reason']]);
  const impact = await engine.impact('a.rs', 'b');
  const listed = ['generation', 'path', 'selection', 'symbols', 'callers', 'tests', 'coverage'];
  assert.deepEqual(Object.keys(impact), [...listed, 'sourceDigest']);
  assert.deepEqual(Object.keys(await engine.impact('x.none')), listed);
  assert.deepEqual(Object.keys(impact.callers[0]), ['path', 'name', 'line']);
  const outline = await engine.outline([file]);
  assert.deepEqual(Object.keys(outline), ['summary', 'coverage', 'partialPaths']);
  assert.deepEqual(outline.summary, { nodes: 2, edges: 0, files: 1, pending: 0, indexedLanguages: ['rust'] });
  await engine.index([file, large], 'head');
  const syntax = await engine.syntax('a.rs');
  assert.deepEqual(Object.keys(syntax), ['state', 'names', 'nodes', 'digest']);
  assert.ok(syntax.nodes instanceof Uint32Array && syntax.nodes.length > 0 && syntax.nodes.length % 5 === 0);
  const absent = await engine.syntax('x.none');
  assert.deepEqual(absent, { state: 'not-indexed', names: [], nodes: new Uint32Array() });
  assert.deepEqual(await engine.declarationNames([file, large, other]), [
    { path: 'a.rs', names: ['a', 'b'], partial: false, language: 'rust' },
    { path: 'big.rs', names: [], partial: true },
    { path: 'x.none', names: [], partial: false },
  ]);
  const account = await engine.account('callers', 1, [file], '/nonexistent', ['x.txt'], 'a.rs', 'b', undefined, [hosted]);
  assert.deepEqual(account, {
    truncated: false, places: [{ path: 'x.txt', line: 1, name: 'b', form: account.places[0].form, column: 0 }], morePlaces: 0, unreadable: [],
  });
  assert.deepEqual(Object.keys(account.places[0]), ['path', 'line', 'name', 'form', 'column']);
});

test('a process or its only worker can end while a job is pending', () => {
  const script = body => `
    const { CodeEngine } = require(${JSON.stringify(addon)});
    const files = Array.from({ length: 64 }, (_, i) => ({ path: i + '.rs', source: 'pub fn f() { g(); }\\n'.repeat(400) }));
    ${body}`;
  const run = code => execFileSync(process.execPath, ['--expose-gc', '-e', code], { encoding: 'utf8', timeout: 30000 }).trim();
  assert.equal(run(script(`
    new CodeEngine('p', 'w').index(files);
    new CodeEngine('p', 'w').declarationNames(files);
    console.log('pending');
    process.exit(0);
  `)), 'pending');
  // The addon is loaded in no other thread, so Node may unload it.
  assert.equal(run(`
    const { Worker } = require('node:worker_threads');
    const { once } = require('node:events');
    const worker = ${JSON.stringify(script(`
      const { parentPort } = require('node:worker_threads');
      const engine = new CodeEngine('p', 'w');
      engine.index(files.slice(0, 1)).then(() => {
        engine.index(files);
        new CodeEngine('p', 'idle');
        parentPort.postMessage('pending');
      });
    `))};
    (async () => {
      for (let round = 0; round < 3; round++) {
        const thread = new Worker(worker, { eval: true });
        await once(thread, 'message');
        await thread.terminate();
      }
      console.log('ended');
    })();
  `), 'ended');
});
