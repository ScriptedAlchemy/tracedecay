import { expect, it } from 'vitest';
import { placeNames } from './placeNames.ts';

it('numbers only the projects that share a name, in any listing order, and never repeats a real name', () => {
  const places = [{ id: 'c', label: 'twin' }, { id: 'a', label: 'twin' }, { id: 'b', label: 'alone' }, { id: 'd', label: 'twin (1)' }];
  const names = { a: 'twin (2)', b: 'alone', c: 'twin (3)', d: 'twin (1)' };
  expect(Object.fromEntries(placeNames(places))).toEqual(names);
  expect(Object.fromEntries(placeNames([...places].reverse()))).toEqual(names);
});
