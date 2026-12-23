import { createHash } from 'node:crypto';
import { callBinding, reaches } from './callLink.mjs';
import { flowGraph, TooLarge } from './graph.mjs';
import { languages } from './languages.mjs';

/** @typedef {import('../../src/workspaces/agents/squad/village/program.ts').Definition} Definition */

// One huge or odd file must not hold the reader. A definition is drawn whole
// or not at all, and every one left out says why.
const maxMilliseconds = 4_000;
const maxTextBytes = 5 * 1024 * 1024;
// A finalizer is drawn once per completion, so nested ones multiply. The
// largest hand-written functions stay far below this.
const maxOperations = 20_000;
const columns = 5;

const withinFile = 'Calls are matched only within this file. A call into another file is unresolved here.';
const staticAuthorities = new Set(['syntax_exact', 'name_resolved', 'compiler_or_lsp_resolved']);

/** A node of the engine's flat syntax rows. Children are read on demand. */
class Syntax {
  constructor(tree, row, parent) {
    const at = row * columns, { nodes, names } = tree;
    this.tree = tree;
    this.row = row;
    this.parent = parent;
    this.named = (nodes[at] & 1) === 1;
    this.kind = names[nodes[at] >>> 1];
    this.field = names[nodes[at + 1]];
    this.start = nodes[at + 2];
    this.end = nodes[at + 3];
  }

  /** Every child, with keywords and operators. Comments and joined lines are never syntax to run. */
  get parts() {
    if (!this.known) {
      this.known = [];
      const { nodes } = this.tree;
      for (let row = this.row + 1; row < nodes[this.row * columns + 4]; row = nodes[row * columns + 4]) {
        const node = new Syntax(this.tree, row, this);
        if (!node.named || !/comment|^line_continuation$/.test(node.kind)) this.known.push(node);
      }
    }
    return this.known;
  }

  get children() { return this.parts.filter(node => node.named); }
  get text() { return this.tree.source.toString('utf8', this.start, this.end); }
  child(field) { return this.parts.find(node => node.field === field); }
  all(field) { return this.parts.filter(node => node.field === field); }
  has(token) { return this.parts.some(node => !node.named && node.kind === token); }
}

/** A stretch of source that is not one node, with the reference it touches. */
export const stretch = (node, { end = node.end, target } = {}) => ({ start: node.start, end, target });

function lineIndex(source) {
  const starts = [0];
  for (let i = source.indexOf(10); i >= 0; i = source.indexOf(10, i + 1)) starts.push(i + 1);
  return offset => {
    let low = 0, high = starts.length;
    while (low + 1 < high) {
      const middle = (low + high) >>> 1;
      if (starts[middle] <= offset) low = middle;
      else high = middle;
    }
    return low + 1;
  };
}

function anonymous(node, language) {
  let value = node, parent = node.parent;
  while (parent && language.transparent.has(parent.kind)) [value, parent] = [parent, parent.parent];
  if (!parent) return;
  const name = parent.child('name') ?? parent.child('pattern') ?? parent.child('left');
  const holds = [parent.child('value'), parent.child('right')].some(held => held?.row === value.row);
  if (holds && name && name.end - name.start < 80) return { name: name.text, kind: 'closure' };
  if (!language.argumentLists.has(parent.kind)) return;
  const callee = parent.parent && language.calleeName(parent.parent);
  const index = parent.children.findIndex(child => child.row === value.row);
  if (callee) return { name: `<callback ${callee.text} #${index + 1}>`, kind: 'callback' };
}

/**
 * Find every body that runs, and give each the native declaration it belongs
 * to. A body the engine names no symbol for gets an address of its own.
 */
function findRooms(root, language, path, symbols) {
  const byName = Map.groupBy(symbols, ({ row }) => row.name);
  const claimed = new Set();
  const ordinals = new Map();
  const rooms = new Map();

  function claim(node, spec) {
    let best;
    for (const symbol of spec.at && byName.get(spec.name) || []) {
      const { row } = symbol;
      if (claimed.has(row.id) || row.startByte > spec.at.start || row.endByte < spec.at.end) continue;
      if (!best || row.endByte - row.startByte < best.row.endByte - best.row.startByte) best = symbol;
    }
    if (best) claimed.add(best.row.id);
    return best?.definition;
  }

  // Each name a scope binds, with the declarations that bind it. Any other
  // binding, such as a parameter or an assignment, is recorded as undefined.
  const bind = (scope, name, declaration) => {
    if (!scope.binds.has(name)) scope.binds.set(name, []);
    scope.binds.get(name).push(declaration);
  };
  const file = { binds: new Map(), outer: undefined };
  const stack = [[root, file]];
  while (stack.length) {
    const [node, outer] = stack.pop();
    // A keyword can share its node's kind, as `lambda` does.
    if (!node.named) continue;
    let frame = outer;
    const found = language.room(node);
    if (found) {
      const spec = { ...found, ...(!found.name && (anonymous(node, language) ?? { name: `<${found.kind}>` })) };
      let definition = claim(node, spec);
      const within = outer.definition;
      if (!definition) {
        const owner = within ? [within.owner, within.name].filter(Boolean).join('.') : '';
        const address = JSON.stringify([path, owner, spec.kind, spec.name]);
        const ordinal = (ordinals.get(address) ?? 0) + 1;
        ordinals.set(address, ordinal);
        definition = { id: 'def-' + createHash('sha256').update(address + ordinal).digest('hex').slice(0, 32),
          name: spec.name, kind: spec.kind, owner, exported: false, added: true };
      }
      frame = { node, definition, spec, binds: spec.shares ? outer.binds : new Map(), outer };
      rooms.set(node.row, frame);
    }
    const declares = language.bindsOutside(node);
    for (const name of language.binds(node)) bind(declares ? outer : frame, name, declares ? node : undefined);
    for (const name of language.unbinds?.(node) ?? []) (frame.unbound ??= new Set()).add(name);
    for (let i = node.parts.length; i-- > 0;) stack.push([node.parts[i], frame]);
  }
  return { rooms, file };
}

function drawRoom(frame, shared) {
  const { node, definition, spec } = frame;
  const { language, source, lineAt, rooms, imports, calls, file } = shared;

  function site(syntax, end = syntax.end) {
    shared.spend(end - syntax.start);
    const text = source.toString('utf8', syntax.start, end).trimEnd();
    if (!text) return;
    shared.steps.push({ start: syntax.start, end: syntax.end, frame, macro: syntax.kind === 'macro_invocation' });
    return { text, line: lineAt(syntax.start), endLine: lineAt(syntax.start + Buffer.byteLength(text) - 1) };
  }

  function lookup(name) {
    if (frame.unbound?.has(name)) return { reference: file.binds.has(name) ? 'module' : 'captured' };
    if (frame.binds !== file.binds && frame.binds.has(name)) {
      // A block-scoped name can start after an earlier use of the file's own.
      return { reference: language.blockScoped && file.binds.has(name) ? 'unknown' : 'local' };
    }
    for (let at = frame; at.spec && !at.spec.closed; at = at.outer) {
      const { outer } = at;
      if (outer.binds !== file.binds && !outer.spec?.hidden && outer.binds.has(name)) return { reference: 'captured' };
    }
    if (imports.has(name)) {
      const externalModule = language.external(imports.get(name).module);
      return { reference: 'module', ...(externalModule && { externalModule }) };
    }
    return { reference: file.binds.has(name) ? 'module' : 'unknown' };
  }

  /** Whether a parameter, a local or an import between here and the file binds this name. */
  function hidden(name) {
    for (let at = frame; at.spec; at = at.outer)
      if (at.binds !== file.binds && (at === frame || !at.spec.hidden) && at.binds.has(name)) return true;
    return false;
  }

  /** Whether the file binds this name to the declaration, and to nothing else that a call could mean. */
  function declaredAs(name, id) {
    // Rust's `Self(…)` builds the type around it, which the engine has already found.
    if (name === language.ownType) return true;
    const bound = file.binds.get(name)?.filter(node => !node || !language.uncallable?.has(node.kind));
    const row = shared.symbols.get(id), named = bound?.length === 1 && bound[0]?.child('name');
    return Boolean(row && named) && row.name === name && row.startByte <= named.start && named.end <= row.endByte;
  }

  function classify(syntax) {
    const target = syntax.target ?? syntax;
    if (language.members.has(target.kind)) return { reference: 'member' };
    if (language.names.has(target.kind)) return lookup(target.text);
    const seen = new Set([...language.targets(target)].map(name => lookup(name).reference));
    return { reference: seen.size === 1 ? [...seen][0] : 'unknown' };
  }

  const declares = name => file.binds.has(name) || imports.has(name) || lookup(name).reference !== 'unknown';

  /** Where a callee's name comes from, when its first part is imported and not shadowed. */
  function origin(callee) {
    const path = language.path(callee);
    if (!path) return;
    const imported = imports.get(path[0]);
    if (!imported) return declares(path[0]) ? undefined : language.root?.(path);
    if (lookup(path[0]).reference === 'module') return { module: imported.module, path: [imported.path, ...path.slice(1)] };
  }

  function binding(name, callee) {
    const edges = calls.get(name.start + ':' + name.end) ?? [];
    const bare = language.names.has(name.kind) && (name.row === callee?.row || name.parent.kind === 'generic_function');
    const targets = [...Map.groupBy(edges, edge => edge.target)].map(([id, links]) => ({ id, links,
      declared: declaredAs(name.text, id), proven: links.some(edge => staticAuthorities.has(edge.authority)) }));
    const possible = targets.filter(target => reaches(bare, hidden(name.text), target.declared));
    // A refused link is settled too, so no list offers it.
    for (const target of targets)
      if (possible.length === 1 || !possible.includes(target)) for (const edge of target.links) shared.settled.add(edge);
    const link = callBinding(possible.length, possible[0]?.proven ?? false);
    if (link !== 'unresolved') return { target: possible[0].id, binding: link };
    if (possible.length) return { binding: link };
    const from = callee && origin(callee);
    const externalModule = from && language.external(from.module);
    return { binding: 'unresolved', ...(externalModule && { externalModule }) };
  }

  const graph = flowGraph(definition, site, classify, maxOperations);
  const { block, edge, emit, opaque, merge, fork } = graph;

  function visit(node, at, context) {
    if (!at || !node) return at;
    const room = rooms.get(node.row);
    if (room && room !== frame) return (language.define ?? bindRoom)(flow, node, at, context, room);
    if (node.kind === 'ERROR' || node.kind === 'MISSING')
      return opaque(at, node, 'The parser could not read some of this syntax.');
    const handler = language.handlers[node.kind];
    return handler ? handler(flow, node, at, context) :
      opaque(at, node, `'${node.kind}' is an unresolved boundary.`);
  }

  function bindRoom(_, node, at, _context, room) {
    emit(at, 'closure', node, { target: room.definition.id });
    return at;
  }

  function all(nodes, at, context) {
    for (const node of nodes) at = visit(node, at, context);
    return at;
  }

  /** A call resolves only when the graph has an edge at this callee's name. */
  function call(at, node, callee, context, extra) {
    if (!at) return at;
    const name = callee && language.calleeName(node, callee);
    const from = callee && origin(callee);
    const role = extra?.role ?? (from && language.holder(from.path));
    emit(at, 'call', node, { ...(name ? binding(name, callee) : { binding: 'unresolved' }), ...(role && { role }) });
    return language.throws ? graph.mayThrow(at, context) : at;
  }

  function write(at, node, target, end) {
    if (at) emit(at, 'write', stretch(node, { end, target }));
    return at;
  }

  /** Suspension with no rejection path of its own. */
  function pause(at, node, extra) {
    emit(at, 'await', node, extra);
    const resumed = block();
    edge(at, resumed, 'resolve');
    return resumed;
  }

  function jump(at, node, label, kind, context) {
    const scope = label ? context.labels?.get(label.text) : context;
    const destination = scope?.[kind];
    if (!destination) return opaque(at, node, 'A control transfer has no destination in this body.');
    emit(at, 'operation', node);
    edge(at, destination(), kind === 'continueTo' ? 'repeat' : 'next');
    return null;
  }

  /** A block that exists only once something reaches it. */
  function landing() {
    let entry;
    return Object.defineProperty(() => entry ??= block(), 'reached', { get: () => entry ?? null });
  }

  function labelled(context, label, scope) {
    return { ...context, ...scope,
      ...(label && { labels: new Map(context.labels).set(label.text, scope) }) };
  }

  /**
   * test: returns [body, exit] from the loop head, or [body] for an endless one.
   * step: runs between iterations. otherwise: runs when the test ends the loop.
   */
  function loop(at, context, { label, test, body, step, otherwise, postTest }) {
    if (!at) return at;
    const done = landing();
    const head = block();
    const next = postTest || step ? block() : head;
    const inner = labelled(context, label, { breakTo: done, continueTo: () => next });
    if (postTest) {
      edge(at, head);
      const end = body(head, inner);
      if (end) edge(end, next);
      const [again, stop] = test(next);
      edge(again, head, 'repeat');
      return merge(stop, done.reached);
    }
    edge(at, head);
    const [enter, stop] = test(head);
    const end = body(enter, inner);
    if (end) edge(end, next, next === head ? 'repeat' : 'next');
    if (step) {
      const repeated = step(next);
      if (repeated) edge(repeated, head, 'repeat');
    }
    return merge(stop && otherwise ? otherwise(stop) : stop, done.reached);
  }

  /** Try each arm in order. An arm returns [entry, next]; no next ends the search. */
  function choose(at, arms) {
    const ends = [];
    for (const arm of arms) {
      if (!at) break;
      const { entry, next, run } = arm(at);
      ends.push(run(entry));
      at = next;
    }
    return merge(...ends, at);
  }

  function shortCircuit(at, node, left, right, enterOnTrue, context) {
    at = visit(left, at, context);
    if (!at) return at;
    const [yes, no] = fork(at, node);
    return merge(visit(right, enterOnTrue ? yes : no, context), enterOnTrue ? no : yes);
  }

  /** Evaluate the parts, then the whole. */
  function compose(at, node, parts, context) {
    at = all(parts, at, context);
    if (at) emit(at, 'operation', node);
    return at;
  }

  const flow = { ...graph, visit, all, call, write, pause, jump, landing, labelled, loop, choose, shortCircuit, compose,
    frame, declares, imported: name => imports.has(name), isRoom: node => rooms.has(node.row) && rooms.get(node.row) !== frame,
    visit3: (_, node, at, context) => visit(node, at, context),
    labelOf: node => node.parent.kind === 'labeled_statement' ? node.parent.child('label') : undefined };
  graph.draw(entry => language.enter(flow, node, entry, spec));
  return definition;
}

/** Why each declaration without a station has none. */
function explainSigns(declarations, steps) {
  const macros = steps.filter(step => step.macro);
  steps.sort((a, b) => a.start - b.start);
  for (const { definition, row } of declarations) {
    if (definition.limitations.length || definition.blocks.some(block => block.operations.length)) continue;
    let low = 0, high = steps.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (steps[middle].start < row.startByte) low = middle + 1;
      else high = middle;
    }
    let runsOutside = false;
    for (; !runsOutside && steps[low]?.start < row.endByte; low++) {
      const { definition: room, node } = steps[low].frame;
      runsOutside = room !== definition && node.start <= row.startByte && row.startByte < node.end;
    }
    definition.limitations = [definition.blocks.length ? 'This body is empty. There is nothing to run.' :
      runsOutside ? 'This runs as part of the code around it. Its steps are in that room.' :
      macros.some(({ start, end }) => start < row.startByte && row.endByte <= end) ?
        'This is written inside a macro that is not expanded. What it runs is unknown.' :
        'This declaration has no body to run. Only its name and place are shown.'];
  }
}

/**
 * Give each executable declaration of one verified file its operation graph.
 * `declarations` pairs the reader's definitions with their native rows, and
 * `relations` are the graph's own edges in this file.
 */
export function syntaxInteriors({ path, source, language: id, syntax, declarations, relations }) {
  const language = languages[id];
  if (!language) return;
  const tree = { ...syntax, source };
  const root = new Syntax(tree, 0);
  const deadline = performance.now() + maxMilliseconds;
  let text = 0;
  const { rooms, file } = findRooms(root, language, path, declarations);
  const shared = {
    language, source, rooms, file, lineAt: lineIndex(source), imports: language.imports(root), settled: new Set(), steps: [],
    symbols: new Map(declarations.map(({ row }) => [row.id, row])),
    calls: Map.groupBy(relations.filter(edge => edge.kind === 'calls'), edge => edge.startByte + ':' + edge.endByte),
    // Nested expressions repeat their source at every level, so one body can pass the limit on its own.
    spend(bytes) {
      text += bytes;
      if (text > maxTextBytes) throw new TooLarge('This body repeats more source text than this file can show. None of its steps are shown.');
    },
  };
  const added = [];
  const limitations = new Set();
  for (const frame of rooms.values()) {
    const { definition, node, spec } = frame;
    if (definition.added || spec.span) {
      const from = spec.span?.[0] ?? node, to = spec.span?.[1] ?? node;
      definition.line = shared.lineAt(from.start);
      definition.endLine = Math.max(definition.line, shared.lineAt(Math.max(to.end - 1, 0)));
    }
    definition.blocks = [];
    if (definition.added) {
      delete definition.added;
      added.push(definition);
    }
    if (performance.now() > deadline) {
      definition.limitations = ['This file reached the interior time limit. This body was not analyzed.'];
      limitations.add('Some bodies were not analyzed because the file reached the interior time limit.');
      continue;
    }
    const spent = text, steps = shared.steps.length;
    drawRoom(frame, shared);
    // An emptied room keeps no text, and leaves room for the bodies after it.
    if (!definition.blocks.length) {
      text = spent;
      shared.steps.length = steps;
    }
  }
  explainSigns(declarations, shared.steps);
  if (root.kind === 'ERROR' || syntax.names.includes('ERROR') || syntax.names.includes('MISSING'))
    limitations.add('The parser could not read part of this file. Unread syntax is an explicit boundary.');
  return { added, settled: shared.settled, limitations: [...limitations, withinFile, ...language.limitations] };
}

export const interiorLanguages = Object.keys(languages);
