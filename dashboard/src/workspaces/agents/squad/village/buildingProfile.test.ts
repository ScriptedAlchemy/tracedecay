import { describe, expect, it } from 'vitest';
import { buildingDescription } from './buildingProfile.ts';

describe('buildingDescription', () => {
  it('labels graph-derived counts as static evidence instead of runtime behavior', () => {
    expect(buildingDescription({
      basis: 'graph',
      declarations: 1, functions: 2, classes: 0, methods: 0, types: 0,
      fields: 0, imports: 1, calls: 3, branches: 0, loops: 0,
      awaits: 0, writes: 0, exports: 0, shape: 1,
    })).toBe('Verified static graph · runtime behavior not shown · 2 functions · 3 call links · 1 import link');
  });

  it('keeps source samples distinguishable from graph evidence', () => {
    expect(buildingDescription({
      declarations: 1, functions: 1, classes: 0, methods: 0, types: 0,
      fields: 0, imports: 0, calls: 0, branches: 0, loops: 0,
      awaits: 0, writes: 0, exports: 0, shape: 1,
    })).toBe('Source sample · 1 function');
  });
});
