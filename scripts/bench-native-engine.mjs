#!/usr/bin/env node
// Time the native graph selector and memory ranking against JavaScript that
// gives the same answers.
//
//   node scripts/bench-native-engine.mjs --addon engine.node [--repo DIR]
//     [--focus PATH ...] [--rounds 3] [--repeats 15] [--out report.json]
//
// Each focus file selects one source sample with the production sampler. Every
// answer is compared before anything is timed. Each arm then runs in its own
// process, in rotating order, so heaps and compiled code are not shared.
// `--rounds 0` compares the answers without timing them.
//
//   native     the shipped addon answers each query
//   transfer   every query copies the graph with `facts()` and joins it in
//              JavaScript, as the reader did before the native walk
//   retained   JavaScript keeps one copied graph and its adjacency lists
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { availableParallelism, cpus, loadavg, totalmem } from 'node:os';
import { performance } from 'node:perf_hooks';
import { setImmediate } from 'node:timers/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import * as Effect from 'effect/Effect';
import { rankedSources } from '../plugin/t3/src/core/codeEngines.mjs';
import { capture } from '../plugin/t3/src/core/workerSources.mjs';
import { decisionCandidates, queryTokens } from '../plugin/t3/src/recall/rank.ts';

const VISIT_LIMIT = 2000;
const GROUP_LIMIT = 20;
const LIMIT = 50;
const DIMENSIONS = 2048;
const BATCH = 32;
const MAX_RANKED = 128;
const arms = { graph: ['native', 'transfer', 'retained'], ranking: ['native', 'javascript'] };
const depths = { symbols: 1, callers: 1, callees: 1, references: 1, impact: 3, tests: 3, affected: 3, path: 6 };
const authorities = ['syntax_exact', 'name_resolved', 'compiler_or_lsp_resolved'];
const undeclared = new Set(['file', 'use', 'annotation_usage', 'include', 'decorator', 'export']);

const { values: options } = parseArgs({ options: {
  addon: { type: 'string' }, repo: { type: 'string', default: resolve(import.meta.dirname, '..') },
  focus: { type: 'string', multiple: true, default: ['plugin/t3/src/server.ts', 'crates/tracedecay-graph-db/src/registry.rs'] },
  rounds: { type: 'string', default: '3' }, repeats: { type: 'string', default: '15' },
  out: { type: 'string' }, child: { type: 'boolean' },
} });
assert.ok(options.addon, 'Pass --addon with a built engine.');
const { CodeEngine, rankBatch } = createRequire(import.meta.url)(resolve(options.addon));
const repo = resolve(options.repo);

// ---- Graph joins ----

const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const compareSpan = (a, b) => a.startByte - b.startByte || a.endByte - b.endByte;
function compareDeclaration(a, b) {
  if (!a.id || !b.id) return Number(!!a.id) - Number(!!b.id);
  return compareSpan(a, b) || compare(a.qualifiedName, b.qualifiedName) || compare(a.kind, b.kind);
}
const comparePlace = (a, b) => a.rank - b.rank || compare(a.path, b.path);
function compareEdge(a, b) {
  return Number(!a.relation) - Number(!b.relation) || comparePlace(a.source, b.source) || compareSpan(a, b) ||
    compareDeclaration(a.source, b.source) || a.authority - b.authority ||
    comparePlace(a.target, b.target) || compareDeclaration(a.target, b.target);
}

// The display rules in selector.rs: a declaration needs a first line that
// starts it and a last line that ends it.
function displaySite(row, { bytes, lines }) {
  const first = lines[row.startLine - 1], last = lines[row.endLine - 1], after = lines[row.endLine];
  if (first === undefined || last === undefined) return null;
  const space = byte => byte === 32 || (byte >= 9 && byte <= 13);
  let start = Math.max(first, row.startByte), end = Math.min(after ?? bytes.length, row.endByte);
  while (start < end && space(bytes[start])) start++;
  while (end > start && space(bytes[end - 1])) end--;
  if (start >= end || start >= (lines[row.startLine] ?? Infinity) || end < last || end >= (after ?? Infinity) ||
      row.name.length > 512 || row.qualifiedName.length > 2048) return null;
  return { start, after: after ?? Infinity };
}
const hasSite = (row, reference) => row.site && reference.startByte > row.startByte && reference.endByte < row.endByte &&
  reference.startByte > row.site.start && reference.startByte < row.site.after;

function prepareGraph(facts, sources) {
  const files = new Map(facts.files.map(file => [file.path, { ...file, file, rank: sources.get(file.path).rank }]));
  const symbols = new Map();
  for (const symbol of facts.symbols) {
    const { rank } = files.get(symbol.path);
    symbols.set(symbol.id, { ...symbol, rank, symbol, ordinal: symbols.size, site: displaySite(symbol, sources.get(symbol.path)) });
  }
  const incoming = new Map(), outgoing = new Map();
  const link = (map, node, edge) => {
    const list = map.get(node);
    if (list) list.push(edge); else map.set(node, [edge]);
  };
  for (const relation of facts.relations) {
    const authority = authorities.indexOf(relation.authority);
    if (authority < 0) continue;
    const { startByte, endByte, kind } = relation;
    const edge = { relation, source: symbols.get(relation.source), target: symbols.get(relation.target), startByte, endByte, authority, kind };
    link(incoming, edge.target, edge);
    link(outgoing, edge.source, edge);
  }
  const statements = new Set();
  let unresolvedImports = false;
  const short = name => name !== undefined && name !== null && name.length <= 512;
  for (const row of facts.imports) {
    unresolvedImports ||= !row.targetPath;
    const source = files.get(row.path), target = symbols.get(row.targetSymbol), module = files.get(row.targetPath);
    if (target && short(row.importedName) && row.importedName) link(incoming, target,
      { source, target, startByte: row.startByte, endByte: row.startByte, authority: -1, kind: 'binding', name: row.importedName });
    const start = row.statementStart;
    if (start === undefined || start === null || statements.has(row.path + '\0' + start)) continue;
    statements.add(row.path + '\0' + start);
    if (module && module !== source) link(incoming, module, { source, target: module, startByte: start, endByte: start,
      authority: -1, kind: 'module', name: short(row.specifier) ? row.specifier : undefined });
  }
  return { facts, files, symbols, incoming, outgoing, unresolvedImports, sorted: new Set() };
}

function walkGraph(graph, adjacency, next, seed, depth, accepts, stop) {
  const via = new Map([[seed, null]]);
  const edges = [];
  let frontier = [seed];
  for (let hop = 0; hop < depth && frontier.length && !via.has(stop); hop++) {
    const following = [];
    for (const node of frontier) {
      for (const edge of neighbors(graph, adjacency, node)) {
        if (!accepts(edge)) continue;
        const far = edge[next];
        edges.push(edge);
        if (via.has(far)) continue;
        if (via.size >= VISIT_LIMIT) return { via, edges, truncated: true };
        via.set(far, edge);
        if (far === stop) return { via, edges, truncated: false };
        following.push(far);
      }
    }
    frontier = following;
  }
  return { via, edges, truncated: false };
}

function neighbors(graph, adjacency, node) {
  const list = adjacency.get(node);
  if (!list) return [];
  if (!graph.sorted.has(list)) {
    list.sort(compareEdge);
    graph.sorted.add(list);
  }
  return list;
}

function route(via, node, back) {
  const edges = [];
  for (let edge = via.get(node); edge; edge = via.get(edge[back])) edges.push(edge);
  return edges.reverse();
}

const calls = edge => edge.kind === 'calls';
const follows = {
  callers: calls, callees: calls, tests: calls,
  references: edge => edge.kind !== 'module',
  impact: edge => edge.kind !== 'contains' && edge.kind !== 'annotates',
};

function selectJavaScript(graph, { operation, path, name, to }) {
  const { facts, files, symbols, incoming, outgoing } = graph;
  const depth = depths[operation];
  const result = { state: 'unavailable', symbols: [], candidates: [], nodes: [], files: [], relations: [], unresolved: [],
    unresolvedImports: false, truncated: false };
  const cited = new Set(), added = new Set(), connected = new Set(), listed = new Set();
  const id = node => node.id ?? 'file:' + node.path;
  const addFile = file => {
    if (listed.has(file)) return;
    listed.add(file);
    result.files.push(file.file);
  };
  const cite = node => {
    if (!cited.has(node)) {
      cited.add(node);
      const { signature } = node;
      result.symbols.push({ ...node.symbol, test: false, potentialTest: undefined,
        signature: signature?.length <= 2048 ? signature : undefined });
    }
    addFile(files.get(node.path));
  };
  const add = node => {
    if (added.has(node)) return true;
    if (added.size >= LIMIT || (node.id && !node.site)) {
      result.truncated = true;
      return false;
    }
    if (node.id) cite(node); else addFile(node);
    added.add(node);
    result.nodes.push(id(node));
    return true;
  };
  const connect = edge => {
    if (connected.has(edge)) return true;
    if (result.relations.length >= LIMIT) {
      result.truncated = true;
      return false;
    }
    if (!add(edge.source) || !add(edge.target)) return false;
    result.relations.push(edge.relation ?? { source: id(edge.source), target: id(edge.target),
      kind: edge.kind === 'membership' ? 'contains' : 'imports',
      authority: { membership: 'file_membership', module: 'module_resolved', binding: 'name_resolved' }[edge.kind],
      startByte: edge.startByte, endByte: edge.startByte, name: edge.name });
    connected.add(edge);
    return true;
  };
  const candidates = selector => symbols.values().filter(row => !undeclared.has(row.kind) &&
    (!selector.name || row.name === selector.name || row.qualifiedName === selector.name) &&
    (!selector.path || row.path === selector.path)).toArray().sort((a, b) =>
    a.rank - b.rank || a.startLine - b.startLine || a.startByte - b.startByte || a.ordinal - b.ordinal);
  // `null` withholds an answer that cannot be displayed.
  const resolveSelector = selector => {
    const rows = candidates(selector), shown = rows.slice(0, LIMIT);
    result.truncated ||= rows.length > LIMIT;
    if (shown.some(row => !row.site)) return null;
    shown.forEach(cite);
    result.candidates = shown.map(id);
    result.state = rows.length === 1 ? 'matched' : rows.length ? 'ambiguous' : 'not-found';
    return rows.length === 1 ? rows[0] : undefined;
  };
  const group = (seed, direct) => {
    const { via, truncated } = walkGraph(graph, incoming, 'source', seed, depth, calls);
    result.truncated ||= truncated;
    const callers = new Set(), tests = [];
    if (direct) for (const edge of neighbors(graph, incoming, seed)) if (calls(edge) && connect(edge)) callers.add(id(edge.source));
    for (const node of via.keys()) {
      if (node !== seed && node.test && route(via, node, 'target').every(connect)) tests.push(id(node));
    }
    (result.symbolGroups ??= []).push({ symbol: id(seed), callers: [...callers], tests });
  };
  const withheld = () => ({ ...result, state: 'unavailable' });

  if (operation === 'symbols' || operation === 'affected') {
    const count = operation === 'affected' ? GROUP_LIMIT : LIMIT;
    const rows = candidates({ path, name });
    result.state = 'not-required';
    result.truncated = rows.length > count;
    if (path) addFile(files.get(path));
    const selected = rows.slice(0, count).filter(add);
    if (operation === 'symbols') return result;
    result.unresolvedImports = graph.unresolvedImports;
    for (const row of selected) group(row, true);
    for (const row of selected) for (const edge of neighbors(graph, incoming, row)) if (edge.kind === 'binding') connect(edge);
    return result;
  }
  if (operation === 'path') {
    const search = result.pathSearch = { found: false, visitedSymbols: 0, walkTruncated: false };
    const from = resolveSelector({ path, name });
    if (from === null) return withheld();
    const target = from && resolveSelector(to);
    if (target === null) return withheld();
    if (!from || !target) {
      search.unresolvedEndpoint = from ? 'to' : 'from';
      return result;
    }
    result.candidates = [from.id, target.id];
    const { via, truncated } = walkGraph(graph, outgoing, 'target', from, depth, calls, target);
    Object.assign(search, { visitedSymbols: via.size, walkTruncated: truncated });
    result.truncated ||= truncated;
    if (via.has(target)) {
      if (!add(from) || !route(via, target, 'source').every(connect)) return withheld();
      search.found = true;
    }
    return result;
  }
  const selected = resolveSelector({ path, name });
  if (selected === null) return withheld();
  if (!selected) return result;
  add(selected);
  if (operation === 'references' || operation === 'impact') result.unresolvedImports = graph.unresolvedImports;
  if (operation === 'tests') group(selected, false);
  else {
    const forward = operation === 'callees';
    const { edges, truncated } = walkGraph(graph, forward ? outgoing : incoming, forward ? 'target' : 'source', selected, depth, follows[operation]);
    result.truncated ||= truncated;
    edges.forEach(connect);
  }
  if (operation === 'references' && !neighbors(graph, incoming, selected).some(edge => edge.kind === 'contains')) {
    connect({ source: files.get(selected.path), target: selected, kind: 'membership', startByte: 0 });
  }
  if (selected.kind === 'method' && (operation === 'callers' || operation === 'references')) {
    result.memberCalls = { sources: [], incompleteSources: [], truncated: false,
      sameNameCount: symbols.values().filter(row => row.kind === 'method' && row.name === selected.name).toArray().length };
  }
  let related = 0;
  for (const reference of facts.unresolved) {
    const source = symbols.get(reference.source);
    if (!added.has(source) || reference.name.length > 512 || !hasSite(source, reference)) continue;
    if (related++ < LIMIT) result.unresolved.push(reference); else result.truncated = true;
  }
  return result;
}

const selectNative = (engine, { operation, path, name, to }) =>
  engine.selectProjectCodeV1(operation, LIMIT, depths[operation], path, name, { to });

// napi omits absent options, and the census has no counterpart to join. Sorted
// keys let equal answers share a digest.
const plain = ({ summary, ...result }) => JSON.parse(JSON.stringify(result, (_, value) =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => compare(a, b))) : value ?? undefined));

async function sampleFiles(focus) {
  const snapshot = await Effect.runPromise(capture(repo, focus, {}));
  assert.ok(snapshot, 'Cannot sample ' + focus);
  const files = rankedSources(snapshot.files).map(({ path, source, pathRank }) => ({ path, source, pathRank }));
  // Redacted files are answered from sanitized text, which only the engine holds.
  const engine = new CodeEngine('native.bench', 'native.bench');
  const { sourceWindows } = await engine.index(files);
  engine.close();
  const redacted = new Set(sourceWindows.map(window => window.path));
  assert.ok(!redacted.has(focus), focus + ' is redacted. Choose another focus file.');
  return { files: files.filter(file => !redacted.has(file.path)), redacted: redacted.size };
}

async function openEngine(files) {
  const engine = new CodeEngine('native.bench', 'native.bench');
  const started = performance.now();
  await engine.index(files);
  const indexMs = performance.now() - started;
  const sources = new Map(files.map(({ path, source, pathRank }) => {
    const bytes = Buffer.from(source), lines = [0];
    for (let at = bytes.indexOf(10); at >= 0; at = bytes.indexOf(10, at + 1)) lines.push(at + 1);
    return [path, { bytes, lines, rank: pathRank }];
  }));
  return { engine, sources, indexMs };
}

// The busiest, a typical and a quiet declaration, one question of each kind.
function graphQueries(facts, focus) {
  const degree = new Map();
  for (const { kind, target } of facts.relations) if (kind === 'calls') degree.set(target, (degree.get(target) ?? 0) + 1);
  const names = Map.groupBy(facts.symbols, row => row.path + '\0' + row.name);
  const called = facts.symbols.filter(row => degree.has(row.id) && names.get(row.path + '\0' + row.name).length === 1)
    .sort((a, b) => degree.get(b.id) - degree.get(a.id) || compare(a.path, b.path) || a.startByte - b.startByte);
  assert.ok(called.length >= 3, 'The sample needs at least three called declarations');
  const picks = [called[0], called[called.length >> 1], called.at(-1)];
  const queries = picks.flatMap(({ path, name }) => ['callers', 'callees', 'references', 'impact', 'tests']
    .map(operation => ({ operation, path, name })));
  const byId = new Map(facts.symbols.map(row => [row.id, row]));
  const targets = new Set(called.map(row => row.id));
  const hop = facts.relations.find(row => row.kind === 'calls' && targets.has(row.source) && targets.has(row.target) && row.source !== row.target);
  if (hop) {
    const [from, to] = [byId.get(hop.source), byId.get(hop.target)];
    queries.push({ operation: 'path', path: from.path, name: from.name, to: { path: to.path, name: to.name } },
      { operation: 'path', path: to.path, name: to.name, to: { path: picks[0].path, name: picks[0].name } });
  }
  return [...queries, { operation: 'symbols', path: focus }, { operation: 'affected', path: focus }];
}

// ---- Memory ranking ----

const isWord = /[\p{Alphabetic}\p{N}_/:.]/u;
let roles;

function atom(label) {
  const text = Buffer.from(label), input = Buffer.alloc(text.length + 8), output = new Float64Array(DIMENSIONS);
  text.copy(input);
  for (let block = 0; block < DIMENSIONS / 4; block++) {
    input.writeUInt32LE(block, text.length);
    const digest = crypto.hash('sha256', input, 'buffer');
    // Adding the exact high word to the low word rounds once, as `u64 as f64` does.
    for (let part = 0; part < 4; part++) output[block * 4 + part] =
      (digest.readUInt32LE(part * 8 + 4) * 0x1_0000_0000 + digest.readUInt32LE(part * 8)) / 2 ** 64 * 2 - 1;
  }
  return normalize(output);
}

function norm(vector) {
  let sum = 0;
  for (let i = 0; i < DIMENSIONS; i++) sum += vector[i] * vector[i];
  return Math.sqrt(sum);
}

function normalize(vector) {
  const length = norm(vector);
  if (length > Number.EPSILON) for (let i = 0; i < DIMENSIONS; i++) vector[i] /= length;
  return vector;
}

function average(vectors) {
  const [total, ...rest] = vectors;
  for (const vector of rest) for (let i = 0; i < DIMENSIONS; i++) total[i] += vector[i];
  for (let i = 0; i < DIMENSIONS; i++) total[i] /= vectors.length;
  return normalize(total);
}

function encodeText(text) {
  const tokens = new Set();
  let current = '';
  const push = () => {
    if (Buffer.byteLength(current) >= 2) tokens.add(current);
    current = '';
  };
  for (const char of text) if (isWord.test(char)) current += char.toLowerCase(); else push();
  push();
  return tokens.size ? average([...tokens].sort().map(token => atom('text:' + token))) : atom('text:__hrr_empty__');
}

function bind(name, vector) {
  roles ??= { content: atom('__hrr_role_content__'), entity: atom('__hrr_role_entity__') };
  for (let i = 0; i < DIMENSIONS; i++) vector[i] *= roles[name][i];
  return vector;
}

function encodeFact(content, entities) {
  const names = [...new Set(entities.map(entity => entity.replace(/[A-Z]/g, letter => letter.toLowerCase()))
    .filter(entity => entity.trim()))].sort();
  return average([bind('content', encodeText(content)), ...names.map(name => bind('entity', encodeText(name)))]);
}

const clamp = (value, low, high) => Math.min(Math.max(value, low), high);
function rankJavaScript(query, tokens, candidates, now) {
  const wanted = encodeFact(query, tokens), wantedNorm = norm(wanted);
  return candidates.map(row => {
    const fact = encodeFact(row.content, row.entities), factNorm = norm(fact);
    let dot = 0;
    for (let i = 0; i < DIMENSIONS; i++) dot += wanted[i] * fact[i];
    const rawCosine = wantedNorm < 1e-10 || factNorm < 1e-10 ? 0 : dot / (wantedNorm * factNorm);
    const holographic = clamp((rawCosine + 1) / 2, 0, 1);
    const decay = row.updatedAt <= 0 ? 1 : clamp(0.5 ** (Math.max((now - row.updatedAt) * 1000, 0) / 86_400_000_000 / 365), 0.1, 1);
    const reinforcement = 1 + Math.min(0.02 * Math.log1p(row.retrievalCount), 0.5);
    const score = (row.fts * 0.4 + (row.jaccard * 0.3 + holographic * 0.3)) * clamp(row.trust, 0, 1) * clamp(decay, 0, 1) * reinforcement;
    return { rawCosine, holographic, decay, reinforcement, score, scoreMillionths: Math.round(clamp(score, 0, 1.5) * 1_000_000) };
  });
}

// Commit messages stand in for saved decisions: short notes about one path.
function rankingWork() {
  const log = execFileSync('git', ['-C', repo, 'log', '--no-merges', '--name-only', '-n', '1024', '--format=%x1e%cI%x1f%B%x1f'],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const decisions = log.split('\x1e').slice(1).flatMap(entry => {
    const [authoredAt, note, names] = entry.split('\x1f');
    const path = names.trim().split('\n')[0];
    return path && note.trim() ? [{ authoredAt, note: note.trim().slice(0, 768), path }] : [];
  });
  assert.ok(decisions.length >= 128, 'Ranking needs a repository with at least 128 commits');
  const now = Date.parse(decisions[0].authoredAt);
  return [0, 1, 2, 3].map(index => {
    const query = decisions[Math.floor(index * decisions.length / 4)].note.split('\n')[0];
    const tokens = queryTokens(query);
    const candidates = decisionCandidates(tokens, decisions).map(row => row.candidate).sort((a, b) => b.fts - a.fts).slice(0, MAX_RANKED);
    return { query, tokens, candidates, now };
  });
}

async function rankAll(rank, { query, tokens, candidates, now }) {
  const rows = [];
  for (let start = 0; start < candidates.length; start += BATCH) rows.push(...await rank(query, tokens, candidates.slice(start, start + BATCH), now));
  return rows;
}

// ---- Measurement ----

const digest = value => crypto.hash('sha256', JSON.stringify(value));
const round = value => Math.round(value * 1000) / 1000;
const mib = bytes => Math.round(bytes / 1024 / 1024 * 10) / 10;
function spread(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = share => round(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * share) - 1)]);
  return { samples: sorted.length, p50: at(0.5), p95: at(0.95), max: round(sorted.at(-1)) };
}
function settledMemory() {
  globalThis.gc();
  globalThis.gc();
  const { rss, heapUsed, external } = process.memoryUsage();
  return { rss, held: heapUsed + external };
}
function memorySince(before) {
  const after = settledMemory();
  return { heldMiB: mib(after.held - before.held), rssGrowthMiB: mib(after.rss - before.rss),
    peakMiB: mib(process.resourceUsage().maxRSS * 1024) };
}

async function measure(work, repeats) {
  // Loop utilization reads as zero until the event loop has turned once.
  await setImmediate();
  const rows = [];
  for (const { label, run } of work) {
    for (let i = 0; i < 3; i++) await run();
    const ms = [], busy = [];
    for (let i = 0; i < repeats; i++) {
      const loop = performance.eventLoopUtilization(), started = performance.now();
      await run();
      ms.push(performance.now() - started);
      busy.push(performance.eventLoopUtilization(loop).active);
    }
    rows.push({ label, ms, busy });
  }
  return rows;
}

async function child({ kind, arm, files, queries, work, repeats }) {
  if (kind === 'ranking') {
    const before = settledMemory();
    const rank = arm === 'native' ? rankBatch : rankJavaScript;
    const rows = await measure(work.map((input, index) => ({ label: 'rank ' + index, run: () => rankAll(rank, input) })), repeats);
    return { rows, ...memorySince(before) };
  }
  const { engine, sources, indexMs } = await openEngine(files);
  const before = settledMemory();
  let kept, prepareMs = 0;
  if (arm === 'retained') {
    const started = performance.now();
    kept = prepareGraph(await engine.facts(true), sources);
    prepareMs = performance.now() - started;
  }
  const run = {
    native: query => selectNative(engine, query),
    transfer: async query => selectJavaScript(prepareGraph(await engine.facts(true), sources), query),
    retained: query => selectJavaScript(kept, query),
  }[arm];
  const rows = await measure(queries.map(query => ({ label: query.operation, run: () => run(query) })), repeats);
  const memory = memorySince(before);
  const answers = [];
  for (const query of queries) answers.push(digest(plain(await run(query))));
  engine.close();
  return { rows, answers, indexMs: round(indexMs), prepareMs: round(prepareMs), ...memory };
}

function rotate(kind, input, rounds) {
  if (!rounds) return {};
  const runs = new Map();
  for (let turn = 0; turn < rounds; turn++) {
    for (let step = 0; step < arms[kind].length; step++) {
      const arm = arms[kind][(turn + step) % arms[kind].length];
      const { status, stdout } = spawnSync(process.execPath, ['--expose-gc', import.meta.filename, '--addon', options.addon,
        '--child'], { input: JSON.stringify({ kind, arm, ...input }), encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'], maxBuffer: 64 * 1024 * 1024 });
      assert.equal(status, 0, kind + ' ' + arm + ' failed');
      runs.set(arm, [...runs.get(arm) ?? [], JSON.parse(stdout)]);
    }
  }
  const middle = (list, field) => spread(list.map(run => run[field])).p50;
  return Object.fromEntries(arms[kind].map(arm => {
    const list = runs.get(arm), rows = list.flatMap(run => run.rows);
    const operations = Object.fromEntries(Map.groupBy(rows, row => row.label).entries().map(([label, group]) =>
      [label, { ms: spread(group.flatMap(row => row.ms)), mainThreadMs: spread(group.flatMap(row => row.busy)) }]));
    return [arm, { all: { ms: spread(rows.flatMap(row => row.ms)), mainThreadMs: spread(rows.flatMap(row => row.busy)) }, operations,
      ...Object.fromEntries(['indexMs', 'prepareMs', 'heldMiB', 'rssGrowthMiB', 'peakMiB'].filter(field => list[0][field] !== undefined)
        .map(field => [field, middle(list, field)])), answers: list.map(run => run.answers) }];
  }));
}

async function main() {
  const rounds = Number(options.rounds), repeats = Number(options.repeats);
  assert.ok(Number.isInteger(rounds) && rounds >= 0 && Number.isInteger(repeats) && repeats > 0, 'Expected whole rounds and positive repeats');
  const report = { machine: { cpu: cpus()[0]?.model, cpus: availableParallelism(), memoryMiB: mib(totalmem()), arch: process.arch,
    platform: process.platform, node: process.version, loadBefore: loadavg() },
  addonSha256: crypto.hash('sha256', readFileSync(options.addon)),
  repository: execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), rounds, repeats, graphs: [] };
  for (const focus of options.focus) {
    const { files, redacted } = await sampleFiles(focus), { engine, sources } = await openEngine(files);
    const facts = await engine.facts(true), queries = graphQueries(facts, focus), graph = prepareGraph(facts, sources);
    const answers = [];
    for (const query of queries) {
      const expected = plain(await selectNative(engine, query));
      assert.deepEqual(plain(selectJavaScript(graph, query)), expected, 'Answers differ for ' + JSON.stringify(query));
      answers.push(digest(expected));
    }
    engine.close();
    const measured = rotate('graph', { files, queries, repeats }, rounds);
    for (const [arm, value] of Object.entries(measured)) {
      for (const seen of value.answers) assert.deepEqual(seen, answers, arm + ' changed an answer while it was timed');
      delete value.answers;
    }
    report.graphs.push({ focus, files: facts.files.length, bytes: sources.values().reduce((sum, { bytes }) => sum + bytes.length, 0),
      redactedFilesLeftOut: redacted, symbols: facts.symbols.length, relations: facts.relations.length, queries: queries.length,
      matchedAnswers: answers.length, arms: measured });
  }
  const ranking = { queries: 0, candidates: 0, largestScoreDifference: 0, differentMillionths: 0 };
  const work = rankingWork();
  for (const input of work) {
    const [expected, actual] = [await rankAll(rankBatch, input), await rankAll(rankJavaScript, input)];
    const order = rows => rows.map((row, index) => [row.scoreMillionths, index]).sort((a, b) => b[0] - a[0] || a[1] - b[1]).map(([, index]) => index);
    for (const [index, row] of expected.entries()) {
      assert.equal(actual[index].rawCosine, row.rawCosine, 'The encoders differ');
      // JavaScript has no fused multiply-add, so the last bits of a score can differ.
      const gap = Math.abs(actual[index].score - row.score);
      assert.ok(gap < 1e-12, 'Scores differ by ' + gap);
      ranking.largestScoreDifference = Math.max(ranking.largestScoreDifference, gap);
      ranking.differentMillionths += Number(actual[index].scoreMillionths !== row.scoreMillionths);
    }
    assert.deepEqual(order(actual), order(expected), 'The ranked order differs');
    ranking.queries++;
    ranking.candidates += input.candidates.length;
  }
  // One JavaScript ranking takes seconds, so a fifth of the samples is enough.
  const measured = rotate('ranking', { work, repeats: Math.ceil(repeats / 5) }, rounds);
  for (const value of Object.values(measured)) delete value.answers;
  report.ranking = { ...ranking, arms: measured };
  report.machine.loadAfter = loadavg();
  const text = JSON.stringify(report, null, 2);
  if (options.out) writeFileSync(options.out, text + '\n');
  console.log(text);
}

if (options.child) console.log(JSON.stringify(await child(JSON.parse(readFileSync(0, 'utf8')))));
else await main();
