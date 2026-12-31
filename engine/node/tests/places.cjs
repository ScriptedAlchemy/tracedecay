const assert = require('node:assert/strict');
const { test } = require('node:test');
const { CodeEngine } = require(process.env.TRACEDECAY_ENGINE_ADDON);

const files = [
  { path: 'src/lib.rs', source: 'pub struct Rows;\n\nimpl Rows {\n    pub fn close(&self) -> u8 { helper() }\n}\n\nfn helper() -> u8 { 1 }\n' },
  { path: 'src/pool.go', source: 'package p\n\ntype Pool struct{}\n\nfunc (p *Pool) Run() { p.stop() }\n\nfunc (p *Pool) stop() {}\n' },
  { path: 'src/main.c', source: 'int main(void) { return 0; }\n' },
  { path: 'src/app.ts', source: 'export function run() {}\n' },
];

async function opened(t, sources = files) {
  const engine = new CodeEngine('rooms.project', 'rooms.worktree');
  t.after(() => engine.close());
  await engine.index(sources);
  return engine;
}

test('an opened file shows what each body runs, and calls lead to the rooms they name', async t => {
  const engine = await opened(t);
  const [text, ...rest] = await engine.roomProgram('src/lib.rs');
  assert.deepEqual(rest, []);
  const { path, status, definitions } = JSON.parse(text);
  assert.deepEqual([path, status], ['src/lib.rs', 'partial']);
  assert.deepEqual(definitions.map(({ name, owner, kind }) => [name, owner, kind]),
    [['Rows', '', 'struct'], ['Rows', '', 'impl'], ['close', 'Rows', 'method'], ['helper', '', 'function']]);
  const [close, helper] = definitions.slice(2);
  const call = close.blocks[0].operations.find(({ kind }) => kind === 'call');
  assert.deepEqual([call.text, call.binding, call.target], ['helper()', 'resolved', helper.id]);
  assert.match(definitions[0].limitations[0], /no body to run/);
});

test('a language without rooms lists its declarations and the calls between them', async t => {
  const [text] = await (await opened(t)).roomProgram('src/main.c');
  const { definitions, limitations } = JSON.parse(text);
  assert.deepEqual(definitions.map(({ name, blocks }) => [name, blocks]), [['main', []]]);
  assert.match(limitations[0], /^TraceDecay c symbols only/);
});

test('without a path every file names its declarations', async t => {
  const named = (await (await opened(t)).roomProgram()).map(text => JSON.parse(text));
  assert.deepEqual(named.map(file => file.path), ['src/app.ts', 'src/lib.rs', 'src/main.c', 'src/pool.go']);
  assert.deepEqual(named[0].definitions.map(({ name, kind, line }) => [name, kind, line]), [['run', 'function', 1]]);
  assert.deepEqual(named[3].definitions.map(({ name, owner, kind }) => [name, owner, kind]),
    [['p', '', 'go_package'], ['Pool', '', 'struct'], ['Run', 'Pool', 'method'], ['stop', 'Pool', 'method']]);
  assert.ok(named.every(file => file.definitions.every(room => room.blocks.length === 0)));
});

test('a file that is not indexed has no rooms, and a path that leaves the project is refused', async t => {
  const engine = await opened(t);
  assert.deepEqual(await engine.roomProgram('src/other.rs'), []);
  assert.throws(() => engine.roomProgram('/etc/hosts'), { code: 'InvalidArg' });
  assert.throws(() => engine.roomProgram(7), { code: 'StringExpected' });
  const empty = new CodeEngine('rooms.project', 'rooms.worktree');
  t.after(() => empty.close());
  await assert.rejects(empty.roomProgram('src/lib.rs'), /no indexed generation/);
});

test('a body too deep to draw is refused alone', async t => {
  const depth = 6000;
  const engine = await opened(t, [{ path: 'deep.py', source: `def deep():\n    return ${'('.repeat(depth)}x${')'.repeat(depth)}\n\n\ndef after():\n    return 1\n` },
    { path: 'wide.py', source: `def wide():\n    return [x ${'for x in y '.repeat(20000)}]\n` }, { path: 'pattern.rs', source: `fn f() { let ${'('.repeat(depth)}x${')'.repeat(depth)} = 1; }\n` }]);
  const rooms = async path => JSON.parse((await engine.roomProgram(path))[0]).definitions;
  const python = await rooms('deep.py');
  const [deep, after] = ['deep', 'after'].map(name => python.find(room => room.name === name));
  assert.match(deep.limitations[0], /nested too deeply/);
  assert.equal(after.blocks[0].operations.at(-1).text, 'return 1');
  assert.match((await rooms('wide.py'))[0].limitations[0], /exceeds 20000 operations/);
  assert.equal((await rooms('pattern.rs')).length, 1);
});
