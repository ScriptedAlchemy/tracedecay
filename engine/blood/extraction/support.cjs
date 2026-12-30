// Reads files through the test program and names what it prints. Lines and
// columns count from zero, and columns count bytes.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { availableParallelism } = require('node:os');
const { join, resolve } = require('node:path');

const program = process.env.TRACEDECAY_EXTRACTION;
assert.ok(program, 'Set TRACEDECAY_EXTRACTION to the Bazel-built //engine/blood:extract');

/** One running program. It answers its requests in order. */
class Program {
  waiting = [];

  constructor() {
    this.child = spawn(resolve(program), { stdio: ['pipe', 'pipe', 'inherit'] });
    let chunks = [];
    let size = 0;
    let end = 0;
    this.child.stdout.on('data', chunk => {
      chunks.push(chunk);
      size += chunk.length;
      while (size > 0 && size >= end) {
        const held = Buffer.concat(chunks);
        const line = held.indexOf('\n');
        end = line < 0 ? 0 : line + 1 + Number(held.subarray(0, line));
        chunks = [held];
        if (line < 0 || size < end) break;
        this.waiting.shift().resolve(held.toString('utf8', line + 1, end));
        chunks = [held.subarray(end)];
        size -= end;
        end = 0;
      }
      if (this.waiting.length === 0) this.child.unref();
    });
    this.child.on('exit', (code, signal) => {
      programs.delete(this);
      for (const { reject } of this.waiting.splice(0)) reject(new Error(`the program ended with ${signal ?? code}`));
    });
    for (const stream of [this.child.stdin, this.child.stdout]) stream.unref();
    programs.add(this);
  }

  ask(request) {
    this.child.ref();
    this.child.stdin.write(request);
    return new Promise((resolve, reject) => this.waiting.push({ resolve, reject }));
  }
}

// Tests that wait for each answer share one program. Only requests made at the
// same time start more.
const programs = new Set();
const PROGRAMS = Math.min(8, availableParallelism());

function idle() {
  const [first] = [...programs].sort((a, b) => a.waiting.length - b.waiting.length);
  return first && (first.waiting.length === 0 || programs.size >= PROGRAMS) ? first : new Program();
}

const MODES = { rows: 0, declarations: 1, syntax: 2, languages: 3 };

async function ask(mode, path, source) {
  const [name, text] = [Buffer.from(path), Buffer.from(source)];
  const request = Buffer.concat([Buffer.from(`${MODES[mode]} ${name.length} ${text.length}\n`), name, text]);
  const answer = JSON.parse(await idle().ask(request));
  assert.equal(answer.trap, undefined, `reading ${path} trapped`);
  if (answer.refused) throw new Error(answer.refused);
  return answer;
}

const SPACES = ['value', 'type', 'side_effect'];
const SCOPES = { 0: null, 2: 'crate', 3: 'super', 4: 'self' };
const GLOBS = [null, 'block', 'inline_module'];
const METHODS = { 90: 'field', 91: 'named', 92: 'empty', 93: 'generic', 94: 'receiver', 95: 'method', 96: 'promotes', 97: 'embeds' };

const named = (table, code) => {
  assert.ok(code in table, `unknown code ${code}`);
  return table[code];
};

/** The types that `text` spells: a word for plain text, `{ local }` or `{ package, name }` for a name. */
function goTypes(text, tokens) {
  const bytes = Buffer.from(text);
  const part = (from, to) => bytes.toString('utf8', from, to);
  const types = [[]];
  let start = 0;
  for (let i = 0; i < tokens.length; i += 3) {
    const [tag, middle, end] = tokens.slice(i, i + 3);
    assert.ok(end >= start && end <= bytes.length && (tag === 3) === (middle > 0), 'malformed Go tokens');
    if (tag === 0) types.push([]);
    else if (tag === 1) types.at(-1).push(part(start, end));
    else if (tag === 2) types.at(-1).push({ local: part(start, end) });
    else types.at(-1).push({ package: part(start, middle), name: part(middle, end) });
    start = end;
  }
  assert.deepEqual([start, types.pop()], [bytes.length, []], 'malformed Go tokens');
  return types;
}

function method(row) {
  const kind = named(METHODS, row.kind);
  const { node, name } = row;
  if (['named', 'empty', 'generic'].includes(kind)) return { node, kind };
  if (kind === 'field') return { node, kind, name };
  const types = goTypes(row.text, row.tokens);
  if (kind === 'promotes' || kind === 'embeds') {
    assert.equal(types.length, 1, 'one embedded type');
    return { node, kind, embedded: types[0] };
  }
  const shape = { name, params: types.slice(0, row.parameters), results: types.slice(row.parameters) };
  return kind === 'receiver' ? { node, kind, type: row.receiver, ...shape, generic: row.generic } : { node, kind, ...shape };
}

function type({ node, kind, name, imported, flag, start_byte: startByte, end_byte: endByte }) {
  switch (kind) {
    case 109: return { node, kind: 'instance_method' };
    case 110: return { node, kind: 'returns', name, promise: flag };
    case 111: return { node, kind: 'receiver', by: 'named', name, constructor: flag, startByte, endByte };
    case 112: return { node, kind: 'receiver', by: 'factory', name, startByte, endByte };
    case 113: return { node, kind: 'receiver', by: 'module', name, imported, startByte, endByte };
    default: throw new Error(`unknown TypeScript row ${kind}`);
  }
}

const position = (line, column) => `${line}:${column}`;

/** What the parser and the visitors found in one file, before anything is resolved. */
class Extraction {
  constructor(path, rows) {
    this.path = path;
    this.language = rows.language;
    this.nodes = rows.nodes.map(row => ({
      id: row.id, kind: row.kind, name: row.name, qualifiedName: row.qualified_name, signature: row.signature,
      parent: row.parent, visibility: row.visibility, async: row.async_fn, startLine: row.start_line,
      startColumn: row.start_column, endLine: row.end_line, endColumn: row.end_column, attrsLine: row.attrs_line,
    }));
    this.edges = rows.edges;
    this.references = rows.references.map(row => ({ ...row, glob: named(GLOBS, row.glob) }));
    this.imports = rows.imports.map(row => {
      const space = named(SPACES, row.space);
      return {
        module: row.module, imported: space === 'side_effect' ? null : row.imported,
        local: space === 'side_effect' || row.glob ? null : row.local, space, relative: row.relative, public: row.public,
        glob: row.glob, scope: row.restriction === 5 ? { module: row.scope } : named(SCOPES, row.restriction),
        startByte: row.start_byte, endByte: row.end_byte, line: row.line, column: row.column,
      };
    });
    this.arities = rows.arities;
    this.methods = rows.methods.map(method);
    this.types = rows.types.map(type);
    this.errors = rows.errors;
    this.lost = rows.lost;
    this.visits = rows.visits;
    this.heapBytes = rows.heap_bytes;
  }

  /** The nodes of these kinds, in order. */
  all(...kinds) { return this.nodes.filter(node => kinds.includes(node.kind)); }

  names(...kinds) { return this.all(...kinds).map(node => node.name); }

  /** The first node with this name. A misspelled name fails. */
  node(name, kind) {
    const found = this.nodes.find(node => node.name === name && (!kind || node.kind === kind));
    assert.ok(found, `missing ${kind ?? 'node'} ${name}`);
    return found;
  }

  /** The node with this ID. An unknown one fails. */
  owner(id) {
    const found = this.nodes.find(node => node.id === id);
    assert.ok(found, `${id} is not a node of ${this.path}`);
    return found;
  }

  /** Edges of `kind` as names of their ends. Both ends must be nodes of this file. */
  pairs(kind) {
    return this.edges.filter(edge => edge.kind === kind)
      .map(edge => [this.owner(edge.source).name, this.owner(edge.target).name]);
  }

  /** Names that references of `kind` state, optionally those of one owner. */
  refs(kind, owner) {
    return this.references.filter(row => row.kind === kind && (!owner || row.source === owner.id)).map(row => row.name);
  }

  calls(owner) { return this.refs('calls', owner); }

  /** `[kind, name, first line, calls]` of every node that owns calls, by line. */
  callsByOwner() {
    return this.nodes.map(node => [node.kind, node.name, node.startLine, this.calls(node)])
      .filter(([, , , calls]) => calls.length > 0).sort((a, b) => a[2] - b[2]);
  }

  /** Blood must read the source in place. A copy of it, or of a large item, breaks the limit. */
  assertBorrowed(limit = HEAP_LIMIT) {
    assert.ok(this.heapBytes < limit, `${this.path} took ${this.heapBytes} bytes, and the limit is ${limit}`);
  }

  /**
   * Every row, short enough to write out in a test. Nodes are named by their
   * qualified names, with `@line:column` where several share one. Tables without
   * rows are left out, so a comparison also fails on a table that should be empty.
   *
   * - node: kind, qualified name, name, visibility, span, signature, then
   *   `async`, `parent` and an `attrsLine` before the first line
   * - edge: kind, both ends, line
   * - reference: kind, owner, name, position, then arguments and glob
   * - import: module, imported name, local name, space, bytes, position, then
   *   `relative`, `public`, `glob` and `scope` where they hold
   * - arity, method and type row: node, then the row
   */
  everything() {
    const same = Map.groupBy(this.nodes, node => node.qualifiedName);
    const name = id => {
      const node = this.nodes.find(node => node.id === id);
      if (!node) return id;
      const { qualifiedName, startLine, startColumn } = node;
      return same.get(qualifiedName).length === 1 ? qualifiedName : `${qualifiedName}@${position(startLine, startColumn)}`;
    };
    const own = ({ node, ...row }) => [name(node), row];
    const tables = {
      nodes: this.nodes.map(node => {
        assert.ok(ids(this.path, node).includes(node.id), `${node.qualifiedName} has the ID ${node.id}`);
        const more = {
          ...(node.async && { async: true }), ...(node.parent && { parent: name(node.parent) }),
          ...(node.attrsLine !== node.startLine && { attrsLine: node.attrsLine }),
        };
        const span = `${position(node.startLine, node.startColumn)}-${position(node.endLine, node.endColumn)}`;
        return [node.kind, node.qualifiedName, node.name, node.visibility, span, node.signature,
          ...(Object.keys(more).length ? [more] : [])];
      }),
      edges: this.edges.map(edge => [edge.kind, name(edge.source), name(edge.target), edge.line]),
      references: this.references.map(row => [row.kind, name(row.source), row.name, position(row.line, row.column),
        ...(row.arguments === null ? [] : [row.arguments]), ...(row.glob ? [row.glob] : [])]),
      imports: this.imports.map(({ module, imported, local, space, startByte, endByte, line, column, ...flags }) => {
        const more = Object.fromEntries(Object.entries(flags).filter(([, value]) => value));
        return [module, imported, local, space, `${startByte}-${endByte}`, position(line, column),
          ...(Object.keys(more).length ? [more] : [])];
      }),
      arities: this.arities.map(own), methods: this.methods.map(own), types: this.types.map(own),
      errors: this.errors, lost: this.lost ? [this.lost] : [],
    };
    return Object.fromEntries(Object.entries(tables).filter(([, rows]) => rows.length > 0));
  }
}

/**
 * The IDs that a node may have. One that follows other text on its line has its
 * column in the ID. An attribute above it gives the ID its line.
 */
function ids(path, { kind, name, signature, startLine, startColumn, attrsLine }) {
  const file = kind === 'file' ? name : path;
  const places = [startLine, `${startLine}:${startColumn}`, attrsLine];
  return [name, signature].flatMap(text => places.map(place =>
    `${kind}:${createHash('sha256').update(`${file}:${kind}:${text}:${place}`).digest('hex').slice(0, 32)}`));
}

/** Reads a file. `declarations` leaves out the calls of TypeScript. A refused parse rejects with its reason. */
async function read(path, source, { declarations = false } = {}) {
  return new Extraction(path, await ask(declarations ? 'declarations' : 'rows', path, source));
}

/** The syntax tree of a source as `{ kind, field, named, startByte, endByte, end }` rows, where `end` is the row after the subtree. */
async function syntax(language, source) {
  const { state, names, nodes } = await ask('syntax', language, source);
  const rows = Array.from({ length: nodes.length / 5 }, (_, i) => {
    const [kind, field, startByte, endByte, end] = nodes.slice(i * 5, i * 5 + 5);
    return { kind: names[kind >> 1], named: kind % 2 === 1, field: names[field], startByte, endByte, end };
  });
  return { state, rows };
}

/** Every registered language as `{ name, extensions }`. */
const languages = () => ask('languages', '', '');

/** Reads a file that must have no errors. */
async function extract(path, source, options) {
  const file = await read(path, source, options);
  assert.deepEqual(file.errors, [], path);
  return file;
}

// A small declaration after 1.5 MB of padding took 1.5 to 3.2 KB. This is 2.5 times the most.
const HEAP_LIMIT = 8 * 1024;

/** `item` after 1.5 MB of padding, and the number of padding lines. Each starts with `prefix`. */
function padded(prefix, item) {
  const lines = Math.floor((1_500_000 - item.length) / 961);
  return { source: (prefix + ' '.repeat(960 - prefix.length) + '\n').repeat(lines) + item, lines };
}

/**
 * The path starts at the working directory, like that of the program: on Windows, Node resolves Bazel's links, so
 * `__dirname` is outside the runfiles.
 */
const FIXTURES = resolve('tests/fixtures');

/** Extracts `tests/fixtures/<name>`. */
const fixture = name => extract(name, readFileSync(join(FIXTURES, name), 'utf8'));

module.exports = { FIXTURES, extract, fixture, languages, padded, read, syntax };
