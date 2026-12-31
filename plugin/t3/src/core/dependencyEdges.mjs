/**
 * How the files of a dependency answer are joined. An import statement gives one edge, from the file that holds it to the
 * file it names. Any other relation between two files gives one edge per kind, at its first site.
 *
 * @template Site
 * @param {string} queried
 * @param {'imports' | 'imported-by'} direction
 * @param {Iterable<{ from: string, to: string, kind: string, at: number, site: Site }>} relations
 */
export function dependencyEdges(queried, direction, relations) {
  /** @type {Map<string, { from: string, to: string, kind: string, at: number, site: Site }>} */
  const edges = new Map();
  for (const relation of relations) {
    const { from, to, kind, at } = relation;
    if (from === to || (direction === 'imports' ? from : to) !== queried) continue;
    const key = JSON.stringify(kind === 'imports' ? [from, to, kind, at] : [from, to, kind]);
    const known = edges.get(key);
    if (!known || at < known.at) edges.set(key, relation);
  }
  return [...edges.values()];
}
