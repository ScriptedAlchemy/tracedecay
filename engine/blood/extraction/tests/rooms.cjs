// What a call in a room may claim. The real index offers few links, so these
// files come with one for every name that matches.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { drawn } = require('../support.cjs');

/** `[text, binding, line of the target]` of each call in the body with this name. */
function calls(file, name, line) {
  const rooms = file.definitions.filter(room => room.name === name && (line === undefined || room.line === line));
  assert.equal(rooms.length, 1, name);
  return rooms[0].blocks.flatMap(block => block.operations).filter(step => step.kind === 'call')
    .map(({ text, binding, target }) => [text, binding, target && file.definitions.find(room => room.id === target).line]);
}

// By file: its source, the calls that must stay open in the room of each caller,
// and one that must resolve with the line it leads to.
const scopes = {
  'scope.go': [`package p

type buf []byte

func (b *buf) uint64() uint64 { return 0 }

func double(n int) int { return n * 2 }

func convert(n int) uint64 { return uint64(n) }

func parameter(double func(int) int) int { return double(1) }

func local() int {
	double := func(n int) int { return n }
	return double(2)
}

func captured(double func(int) int) func() int {
	return func() int { return double(3) }
}

func plain() int { return double(4) }
`, { convert: 'uint64(n)', parameter: 'double(1)', local: 'double(2)', '<closure>': 'double(3)' }, ['double(4)', 7]],
  'scope.py': [`from other import rate


class Meta:
    def set(self, key):
        return key


def price(item):
    return item


def builtin():
    return set()


def parameter(price):
    return price(1)


def imported():
    from other import price
    return price(2)


def assigned(other):
    price = other.make()
    return price(3)


def captured(price):
    return lambda: price(4)


def weigh(item):
    return item


try:
    from fast import weigh
except ImportError:
    pass


def either():
    return weigh(7)


def rebound(other):
    global price
    price = other
    return price(5)


def plain():
    return price(6)
`, { builtin: 'set()', parameter: 'price(1)', imported: 'price(2)', assigned: 'price(3)', '<closure>': 'price(4)',
    rebound: 'price(5)', either: 'weigh(7)' }, ['price(6)', 9]],
  'scope.rs': [`struct Rows;

impl Rows {
    fn close() -> u8 { 1 }
}

fn scale(n: u8) -> u8 { n }

fn method() -> u8 { close() }

fn parameter(scale: fn(u8) -> u8) -> u8 { scale(1) }

fn local() -> u8 {
    let scale = |n: u8| n + 1;
    scale(2)
}

fn imported() -> u8 {
    use other::scale;
    scale(3)
}

fn plain() -> u8 { scale(4) }

mod tests {
    use super::scale;
}
`, { method: 'close()', parameter: 'scale(1)', local: 'scale(2)', imported: 'scale(3)' }, ['scale(4)', 7]],
};

for (const [path, [source, refused, [plain, line]]] of Object.entries(scopes)) {
  test(`${path} links a bare call only to the declaration its scope reaches`, async () => {
    const file = await drawn(path, source);
    for (const [name, site] of Object.entries(refused))
      assert.deepEqual(calls(file, name).filter(([text]) => text === site), [[site, 'unresolved', undefined]], name);
    assert.deepEqual(calls(file, 'plain'), [[plain, 'resolved', line]]);
  });
}

test('a name the file declares twice is not linked to the one declaration the engine offers', async () => {
  for (const [path, source] of [
    ['twice.py', 'def rate():\n    return 1\n\n\ndef rate():\n    return 2\n\n\ndef caller():\n    return rate()\n'],
    ['twice.rs', '#[cfg(unix)]\nfn rate() -> u8 { 1 }\n\n#[cfg(windows)]\nfn rate() -> u8 { 2 }\n\nfn caller() -> u8 { rate() }\n'],
  ]) assert.deepEqual(calls(await drawn(path, source, 'rooms-first'), 'caller'), [['rate()', 'unresolved', undefined]], path);
});

test('a module and a function can share a name in Rust, and only the function can be called', async () => {
  const beside = 'mod rate {}\n\nfn rate() -> u8 { 1 }\n\nfn caller() -> u8 { rate() }\n';
  assert.deepEqual(calls(await drawn('beside.rs', beside), 'caller'), [['rate()', 'resolved', 3]]);
});

test('only one target with static authority makes a call resolved', async () => {
  const source = 'def price(x):\n    return x\n\n\ndef caller():\n    return price(1)\n';
  assert.deepEqual(calls(await drawn('one.py', source), 'caller'), [['price(1)', 'resolved', 1]]);
  assert.deepEqual(calls(await drawn('one.py', source, 'rooms-guess'), 'caller'), [['price(1)', 'candidate', 1]]);
  const member = 'class A:\n    def go(self):\n        return self.go()\n\n\nclass B:\n    def go(self):\n        return 1\n';
  assert.deepEqual(calls(await drawn('two.py', member), 'go', 2), [['self.go()', 'unresolved', undefined]]);
  assert.deepEqual(calls(await drawn('two.py', member, 'rooms-first'), 'go', 2), [['self.go()', 'resolved', 2]]);
});
