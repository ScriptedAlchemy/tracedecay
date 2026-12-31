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
    let text = '';
    this.child.stdout.setEncoding('utf8').on('data', chunk => {
      const lines = chunk.split('\n');
      lines[0] = text + lines[0];
      text = lines.pop();
      for (const line of lines) this.waiting.shift().resolve(line);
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

/** Sends one request, see `td_extraction`. */
async function ask(mode, name, source) {
  const answer = JSON.parse(await idle().ask(
    `${mode} ${Buffer.byteLength(name)} ${Buffer.byteLength(source)}\n${name}${source}`));
  assert.equal(answer.trap, undefined, `reading ${name} trapped`);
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

function type({ node, kind, name, imported, flag, startByte, endByte }) {
  switch (kind) {
    case 109: return { node, kind: 'instance_method' };
    case 110: return { node, kind: 'returns', name, promise: flag };
    case 111: return { node, kind: 'receiver', by: 'named', name, constructor: flag, ...(imported === 'this' && { this: true }), startByte, endByte };
    case 112: return { node, kind: 'receiver', by: 'factory', name, startByte, endByte };
    case 113: return { node, kind: 'receiver', by: 'module', name, imported, startByte, endByte };
    case 115: return { node, kind: 'receiver', by: 'property', name, property: imported, startByte, endByte };
    default: throw new Error(`unknown TypeScript row ${kind}`);
  }
}

function binding({ space: code, restriction, scope, ...row }) {
  const space = named(SPACES, code);
  if (space === 'side_effect') row.imported = null;
  if (space === 'side_effect' || row.glob) row.local = null;
  return { ...row, space, scope: restriction === 5 ? { module: scope } : named(SCOPES, restriction) };
}

const position = (line, column) => `${line}:${column}`;

/** The `ExtractionRows` of one file, with words for the codes in them. */
class Extraction {
  constructor(path, rows) {
    Object.assign(this, rows, {
      path,
      references: rows.references.map(row => ({ ...row, glob: named(GLOBS, row.glob) })),
      imports: rows.imports.map(binding),
      methods: rows.methods.map(method),
      types: rows.types.map(type),
    });
  }

  /** The nodes of these kinds, in order. */
  all(...kinds) { return this.nodes.filter(node => kinds.includes(node.kind)); }

  names(...kinds) { return this.all(...kinds).map(node => node.name); }

  /** Compares the names of several kinds, given as `{ kind: names }`. */
  assertNames(kinds) {
    for (const [kind, names] of Object.entries(kinds)) assert.deepEqual(this.names(kind), names, kind);
  }

  /** `[first line, name]` of every node but the file. */
  starts() { return this.nodes.slice(1).map(node => [node.startLine, node.name]); }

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

  /** Names of what the nodes named `owner` contain, in order. */
  members(owner) { return this.pairs('contains').filter(([from]) => from === owner).map(([, name]) => name); }

  /** `[name of the owner, target ID]` of every link and import between files, in order. */
  uses() {
    return this.edges.filter(edge => edge.kind === 'uses').map(edge => [this.owner(edge.source).name, edge.target]);
  }

  /** Names that references of `kind` state, optionally those of one owner. */
  refs(kind, owner) {
    return this.references.filter(row => row.kind === kind && (!owner || row.source === owner.id)).map(row => row.name);
  }

  calls(owner) { return this.refs('calls', owner); }

  /** Calls inside the declarations named `owner`, as `name line:column`. The one around a call must own it. */
  callsWithin(owner) {
    return this.references.filter(row => row.kind === 'calls').flatMap(row => {
      const around = this.nodes.filter(node =>
        node.name === owner && node.startLine <= row.line && row.line <= node.endLine);
      if (around.length === 0) return [];
      assert.deepEqual(around.map(node => node.id), [row.source], `${row.name} belongs to ${owner}`);
      return [`${row.name} ${position(row.line, row.column)}`];
    });
  }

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

/** The ID of a node at `place`: its line, with `:column` where other text comes before it on that line. */
const nodeId = (path, kind, text, place) =>
  `${kind}:${createHash('sha256').update(`${path}:${kind}:${text}:${place}`).digest('hex').slice(0, 32)}`;

/** The ID of the file node of `path`, which is what an import of it or a link to it points at. */
const fileId = path => nodeId(path, 'file', path, 0);

/** The IDs that a node may have. An attribute above it gives the ID its line. */
function ids(path, { kind, name, signature, startLine, startColumn, attrsLine }) {
  const places = [startLine, `${startLine}:${startColumn}`, attrsLine];
  return [name, signature].flatMap(text => places.map(place => nodeId(path, kind, text, place)));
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

const PARTIAL = 'retained parse incomplete: [SyntaxErrors]; first ';

/** Readers of sources at `path` whose parse must be complete, or must name a first error. */
const parsesOf = path => ({
  async complete(source) {
    const file = await read(path, source);
    assert.equal(file.lost, null, source);
    return file;
  },
  async partial(source) {
    const file = await read(path, source);
    assert.ok(file.lost?.startsWith(PARTIAL), `${file.lost} for ${source}`);
    return { file, site: file.lost.slice(PARTIAL.length) };
  },
});

// A small declaration after 1.5 MB of padding took 1.5 to 3.2 KB. This is 2.5 times the most.
const HEAP_LIMIT = 8 * 1024;

/** `item` after 1.5 MB of padding, and the number of padding lines. Each starts with `prefix`. */
function padded(prefix, item) {
  const lines = Math.floor((1_500_000 - item.length) / 961);
  return { source: (prefix + ' '.repeat(960 - prefix.length) + '\n').repeat(lines) + item, lines };
}

/**
 * Reads `item`, one line, after 1.5 MB of padding. The file must have the node that `row` gives for the line of the
 * item and nothing else, and Blood must read it in place.
 */
async function readsInPlace(path, item, row, prefix = ' ') {
  const { source, lines } = padded(prefix, item);
  const file = await extract(path, source);
  const node = row(lines);
  assert.deepEqual(file.everything(), {
    nodes: [['file', path, path, 'public', `0:0-${lines}:0`, null], node],
    edges: [['contains', path, node[1], lines]],
  });
  file.assertBorrowed();
  return file;
}

/**
 * The path starts at the working directory, like that of the program: on Windows, Node resolves Bazel's links, so
 * `__dirname` is outside the runfiles.
 */
const FIXTURES = resolve('tests/fixtures');

/** Extracts `tests/fixtures/<name>`, as if it were at `path`. */
const fixture = (name, path = name) => extract(path, readFileSync(join(FIXTURES, name), 'utf8'));

/**
 * The rooms of one file. `offer` says which declarations every call is linked to: `rooms` each with its name,
 * `rooms-first` only the first of them, and `rooms-guess` that one without static proof.
 */
const drawn = (path, source, offer = 'rooms') => ask(offer, path, source);

module.exports = { FIXTURES, drawn, extract, fileId, fixture, languages, nodeId, padded, parsesOf, read, readsInPlace, syntax };
