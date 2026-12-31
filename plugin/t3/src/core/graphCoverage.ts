// What a static graph was asked about, and whether its answer shows all of it.
// Files elsewhere in the checkout were never wanted, so they cannot make a graph incomplete.

/** A file is requested when it is a requested path or lies inside a requested folder. */
export const isRequested = (name: string, paths: readonly string[]) =>
  paths.some(path => name === path || name.startsWith(path + '/'));

/** Requested files the sample left unread. Count them before another checkout's files drop out. */
export const unreadRequested = (requested: readonly string[], sampled: ReadonlySet<string>) =>
  requested.filter(name => !sampled.has(name)).length;

export const unreadCount = (sample: { readonly unreadVisible?: number | undefined; readonly omitted: number }) =>
  sample.unreadVisible ?? sample.omitted;

/**
 * Whether the graph shows less than the requested paths hold. `unread` is absent for a sample that
 * was not limited to requested paths, where every checkout file left out counts.
 */
export const graphTruncated = (sample: { readonly unread?: number | undefined; readonly omitted: number },
  shown: { readonly nodes: number; readonly allNodes: number; readonly edges: number; readonly allEdges: number }) =>
  (unreadCount({ unreadVisible: sample.unread, omitted: sample.omitted })) > 0 || shown.nodes < shown.allNodes || shown.edges < shown.allEdges;
