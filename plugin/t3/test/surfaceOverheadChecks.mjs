import assert from 'node:assert/strict';

// Remove volatile fields and replace node IDs with source addresses before comparing answers.
export function comparable(answer) {
  const { index: { generation, indexedAt, ...index }, stats, nodes, edges, matches, selection,
    unresolvedReferences, symbolGroups, files, sourceDigests, ...rest } = answer;
  // T3 and the CLI scope symbol identities to their own project.
  const strip = ({ id, identity, ...node }) => node;
  const byId = new Map([...nodes, ...matches.map(row => row.symbol), ...selection.candidates].map(node => [node.id, node]));
  const address = id => {
    const node = byId.get(id);
    assert.ok(node, 'Missing graph endpoint ' + id);
    return [node.path, node.name, node.startLine, node.startColumn];
  };
  const sorted = rows => rows.map(row => JSON.stringify(row)).sort();
  const addresses = ids => ids.map(address).sort();
  return {
    ...rest, index, stats: stats && { ...stats, lastUpdated: null },
    nodes: sorted(nodes.map(strip)), files: sorted(files), sourceDigests: sorted(sourceDigests),
    matches: matches.map(({ symbol, ...row }) => ({ ...row, symbol: strip(symbol) })),
    selection: { state: selection.state, candidates: sorted(selection.candidates.map(strip)) },
    edges: sorted(edges.map(({ source, target, candidateTargets, ...edge }) =>
      ({ ...edge, source: address(source), target: address(target), candidateTargets: addresses(candidateTargets) }))),
    unresolvedReferences: sorted(unresolvedReferences.map(({ from, candidates, ...row }) =>
      ({ ...row, from: address(from), candidates: addresses(candidates) }))),
    symbolGroups: symbolGroups && sorted(symbolGroups.map(group => ({ symbol: address(group.symbol),
      callers: addresses(group.callers), tests: addresses(group.tests) }))),
  };
}
// Name each relation by the symbols it joins. T3's reader returns one edge per caller and
// TraceDecay can return one per call site, so edge counts alone do not compare.
export function relationPairs({ nodes, edges }) {
  const byId = new Map(nodes.map(node => [node.id, node]));
  const address = id => {
    const node = byId.get(id);
    assert.ok(node, 'Missing graph endpoint ' + id);
    return node.path + '#' + node.name;
  };
  return [...new Set(edges.map(edge => address(edge.source) + ' -> ' + address(edge.target)))].sort();
}

export const coverageOf = ({ operation, coverage, nodes, edges }) => ({ operation, state: coverage.state,
  filesListed: coverage.filesListed, filesIndexed: coverage.filesIndexed, resultLimitReached: coverage.resultLimitReached,
  limitations: coverage.limitations, nodes: nodes.length, edges: edges.length });

export function successful(answer) {
  assert.equal(answer.error, undefined);
  assert.ok(!answer.isError && !answer.code && !answer.signal, JSON.stringify(answer.value ?? answer.stderr));
  assert.ok(answer.value);
  return answer.value;
}

function indexFor(answer, operation, { checkout, head }) {
  const value = successful(answer);
  assert.equal(value.operation, operation);
  assert.equal(value.checkoutPath, checkout);
  assert.equal(value.index.headCommit, head);
  assert.equal(value.index.indexedCommit, value.index.state === 'unindexed' ? null : head);
  return value.index;
}

export function freshness(answer, expected, state, generation) {
  const index = indexFor(answer, 'freshness', expected);
  assert.equal(index.state, state);
  if (state === 'unindexed') assert.equal(index.generation, 0);
  else assert.ok(index.generation > 0);
  if (generation !== undefined) assert.equal(index.generation, generation);
  if (state === 'stale') {
    assert.ok(index.changedFiles > 0 && index.changedPaths.includes(expected.path), JSON.stringify(index));
  } else {
    assert.equal(index.changedFiles, 0);
    assert.deepEqual(index.changedPaths, []);
  }
  return index;
}

// Judge one answer by the bytes on disk, never by the state it reports about itself.
// `expected` holds the digest read from the file and a declaration only those bytes have.
// A changed file makes `generationBefore` out of date, so a freshness answer that still
// calls it current is wrong.
export function verdict(answer, { path, digest, symbol }, generationBefore) {
  const value = answer.value;
  if (answer.error || answer.isError || answer.code || !value?.index) return 'unknown';
  if (value.operation === 'freshness') {
    if (value.index.state === 'unindexed') return 'unknown';
    if (value.index.state === 'stale') return value.index.changedPaths.includes(path) ? 'stale' : 'wrong';
    return value.index.generation === generationBefore ? 'wrong' : 'right';
  }
  const cited = value.sourceDigests.find(row => row.path === path);
  if (!cited?.verified) return 'unknown';
  return cited.digest === digest && value.nodes.some(node => node.path === path && node.name === symbol) ? 'right' : 'wrong';
}

export function graph(answer, operation, expected) {
  const { path, digest, symbol, line, testPath } = expected;
  const index = indexFor(answer, operation, expected);
  const { nodes, sourceDigests, coverage, selection, matches, edges, symbolGroups } = answer.value;
  assert.equal(index.state, 'partial');
  assert.ok(index.generation > 0 && coverage.filesIndexed > 0);
  assert.equal(coverage.state, 'partial');
  assert.deepEqual(sourceDigests.filter(row => row.path === path), [{ path, digest, verified: true }]);
  assert.ok(sourceDigests.every(row => row.verified));
  assert.ok(nodes.length && nodes.every(node => sourceDigests.some(row => row.path === node.path)));
  const matchesTarget = node => node.path === path && (!symbol || node.name === symbol) && (!line || node.startLine === line);
  const declaration = nodes.find(matchesTarget);
  assert.ok(declaration, 'Missing declaration in ' + path + ': ' + symbol);
  if (operation === 'search') assert.ok(matches.some(match => matchesTarget(match.symbol)));
  if (['callers', 'references', 'impact', 'tests'].includes(operation)) {
    assert.equal(selection.state, 'matched');
    assert.deepEqual(selection.candidates, [declaration]);
  } else assert.equal(selection.state, 'not-required');
  if (testPath && operation !== 'search' && operation !== 'symbols') {
    const testIds = new Set(nodes.filter(node => node.path === testPath).map(node => node.id));
    assert.ok(edges.some(edge => edge.kind === 'calls' && testIds.has(edge.source) && edge.target === declaration.id),
      'Missing call from ' + testPath);
    if (operation === 'tests') {
      assert.ok(symbolGroups.some(group => group.symbol === declaration.id && group.tests.some(id => testIds.has(id))));
    }
  }
  return { ms: answer.ms, load: answer.load, generation: index.generation, digest, symbol: declaration.name,
    line: declaration.startLine, filesIndexed: coverage.filesIndexed, filesListed: coverage.filesListed,
    resultLimitReached: coverage.resultLimitReached };
}

export function verifySource(answer, expected, generation, text) {
  const value = successful(answer);
  assert.equal(value.state, 'source');
  assert.equal(value.checkoutPath, expected.checkout);
  assert.equal(value.path, expected.path);
  assert.equal(value.symbol.name, expected.symbol);
  assert.equal(value.symbol.path, expected.path);
  assert.equal(value.startLine, expected.line);
  assert.equal(value.truncated, false);
  assert.equal(value.text, text);
  assert.equal(value.digest, expected.digest);
  assert.equal(value.index.indexedCommit, expected.head);
  assert.equal(value.index.generation, generation);
}

export function editTimes(timeline, queueMs) {
  const stale = timeline.find(step => step.state === 'stale' || step.state === 'unindexed');
  const correct = timeline.find(step => step.step === 'symbols' && step.digest);
  assert.ok(correct, 'No verified graph after save');
  const times = key => ({
    firstResponseMs: timeline[0][key], firstStaleOrUnknownMs: stale?.[key] ?? null,
    firstCorrectGraphMs: correct[key],
  });
  return { queueMs, sinceSave: times('sinceSaveMs'), sinceTurn: times('sinceTurnMs') };
}

export function refusals(answers, input, checkout, reason) {
  const { hosted, mcp, cli } = answers;
  assert.equal(hosted.error?._tag, 'PluginOperationError');
  assert.equal(hosted.error.code, reason);
  assert.equal(hosted.error.retryable, false);
  assert.equal(mcp.isError, true);
  assert.deepEqual(mcp.value.input, input);
  assert.equal(mcp.value.checkoutPath, checkout);
  assert.equal(cli.code, 1);
  const reasons = { hosted: hosted.error.code, mcp: mcp.value.reason, cli: cli.value.state };
  assert.deepEqual(reasons, { hosted: reason, mcp: reason, cli: reason });
  for (const { value } of Object.values(answers)) assert.equal(value?.index, undefined);
  return reasons;
}

export function verifyJournal(sent, attempts, note) {
  assert.equal(sent.length, attempts.length);
  for (const [i, { turn, includeContext }] of attempts.entries()) {
    const { messageId, attemptId, threadId, text } = turn;
    const { context, ...entry } = sent[i];
    assert.deepEqual(entry, { messageId, attemptId, threadId, text });
    if (includeContext) assert.equal(JSON.parse(context.split('\n').at(-1)).note, note);
    else assert.ok(!context, 'Context resent for ' + messageId);
  }
}
