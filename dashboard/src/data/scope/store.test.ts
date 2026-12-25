/**
 * Tests for the scope cache key.
 */
import { describe, expect, it } from 'vitest';

import { scopeKey, type DashboardScope, type ProjectActivation } from './store.ts';

function project(projectId: string, activation: ProjectActivation): DashboardScope {
  return { kind: 'project', projectId, label: `label-${projectId}`, activation };
}

describe('scopeKey', () => {
  it('keys the cache by project without folding in activation', () => {
    // Activation says what a write will do, not which rows come back. Folding
    // it in would throw away every cached read the moment it resolved.
    expect(scopeKey(project('proj_a', 'unresolved'))).toBe(scopeKey(project('proj_a', 'active')));
  });
});
