const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, fixture, padded, read } = require('../support.cjs');

test('test_lua_call_sites', async () => {
  const file = await fixture('sample.lua');
  for (const name of ['print', 'string.format', 'setmetatable', 'log', 'Connection.new', 'conn:connect', 'table.insert']) {
    assert.ok(file.calls().includes(name), name);
  }
});

test('a_deep_receiver_never_becomes_a_bare_call', async () => {
  for (const [suffix, count] of [['.m()', 1], ['.m()', 520], [':m()', 520], ['. --[[member]] m()', 520]]) {
    const file = await read('chain.lua', `function m() end
function run()
  x${suffix.repeat(count)}
  -- Done.
  done()
  -- Next:
  next()
  ::label:: after()
  return 'a'..last()
end
`);
    assert.equal(/NestedTooDeeply/.test(file.lost), count > 1, suffix);
    const calls = file.calls();
    for (const name of ['after', 'done', 'next', 'last']) assert.ok(calls.includes(name), `${name} beside ${suffix}`);
    assert.ok(!calls.includes('m'), suffix);
  }
});

test('a line comment between a cut receiver and its member hides the member too', async () => {
  const file = await read('chain.lua', `function run()\n  x${'.\n-- member\nm()'.repeat(520)}\n  done()\nend\n`);
  assert.ok(file.calls().includes('done'));
  assert.ok(!file.calls().includes('m'));
});

test('test_lua_local_function_is_private', async () => {
  const file = await fixture('sample.lua');
  assert.equal(file.node('log', 'function').visibility, 'private');
});

test('test_lua_dot_function_qualified_name', async () => {
  const file = await fixture('sample.lua');
  const names = file.all('function').filter(node => node.name === 'new').map(node => node.qualifiedName);
  assert.ok(names.some(name => name.includes('Connection')), names.join());
});

test('test_lua_signatures', async () => {
  const file = await fixture('sample.lua');
  const { signature } = file.node('log', 'function');
  for (const part of ['function', 'log', 'level', 'message']) assert.ok(signature.includes(part), signature);
  assert.ok(file.node('connect', 'method').signature.includes('Connection:connect'));
});

test('lua_nested_function_calls_belong_to_the_enclosing_function', async () => {
  const file = await extract('run.lua', `
function run(callback)
  local function helper(ready)
    work()
    callback()
    ready()
    for _, found in ipairs(items) do
      found()
    end
    conn:close()
  end
  helper(print)
  start()
end
`);
  // The file may declare an unrelated function with the name of a local one or of a parameter.
  assert.equal(file.nodes.filter(node => node.name === 'run').length, 1);
  assert.deepEqual(file.calls(file.node('run')), ['work', 'ipairs', 'conn:close', 'start']);
});

test('test_fixture_lua', async () => {
  const file = await fixture('sample.lua');
  assert.deepEqual(file.names('file'), ['sample.lua']);
  assert.deepEqual(file.names('use'), ['json', 'socket']);
  assert.deepEqual(file.names('const'), ['MAX_RETRIES', 'DEFAULT_PORT']);
  assert.deepEqual(file.names('function'), ['log', 'new', 'new']);
  assert.deepEqual(file.names('method'), ['connect', 'disconnect', 'isConnected', 'acquire', 'release']);
  assert.deepEqual(file.calls(), [
    'print', 'string.format', 'setmetatable', 'log', 'setmetatable', 'table.remove', 'Connection.new', 'conn:connect',
    'table.insert',
  ]);
  assert.deepEqual(file.pairs('contains'), [
    'json', 'socket', 'MAX_RETRIES', 'DEFAULT_PORT', 'log', 'new', 'connect', 'disconnect', 'isConnected', 'new', 'acquire',
    'release',
  ].map(name => ['sample.lua', name]));
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', async () => {
  const { source, lines } = padded(' ', 'function tiny() return 1 end\n');
  const file = await extract('region.lua', source);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'region.lua', 'region.lua', 'public', `0:0-${lines}:0`, null],
      ['function', 'region.lua::tiny', 'tiny', 'public', `${lines}:0-${lines}:28`, 'function tiny() return 1 end'],
    ],
    edges: [['contains', 'region.lua', 'region.lua::tiny', lines]],
  });
  file.assertBorrowed();
});

// Every row that small files have.
test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit/kit.lua', `local codec = require("json")
local bare = require(name)
local LIMIT, OTHER = 3, 4
local text = "x"
local on, off, none = true, false, nil
local off = false
local none = nil
local box = {}
local made = build("x")
GLOBAL = 3

local function hidden(a, b) return grow(a) end

function box.new(side)
  return setmetatable({}, box)
end

function box:area(by)
  self:grow(by)
  local function inner(x) deep(x) by() end
  inner(1)
  by()
  for i = 1, 3 do run(function() i() end) end
  local function other() i() by() end
end

function box.new(...) return box.old(1) end
local f = function() run() end
return box
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit/kit.lua', 'kit/kit.lua', 'public', '0:0-28:0', null],
      ['use', 'kit/kit.lua::json', 'json', 'private', '0:0-0:29', 'local codec = require("json")'],
      // A module that is not a literal has the name of its variable.
      ['use', 'kit/kit.lua::bare', 'bare', 'private', '1:0-1:26', 'local bare = require(name)'],
      // Only the first variable of a statement is a constant, and only for a literal.
      ['const', 'kit/kit.lua::LIMIT', 'LIMIT', 'private', '2:0-2:25', 'local LIMIT, OTHER = 3, 4'],
      ['const', 'kit/kit.lua::text', 'text', 'private', '3:0-3:16', 'local text = "x"'],
      ['const', 'kit/kit.lua::on', 'on', 'private', '4:0-4:38', 'local on, off, none = true, false, nil'],
      ['const', 'kit/kit.lua::off', 'off', 'private', '5:0-5:17', 'local off = false'],
      ['const', 'kit/kit.lua::none', 'none', 'private', '6:0-6:16', 'local none = nil'],
      ['function', 'kit/kit.lua::hidden', 'hidden', 'private', '11:0-11:46', 'local function hidden(a, b) return grow(a) end'],
      ['function', 'kit/kit.lua::box::new', 'new', 'public', '13:0-15:3', 'function box.new(side)'],
      ['method', 'kit/kit.lua::box::area', 'area', 'public', '17:0-24:3', 'function box:area(by)'],
      // Two functions may share a name. A function value has no node.
      ['function', 'kit/kit.lua::box::new', 'new', 'public', '26:0-26:43', 'function box.new(...) return box.old(1) end'],
    ],
    edges: [
      ['contains', 'kit/kit.lua', 'kit/kit.lua::json', 0],
      ['contains', 'kit/kit.lua', 'kit/kit.lua::bare', 1],
      ['contains', 'kit/kit.lua', 'kit/kit.lua::LIMIT', 2],
      ['contains', 'kit/kit.lua', 'kit/kit.lua::text', 3],
      ['contains', 'kit/kit.lua', 'kit/kit.lua::on', 4],
      ['contains', 'kit/kit.lua', 'kit/kit.lua::off', 5],
      ['contains', 'kit/kit.lua', 'kit/kit.lua::none', 6],
      ['contains', 'kit/kit.lua', 'kit/kit.lua::hidden', 11],
      ['contains', 'kit/kit.lua', 'kit/kit.lua::box::new@13:0', 13],
      ['contains', 'kit/kit.lua', 'kit/kit.lua::box::area', 17],
      ['contains', 'kit/kit.lua', 'kit/kit.lua::box::new@26:0', 26],
    ],
    references: [
      ['calls', 'kit/kit.lua::hidden', 'grow', '11:35'],
      ['calls', 'kit/kit.lua::box::new@13:0', 'setmetatable', '14:9'],
      ['calls', 'kit/kit.lua::box::area', 'self:grow', '18:2'],
      // Inside the local functions, parameters and loop variables hide calls. Outside them they do not.
      ['calls', 'kit/kit.lua::box::area', 'deep', '19:26'],
      ['calls', 'kit/kit.lua::box::area', 'by', '21:2'],
      ['calls', 'kit/kit.lua::box::area', 'run', '22:18'],
      ['calls', 'kit/kit.lua::box::area', 'i', '22:33'],
      ['calls', 'kit/kit.lua::box::new@26:0', 'box.old', '26:29'],
    ],
  });
});
