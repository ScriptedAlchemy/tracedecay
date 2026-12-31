import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from '@rstest/core';
import { directoryFor, type SourceFile } from '../../../../dashboard/src/workspaces/agents/squad/village/program.ts';
import { nativeAddon } from '../engineResources.mjs';

type NativeInteriors = {
  index(files: { path: string; source: string }[]): Promise<unknown>;
  roomProgram(path: string): Promise<string[]>;
  syntax(path: string): Promise<{ state: string }>;
  close(): void;
};
const { CodeEngine }: { CodeEngine: new (project: string, owner: string) => NativeInteriors } = createRequire(import.meta.url)(nativeAddon);
const fixtures = join(import.meta.dirname, '../interiors');

/** One file through the packaged engine. */
async function interiors(path: string, source: string) {
  const engine = new CodeEngine('interiors', 'fixture');
  try {
    await engine.index([{ path, source }]);
    const [described] = await engine.roomProgram(path);
    assert.ok(described);
    const file: SourceFile = JSON.parse(described);
    assert.equal(file.digest, createHash('sha256').update(source).digest('hex'));
    file.definitions.sort((a, b) => a.line - b.line || b.endLine - a.endLine);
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

const callsIn = (drawn: Interior, name: string) => room(drawn, name).operations.filter(operation => operation.kind === 'call')
  .map(({ text, binding, target }) => [text, binding, target && drawn.byId.get(target)!.definition.line]);

test("Rust's Self builds the type around it", async () => {
  const drawn = await interiors('own.rs', 'struct Id(u8);\n\nimpl Id {\n    fn first() -> Self { Self(1) }\n}\n');
  assert.deepEqual(callsIn(drawn, 'first'), [['Self(1)', 'resolved', 1]]);
});

test('a with statement joined across lines opens every manager', async () => {
  const drawn = await interiors('joined.py', 'def copy(a, b):\n    with open(a) as source, \\\n         open(b) as target:\n        target.write(source)\n');
  assert.deepEqual(room(drawn, 'copy').steps.filter(step => step.startsWith('call')), ['call open(a)', 'call open(b)', 'call target.write(source)']);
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
    engine.index([{ path, source }]).then(() => engine.syntax(path)).then(() => engine.roomProgram(path)).then(() => engine.close());`;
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
