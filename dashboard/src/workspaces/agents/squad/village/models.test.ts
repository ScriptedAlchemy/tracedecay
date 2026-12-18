import * as T from 'three';
import { expect, it, vi } from 'vitest';
import { batch, box, dispose, group } from './models.ts';

it('releases both renderer listeners on scene shutdown even after the last models were removed', () => {
  const scene = new T.Scene();
  const street = group(scene);
  const lit = box(street, '#cba', 0, 0, 0, 1, 1, 1).material;
  const flat = box(street, '!#abc', 0, 1, 0, 1, 1, 1).material;
  batch(street);
  const release = vi.fn();
  for (const material of [lit, flat]) material.addEventListener('dispose', release);
  try {
    dispose(street);
    expect(release).not.toHaveBeenCalled();
    dispose(scene);
    expect(release).toHaveBeenCalledTimes(2);
  } finally {
    for (const material of [lit, flat]) material.removeEventListener('dispose', release);
  }
});
