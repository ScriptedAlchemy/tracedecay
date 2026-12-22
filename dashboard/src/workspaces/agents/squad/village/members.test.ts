import { expect, it } from 'vitest';
import type { TravelPlace } from '../model.ts';
import { closedReason, memberPlace, ownerOf } from './members.ts';

const place = (id: string, more: Partial<TravelPlace> = {}): TravelPlace => ({ id, label: id, group: 'g', ...more });
const places = [
  place('home', { checkoutId: 'home-address' }),
  place('api', { within: 'home', path: 'api', checkoutId: 'api-address' }),
  place('api-docs', { within: 'home', path: 'api/docs', checkoutId: 'docs-address' }),
  place('library', { within: 'api', path: 'vendor/library', checkoutId: 'library-address' }),
  place('empty', { within: 'home', path: 'empty', closed: 'not-initialised' }),
  place('elsewhere', { within: 'other', path: 'web' }),
];

it('gives a path to the innermost checkout that holds it', () => {
  expect(ownerOf(places, 'home', 'api/src/app.ts')).toMatchObject({ place: { id: 'api' }, path: 'src/app.ts' });
  expect(ownerOf(places, 'home', 'api/docs/a.md')).toMatchObject({ place: { id: 'api-docs' }, path: 'a.md' });
  expect(ownerOf(places, 'home', 'api/vendor/library/src/app.ts')).toMatchObject({ place: { id: 'library' }, path: 'src/app.ts' });
  for (const path of ['src/app.ts', 'apis/app.ts', 'web/app.ts', 'api']) expect(ownerOf(places, 'home', path)).toBeUndefined();
});

it('leaves another worktree’s paths alone', () => {
  expect(ownerOf(places, 'home', 'api/src/app.ts', 'home-address')?.place.id).toBe('api');
  expect(ownerOf(places, 'home', 'api/src/app.ts', 'worktree-address')).toBeUndefined();
});

it('opens an entrance only onto the checkout its survey saw', () => {
  const entry = { path: 'api', folder: true, repository: true, files: 0, changed: 0, extension: '' } as const;
  expect(memberPlace(places, 'home', { ...entry, checkoutId: 'api-address' })?.id).toBe('api');
  expect(memberPlace(places, 'home', { ...entry, checkoutId: 'replaced' })).toBeUndefined();
  expect(closedReason(places, 'home', { ...entry, checkoutId: 'api-address' })).toBeUndefined();
  expect(closedReason(places, 'home', { ...entry, checkoutId: 'replaced' })).toBe('It belongs to another checkout of this project.');
  expect(closedReason(places, 'home', { ...entry, path: 'empty' })).toBe('This submodule isn’t checked out here.');
  expect(closedReason(places, 'home', { ...entry, path: 'new' })).toBe('It hasn’t been read yet.');
});
