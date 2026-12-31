import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { rs, test } from '@rstest/core';
import { syntaxInteriors } from '../../../../dashboard/scripts/bramblewick-index/syntaxFlow.mjs';
import { directoryFor, type Definition, type SourceFile } from '../../../../dashboard/src/workspaces/agents/squad/village/program.ts';
import { nativeAddon } from '../engineResources.mjs';

type NativeSymbol = { id: string; name: string; kind: string; startLine: number; endLine: number };
type Relation = { kind: string; source: string; target: string; authority: string; startByte: number; endByte: number };
type NativeInteriors = {
  index(files: { path: string; source: string }[]): Promise<unknown>;
  facts(resolveImports: boolean): Promise<{ files: { language: string }[]; symbols: NativeSymbol[]; relations: Relation[] }>;
  syntax(path: string): Promise<{ state: string; digest: string }>;
  close(): void;
};
const { CodeEngine }: { CodeEngine: new (project: string, owner: string) => NativeInteriors } = createRequire(import.meta.url)(nativeAddon);
const fixtures = join(import.meta.dirname, '../interiors');

/** One file through the packaged engine and the reader's own flow builder. */
async function interiors(path: string, text: string,
  rewire: (relations: Relation[], symbols: NativeSymbol[]) => Relation[] = relations => relations) {
  const source = Buffer.from(text);
  const engine = new CodeEngine('interiors', 'fixture');
  try {
    await engine.index([{ path, source: text }]);
    const { files: [nativeFile], symbols, relations } = await engine.facts(false);
    assert.ok(nativeFile);
    const { language } = nativeFile;
    const syntax = await engine.syntax(path);
    assert.equal(syntax.state, 'rows');
    assert.equal(syntax.digest, 'sha256:' + createHash('sha256').update(source).digest('hex'));
    const declarations = symbols.map<{ row: NativeSymbol; definition: Definition }>(row => ({ row, definition: { id: row.id, name: row.name, kind: row.kind, owner: '',
      line: row.startLine, endLine: row.endLine, exported: false, blocks: [], limitations: [] } }));
    const outlined: { added: Definition[]; limitations: string[] } | undefined = syntaxInteriors({ path, source, language, syntax, declarations,
      calls: rewire(relations, symbols).filter(edge => edge.kind === 'calls') });
    assert.ok(outlined);
    const { added, limitations } = outlined;
    const definitions = [...declarations.map(row => row.definition), ...added].sort((a, b) => a.line - b.line || b.endLine - a.endLine);
    const file: SourceFile = { path, digest: 'fixture', status: 'partial', definitions, limitations, diagnostics: [] };
    const { definitions: byId } = directoryFor({ format: 'bramblewick.program/1', revision: null, dirty: null, analyzer: 'fixture',
      configuration: 'fixture', files: [file], limitations: [] });
    return { file, byId };
  } finally {
    engine.close();
  }
}

/** A room as a person would check it against the source, then why the other declarations have none. */
type Interior = Awaited<ReturnType<typeof interiors>>;
function draw({ file, byId }: Interior) {
  const signs = file.definitions.filter(definition => !definition.blocks.some(block => block.operations.length))
    .map(({ name, kind, line, limitations }) => `- ${name} (${kind}) L${line}: ${limitations.join(' ')}`);
  return file.definitions.filter(definition => definition.blocks.length).map(({ name, kind, line, blocks, limitations }) => {
    const number = new Map(blocks.map((block, i) => [block.id, i]));
    return [`## ${name} (${kind}) L${line}`, ...blocks.flatMap(({ operations, exits }, i) => [
      `${i}:`, ...operations.map(({ kind, text, line, role, binding, target, reference, externalModule }) => {
        const where = target && ' -> ' + byId.get(target)!.definition.name + (binding === 'candidate' ? ' (candidate)' : '');
        return ['  ' + (role ? kind + '/' + role : kind), 'L' + line, text.replace(/\s+/g, ' ').slice(0, 72)].join(' ') +
          (where ?? '') + (externalModule ? ' [' + externalModule + ']' : '') + (reference ? ' {' + reference + '}' : '');
      }), '  => ' + (exits.map(exit => exit.kind + ' ' + number.get(exit.to)).join(', ') || 'end'),
    ]), ...limitations.map(text => '! ' + text)].join('\n');
  }).join('\n\n') + '\n\n## Signs\n' + signs.join('\n') + '\n';
}

for (const path of ['queue.rs', 'jobs.py', 'pool.go']) {
  test(`${path} opens the rooms its source describes`, async () => {
    const drawn = draw(await interiors(path, await readFile(join(fixtures, path), 'utf8')));
    if (process.env.TD_DRAW_INTERIORS) await writeFile(join(process.env.TD_DRAW_INTERIORS, path + '.txt'), drawn);
    assert.equal(drawn, await readFile(join(fixtures, path + '.txt'), 'utf8'));
  });
}

/** A room by name, with its operations in the order they are drawn. */
function room({ file }: Interior, name: string, line?: number) {
  const found = file.definitions.filter(definition => definition.name === name && (line === undefined || definition.line === line));
  assert.equal(found.length, 1, name);
  const operations = found[0]!.blocks.flatMap(block => block.operations);
  return { ...found[0]!, operations, steps: operations.map(({ kind, text }) => kind + ' ' + text) };
}

/** An edge the engine could give for the call spelled `site`, to the named declaration. */
function edgeTo(source: string, site: string, symbol: NativeSymbol | undefined, authority = 'syntax_exact'): Relation {
  assert.ok(symbol);
  const startByte = Buffer.byteLength(source.slice(0, source.lastIndexOf(site)));
  return { kind: 'calls', source: '', target: symbol.id, authority, startByte, endByte: startByte + /^\w+/.exec(site)![0]!.length };
}

const callsIn = (drawn: Interior, name: string) => room(drawn, name).operations.filter(operation => operation.kind === 'call')
  .map(({ text, binding, target }) => [text, binding, target && drawn.byId.get(target)!.definition.line]);

const scopes: Record<string, [string, Record<string, [string, number]>, [string, number]]> = {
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
`, { convert: ['uint64(n)', 5], parameter: ['double(1)', 7], local: ['double(2)', 7], '<closure>': ['double(3)', 7] }, ['double(4)', 7]],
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
`, { builtin: ['set()', 5], parameter: ['price(1)', 9], imported: ['price(2)', 9], assigned: ['price(3)', 9], '<closure>': ['price(4)', 9],
    rebound: ['price(5)', 9], either: ['weigh(7)', 35] }, ['price(6)', 9]],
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
`, { method: ['close()', 4], parameter: ['scale(1)', 7], local: ['scale(2)', 7], imported: ['scale(3)', 7] }, ['scale(4)', 7]],
};

for (const [path, [source, refused, [plain, line]]] of Object.entries(scopes)) {
  test(`${path} links a bare call only to the declaration its scope reaches`, async () => {
    // The engine matches names across the file, so give every call the edge it could be given.
    const drawn = await interiors(path, source, (relations, symbols) => [
      ...relations.filter(edge => edge.kind !== 'calls'),
      ...[...Object.values(refused), [plain, line] as [string, number]].map(([site, target]) =>
        edgeTo(source, site, symbols.find(symbol => symbol.startLine === target && /^\w+/.exec(site)![0]! === symbol.name)))]);
    for (const [name, [site]] of Object.entries(refused))
      assert.deepEqual(callsIn(drawn, name).filter(([text]) => text === site), [[site, 'unresolved', undefined]], name);
    assert.deepEqual(callsIn(drawn, 'plain'), [[plain, 'resolved', line]]);
  });
}

test('a name the file declares twice is not linked to the one declaration the engine offers', async () => {
  for (const [path, source] of [
    ['twice.py', 'def rate():\n    return 1\n\n\ndef rate():\n    return 2\n\n\ndef caller():\n    return rate()\n'],
    ['twice.rs', '#[cfg(unix)]\nfn rate() -> u8 { 1 }\n\n#[cfg(windows)]\nfn rate() -> u8 { 2 }\n\nfn caller() -> u8 { rate() }\n'],
  ] as const) {
    const drawn = await interiors(path, source, (_, symbols) =>
      [edgeTo(source, 'rate()', symbols.find(symbol => symbol.name === 'rate'))]);
    assert.deepEqual(callsIn(drawn, 'caller'), [['rate()', 'unresolved', undefined]], path);
  }
  // A module and a function can share a name in Rust. Only the function can be called.
  const beside = 'mod rate {}\n\nfn rate() -> u8 { 1 }\n\nfn caller() -> u8 { rate() }\n';
  assert.deepEqual(callsIn(await interiors('beside.rs', beside), 'caller'), [['rate()', 'resolved', 3]]);
});

test('the call model checks the shipped rule', async () => {
  const read = (path: string) => readFile(join(import.meta.dirname, '..', path), 'utf8');
  const rule = await read('../../../dashboard/scripts/bramblewick-index/callLink.mjs');
  const [, ...functions] = rule.split(/^(?=export function)/m);
  const model = await read('../tla/callLink.tla.ts');
  assert.equal(functions.length, 2);
  for (const text of functions) assert.ok(model.includes(text.split('\n}\n')[0]!.replace('export ', '') + '\n}\n'), text);
});

test("Rust's Self builds the type around it", async () => {
  const drawn = await interiors('own.rs', 'struct Id(u8);\n\nimpl Id {\n    fn first() -> Self { Self(1) }\n}\n');
  assert.deepEqual(callsIn(drawn, 'first'), [['Self(1)', 'resolved', 1]]);
});

test('a with statement joined across lines opens every manager', async () => {
  const drawn = await interiors('joined.py', 'def copy(a, b):\n    with open(a) as source, \\\n         open(b) as target:\n        target.write(source)\n');
  assert.deepEqual(room(drawn, 'copy').steps.filter(step => step.startsWith('call')), ['call open(a)', 'call open(b)', 'call target.write(source)']);
});

test('only one target with static authority makes a call resolved', async () => {
  const source = 'def price(x):\n    return x\n\n\ndef rate(x):\n    return x\n\n\ndef caller():\n    return price(1)\n';
  const read = async (...edges: [string, string][]) => {
    const [selected] = callsIn(await interiors('one.py', source, (_, symbols) => edges.map(([name, authority]) =>
      edgeTo(source, 'price(1)', symbols.find(symbol => symbol.name === name), authority))), 'caller');
    assert.ok(selected);
    const [, binding, target] = selected;
    return [binding, target];
  };
  assert.deepEqual(await read(['price', 'syntax_exact']), ['resolved', 1]);
  assert.deepEqual(await read(['price', 'heuristic']), ['candidate', 1]);
  const member = 'class A:\n    def go(self):\n        return self.go()\n\n\nclass B:\n    def go(self):\n        return 1\n';
  const both = await interiors('two.py', member, (_, symbols) => symbols.filter(symbol => symbol.name === 'go')
    .map(symbol => ({ ...edgeTo(member, 'go()', symbol) })));
  assert.deepEqual(room(both, 'go', 2).operations.filter(operation => operation.kind === 'call').map(({ binding, target }) => [binding, target]),
    [['unresolved', undefined]]);
});

test('a body that repeats too much source is emptied alone, with its reason', async () => {
  const long = 'def long():\n    return ' + Array.from({ length: 400 }, (_, i) => `"${String(i).padEnd(80, '.')}"`).join(' + ') + '\n';
  const drawn = await interiors('long.py', `def before():\n    return 1\n\n\n${long}\n\ndef after():\n    return 2\n`);
  assert.equal(room(drawn, 'long').blocks.length, 0);
  assert.match(room(drawn, 'long').limitations.join(), /repeats more source text/);
  assert.deepEqual(room(drawn, 'before').steps, ['operation 1', 'return return 1']);
  assert.deepEqual(room(drawn, 'after').steps, ['operation 2', 'return return 2']);
});

test('a body with too many steps is emptied with its reason', async () => {
  // The file deadline can skip this body before it reaches the operation limit.
  rs.spyOn(performance, 'now').mockReturnValue(0);
  const drawn = await interiors('many.py', 'def many():\n' + '    a = 1\n'.repeat(10_001) + '\n\ndef after():\n    return 2\n');
  assert.equal(room(drawn, 'many').blocks.length, 0);
  assert.match(room(drawn, 'many').limitations.join(), /exceeds 20000/);
  assert.equal(room(drawn, 'after').steps.length, 2);
});

test('syntax without a rule is an unknown step, never a missing one', async () => {
  const drawn = await interiors('odd.py', 'def odd(x):\n    exec "work()"\n    return x\n');
  assert.deepEqual(room(drawn, 'odd').steps.slice(0, 2), ['input x', 'unknown exec "work()"']);
});

test('a try without a call still reaches its handler', async () => {
  const drawn = await interiors('try.py', 'def load(row):\n    try:\n        value = row.size\n    except AttributeError:\n        value = 0\n    return value\n');
  const { blocks } = room(drawn, 'load');
  const [raised] = blocks.flatMap(block => block.exits).filter(exit => exit.kind === 'throw');
  assert.equal(blocks.find(block => block.id === raised?.to)?.operations.at(-1)?.kind, 'branch');
});

test('a select default is a way through that waits for nothing', async () => {
  const drawn = await interiors('select.go', `package p

func poll(c chan int) int {
	select {
	case v := <-c:
		return v
	default:
		return 0
	}
}
`);
  const waiting = room(drawn, 'poll').blocks.find(block => block.operations.some(operation => operation.kind === 'await'));
  assert.deepEqual(waiting?.exits.map(exit => exit.kind), ['resolve', 'next']);
});

test('a Go case shows every type it matches', async () => {
  const drawn = await interiors('kinds.go', `package p

func kind(v any) string {
	switch v.(type) {
	case int, []string, nil:
		return "a"
	case error:
		return "b"
	}
	return ""
}
`);
  assert.deepEqual(room(drawn, 'kind').steps.filter(step => step.startsWith('branch')), ['branch int', 'branch []string', 'branch nil', 'branch error']);
});

test('assignments run in the order each language evaluates them', async () => {
  const go = await interiors('order.go', 'package p\n\nfunc order(m map[int]int, f, g func() int) {\n\tm[f()] = g()\n}\n');
  assert.deepEqual(room(go, 'order').steps.filter(step => /^(call|write)/.test(step)), ['call f()', 'call g()', 'write m[f()] = g()']);
  const python = await interiors('order.py', 'def order(a, b, v):\n    a.x = b[v()] = v\n');
  assert.deepEqual(room(python, 'order').steps.slice(3), ['read v', 'read a', 'write a.x = b[v()] = v', 'read b', 'call v()', 'write b[v()] = v']);
});

test('Python steps that were once dropped are drawn, and parameter markers are not inputs', async () => {
  const drawn = await interiors('steps.py', `def local():
    import json
    return json


def message(q):
    f"{q.run()}"


def documented():
    "Only words."
    return 1


def lazily(items):
    return (item async for item in items())


def marked(a, /, b, *, c):
    return a
`);
  assert.equal(room(drawn, 'local').steps[0], 'operation import json');
  assert.ok(room(drawn, 'message').steps.includes('call q.run()'));
  assert.deepEqual(room(drawn, 'documented').steps, ['operation 1', 'return return 1']);
  assert.ok(room(drawn, '<generator>').steps.some(step => step.startsWith('await async for')));
  assert.deepEqual(room(drawn, 'marked').steps.filter(step => step.startsWith('input')), ['input a', 'input b', 'input c']);
});

test('every language says that calls resolve only within one file', async () => {
  for (const path of ['queue.rs', 'jobs.py', 'pool.go']) {
    const { file } = await interiors(path, await readFile(join(fixtures, path), 'utf8'));
    assert.ok(file.limitations.some(reason => /only within this file/.test(reason)), path);
  }
});

// Generated code can nest far deeper than people write. Indexing one such file
// must leave the engine running, so the reader can say the body is too deep.
test('a deeply nested file is indexed without stopping the engine', async () => {
  const { spawnSync } = await import('node:child_process');
  const script = `const { CodeEngine } = require(process.argv[1]);
    const [path, source] = [process.argv[2], process.argv[3]];
    const engine = new CodeEngine('deep', 'fixture');
    engine.index([{ path, source }]).then(() => engine.syntax(path)).then(() => engine.close());`;
  const depth = 3000;
  const nested: [string, string][] = [
    ['deep.py', 'def deep():\n    return ' + '('.repeat(depth) + 'x' + ' + 1)'.repeat(depth) + '\n'],
    ['deep.rs', 'fn deep() -> u32 { ' + '('.repeat(depth) + '1' + ' + 1)'.repeat(depth) + ' }\n'],
    ['deep.go', 'package d\n\nfunc deep() int { return ' + '('.repeat(depth) + '1' + ' + 1)'.repeat(depth) + ' }\n'],
  ];
  for (const [path, source] of nested) {
    const run = spawnSync(process.execPath, ['-e', script, nativeAddon, path, source], { encoding: 'utf8', timeout: 120_000 });
    assert.deepEqual([run.signal, run.status], [null, 0], path + ' ' + run.stderr.slice(0, 300));
  }
});
