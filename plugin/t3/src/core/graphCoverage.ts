// What a static graph was asked about, and whether its answer shows all of it.
// Files elsewhere in the checkout were never wanted, so they cannot make a graph incomplete.

/** A file is requested when it is a requested path or lies inside a requested folder. */
export const isRequested = (name: string, paths: readonly string[]) =>
  paths.some(path => name === path || name.startsWith(path + '/'));

/** Requested files the sample left unread. Count them before another checkout's files drop out. */
export const unreadRequested = (requested: readonly string[], sampled: ReadonlySet<string>) =>
  requested.filter(name => !sampled.has(name)).length;

/**
 * How many files the graph was asked about and lacks. `unreadVisible` is absent for a sample that
 * was not limited to requested paths, where every checkout file left out counts.
 */
export const unreadCount = (sample: { readonly unreadVisible?: number | undefined; readonly omitted: number }) =>
  sample.unreadVisible ?? sample.omitted;
