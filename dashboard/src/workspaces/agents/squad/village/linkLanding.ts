import type { WorldMap } from './worldmap.ts';

type Sample = readonly { readonly path: string }[];
export interface FollowedLink {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  /** The end a traced direction leaves from. A guided walk follows the pair either way. */
  readonly origin?: string;
  readonly generation: string | null;
  readonly owners: string;
}
export type LinkState = 'verified' | 'withdrawn' | 'unverified';
export interface LinkReading {
  readonly world: Pick<WorldMap, 'generation' | 'routes'>;
  readonly sample: Sample;
  readonly pending: boolean;
  readonly truncated: boolean;
}

/** The sampled places that can own either end. A nested entry would take over some of its links. */
export function linkOwners(from: string, to: string, sample: Sample) {
  return JSON.stringify(sample.map(({ path }) => path)
    .filter(path => [from, to].some(end => path === end || path.startsWith(end + '/'))).sort());
}

/**
 * What the present readings say about a link someone followed. A sample with other owners says nothing,
 * and a truncated one cannot prove that a link is gone. Without a conclusion the last one stands.
 */
export function linkState(link: FollowedLink, readings: readonly LinkReading[]): LinkState | undefined {
  const covering = readings.filter(({ sample }) => linkOwners(link.from, link.to, sample) === link.owners);
  if (!covering.length || covering.some(({ pending }) => pending)) return undefined;
  const read = covering.filter(({ world }) => world.generation !== null);
  if (read.some(({ world }) => world.routes.some(route => route.id === link.id &&
    (link.origin === undefined || route.origins?.includes(link.origin))))) return 'verified';
  if (!read.length) return 'unverified';
  if (read.some(({ truncated }) => !truncated)) return 'withdrawn';
  // Two truncated samples of one generation can differ without any change to the code.
  return read.some(({ world }) => world.generation === link.generation) ? undefined : 'unverified';
}
