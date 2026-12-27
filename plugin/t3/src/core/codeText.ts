import type { ProjectCodeQueryResult } from './projectCode.ts';

type Result = typeof ProjectCodeQueryResult.Type;
type Node = Result['nodes'][number];

// The other operations return a short report on the index or one file, which stays JSON.
const textOperations = new Set<Result['operation']>([
  'search', 'symbols', 'callers', 'callees', 'references', 'dependencies', 'impact', 'tests', 'affected', 'path',
]);
export const hasCodeText = (value: object): value is Result =>
  'operation' in value && textOperations.has(value.operation as Result['operation']) && 'nodes' in value && 'coverage' in value;

const outgoing = new Set<Result['operation']>(['callees', 'path']);
const signatureLength = 200;
const count = (number: number, one: string) => `${number} ${one}${number === 1 ? '' : 's'}`;
// A name or path can hold a line break, which must not start a line of its own.
const flat = (text: string) => text.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, character => JSON.stringify(character).slice(1, -1));
const grouped = <Value>(rows: Iterable<readonly [string, Value]>) => {
  const groups = new Map<string, Value[]>();
  for (const [key, value] of rows) {
    const group = groups.get(key);
    if (group) group.push(value);
    else groups.set(key, [value]);
  }
  return groups;
};

/**
 * A code answer for a model to read. It has each declaration, relation, open reference and limitation once, by the path,
 * line and name that a next request takes. It leaves out what no request takes, and its last line says what that was.
 */
export function codeText(result: Result): string {
  const { operation, nodes, edges, matches, selection, unresolvedReferences, coverage, index, symbolGroups, pathSearch } = result;
  const found = matches.length ? matches.map(match => match.symbol) : nodes;
  const byId = new Map<string, Node>([...matches.map(match => match.symbol), ...selection.candidates, ...nodes].map(node => [node.id, node]));
  const names = new Map<string, number>();
  for (const { name } of byId.values()) names.set(name, (names.get(name) ?? 0) + 1);
  const refer = (id: string) => {
    const node = byId.get(id);
    return !node ? 'a declaration not shown' : names.get(node.name) === 1 ? flat(node.name) : `${flat(node.name)} (${flat(node.path)}:${node.startLine})`;
  };

  // Outlines and searches are read to choose a declaration, so their signatures stay.
  const outline = operation === 'search' || operation === 'symbols';
  const chosen = new Set(selection.candidates.map(node => node.id));
  let signatures = 0;
  const describe = (node: Node) => {
    const place = node.qualifiedName.startsWith(node.path + '::') ? node.qualifiedName.slice(node.path.length + 2, -node.name.length) : '';
    const inside = place.endsWith('::') && node.qualifiedName.endsWith(node.name) ? ` in ${flat(place.slice(0, -2))}` : '';
    const signature = node.signature?.replace(/\s+/g, ' ').trim();
    const shown = outline || chosen.has(node.id);
    if (signature && !shown) signatures++;
    return `${node.startLine}-${node.endLine} ${node.kind} ${flat(node.name)}${inside}${node.isExported ? ', exported' : ''}` +
      (signature && shown ? ` | ${flat(signature.length > signatureLength ? signature.slice(0, signatureLength) + '…' : signature)}` : '');
  };

  const relation = (edge: Result['edges'][number]) => `${edge.kind} ${refer(edge.target)}` +
    (edge.referenceName && edge.referenceName.split(/::|\./).at(-1) !== byId.get(edge.target)?.name ? ` as ${flat(edge.referenceName)}` : '') +
    (edge.evidenceGrade === 'heuristic-candidate' ? ' (heuristic, by name only)' : '') +
    (edge.candidateTargets.length ? ` (or ${edge.candidateTargets.map(refer).join(', ')})` : '');
  const sites = (lines: readonly (number | null)[]) => {
    const known = lines.filter(line => line !== null);
    return known.length ? ' at ' + known.join(', ') : '';
  };

  const lines = [selection.state === 'not-required' ? operation : `${operation}, selection ${selection.state}`];
  if (selection.candidates.length) lines.push(...selection.candidates.map(node => `${flat(node.path)}:${describe(node)}`));
  if (operation === 'path')
    for (const edge of edges) lines.push(`${refer(edge.source)} ${relation(edge)}${sites([edge.line])}`);
  const held = operation === 'path' ? new Map<string, Result['edges'][number][]>() : grouped(edges.map(edge => [edge.source, edge] as const));
  const listed = found.filter(node => !chosen.has(node.id) || held.has(node.id));
  // A search is ranked, and grouping by file would lose the order.
  if (operation === 'search') lines.push(...listed.map(node => `${flat(node.path)}:${describe(node)}`));
  else for (const [path, rows] of grouped(listed.map(node => [node.path, node] as const))) {
    lines.push(flat(path));
    for (const node of rows) {
      const relations = grouped((held.get(node.id) ?? []).map(edge => [relation(edge), edge.line] as const));
      lines.push(`  ${chosen.has(node.id) ? `${node.startLine} ${flat(node.name)}` : describe(node)}` +
        (relations.size ? ': ' + [...relations].map(([text, at]) => text + sites(at)).join('; ') : ''));
    }
  }
  // A test's name can hold any punctuation. Its place names the same row above.
  const places = (ids: readonly string[]) => [...grouped(ids.map(id => {
    const node = byId.get(id);
    return [node ? flat(node.path) : 'not shown', node?.startLine ?? '?'] as const;
  }))].map(([path, at]) => `${path}:${at.join(',')}`).join(' ') || 'none found';
  for (const { symbol, callers, tests } of symbolGroups ?? [])
    lines.push(`${refer(symbol)}: callers ${places(callers)}; tests ${places(tests)}`);
  if (pathSearch) lines.push(`path ${pathSearch.found ? 'found' : 'not found'} within ${count(pathSearch.maxDepth, 'call')}, ` +
    `${count(pathSearch.visitedSymbols, 'symbol')} visited${pathSearch.walkTruncated ? ', search cut short' : ''}` +
    (pathSearch.unresolvedEndpoint ? `, "${pathSearch.unresolvedEndpoint}" not resolved` : ''));
  const paths = new Set([...listed, ...selection.candidates].map(node => node.path));
  const others = result.files.filter(file => !paths.has(file.path));
  if (others.length) lines.push('also read: ' + others.map(file => flat(file.path)).join(', '));

  // A call inside a caller does not say who uses the symbol, unless it has the symbol's name or names it as a candidate.
  const wanted = new Set(selection.candidates.map(node => node.name));
  const open = unresolvedReferences.filter(row => outgoing.has(operation) || row.candidates.length || wanted.has(row.name.split(/::|\./).at(-1)!));
  if (open.length) lines.push('unresolved:', ...[...grouped(open.map(row => [row.filePath, row] as const))].map(([path, rows]) =>
    `  ${flat(path)}: ` + [...grouped(rows.map(row => [`${row.kind} ${flat(row.name)}` +
      (row.candidates.length ? ` (may be ${row.candidates.map(refer).join(', ')})` : ''), row.line] as const))]
      .map(([text, at]) => text + sites(at)).join('; ')));

  lines.push(`coverage ${coverage.state}: ${coverage.filesIndexed} of ${coverage.filesListed} files read, ${coverage.filesSkipped} skipped, ` +
    `${coverage.filesUnsupported} unsupported, ${coverage.filesFailed} failed. ${count(coverage.pendingReferences, 'reference')} pending. Index generation ${index.generation}.` +
    (coverage.resultLimitReached ? ' Result limit reached, so rows are missing.' : ''));
  if (index.state !== 'partial' || index.changedFiles || index.indexedCommit !== index.headCommit)
    lines.push(`index ${index.state} at ${index.indexedCommit ?? 'no commit'}, HEAD ${index.headCommit ?? 'none'}, ` +
      `${count(index.changedFiles, 'file')} changed since${index.changedPaths.length ? ': ' + index.changedPaths.map(flat).join(', ') : ''}`);
  const unverified = result.sourceDigests.filter(source => !source.verified);
  if (unverified.length) lines.push('not verified against the saved file: ' + unverified.map(source => flat(source.path)).join(', '));
  lines.push(...coverage.limitations.map(text => '- ' + flat(text)));
  const hidden = unresolvedReferences.length - open.length;
  lines.push('Every relation is a static candidate. Not shown: ' + [
    ...(hidden ? [`${count(hidden, 'unresolved reference')} to other names inside these declarations`] : []),
    ...(signatures ? [count(signatures, 'signature')] : []), 'columns, IDs and digests',
  ].join(', ') + '. Add "format":"json" to the request for the full answer.');
  return lines.join('\n');
}
