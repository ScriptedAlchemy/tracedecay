import { expect, it } from 'vitest';
import { linkOwners, linkState, type FollowedLink, type LinkReading } from './linkLanding.ts';
import { worldMap } from './worldmap.ts';

const places = ['docs', 'tests'].map(path => ({ path, folder: true, files: 1, changed: 0, extension: '.ts' }));
const survey = { checkoutId: 'checkout', head: 'head' };

function reading(edges: readonly (readonly [string, string])[], { generation = 'two', head = 'head', truncated = false,
  pending = false, sample = places } = {}): LinkReading {
  const world = worldMap(sample, survey, {
    checkoutId: 'checkout', head, generation, observedAt: 1, state: 'partial',
    nodes: places.map(({ path }) => ({ id: path, path: path + '/index.ts', kind: 'file' })),
    edges: edges.map(([source, target]) => ({ id: source + target, source, target, kind: 'imports', authority: 'module_resolved' })),
    coverage: { filesIndexed: 2, filesListed: 2, truncated, unresolved: 0, limitations: [] },
  });
  return { world, sample, pending, truncated };
}

const first = reading([['docs', 'tests']], { generation: 'one' });
const traced: FollowedLink = { id: first.world.routes[0]!.id, from: 'docs', to: 'tests', origin: 'docs', generation: 'one',
  owners: linkOwners('docs', 'tests', places) };
const { origin: _, ...guided } = traced;

it('keeps a link that a newer generation still verifies in the traced direction', () => {
  expect(linkState(traced, [first])).toBe('verified');
  expect(linkState(traced, [reading([['docs', 'tests']])])).toBe('verified');
  expect(linkState(traced, [reading([['tests', 'docs']])])).toBe('withdrawn');
  expect(linkState(guided, [reading([['tests', 'docs']])])).toBe('verified');
});

it('withdraws a link only after a complete current reading without it', () => {
  expect(linkState(traced, [reading([])])).toBe('withdrawn');
  expect(linkState(traced, [reading([], { pending: true })])).toBeUndefined();
  expect(linkState(traced, [reading([], { truncated: true })])).toBe('unverified');
  expect(linkState(traced, [reading([], { truncated: true, generation: 'one' })])).toBeUndefined();
  expect(linkState(traced, [reading([['docs', 'tests']], { head: 'older' })])).toBe('unverified');
});

it('draws no conclusion from a sample with other owners', () => {
  const nested = [...places, { ...places[0]!, path: 'docs/api' }];
  expect(linkState(traced, [])).toBeUndefined();
  expect(linkState(traced, [reading([], { sample: places.slice(0, 1) })])).toBeUndefined();
  expect(linkState(traced, [reading([], { sample: nested })])).toBeUndefined();
});
