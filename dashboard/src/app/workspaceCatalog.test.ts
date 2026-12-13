import { describe, expect, it } from 'vitest';
import {
  INDEX_WORKSPACE,
  WORKSPACES,
  paletteMatchesQuery,
  workspaceForPathname,
  workspaceNumber,
  workspaceSearchText,
} from './workspaceCatalog.ts';

describe('WORKSPACES', () => {
  it('lists the twelve workspaces in the canonical rail order', () => {
    expect(WORKSPACES.map((workspace) => workspace.path)).toEqual([
      'brain',
      'explorer',
      'loom',
      'sessions',
      'agents',
      'code',
      'knowledge',
      'delivery',
      'automations',
      'observatory',
      'costs',
      'settings',
    ]);
  });

  it('gives every workspace its own lazy loader and mounts Brain at the index', () => {
    expect(new Set(WORKSPACES.map((workspace) => workspace.load)).size).toBe(WORKSPACES.length);
    expect(INDEX_WORKSPACE).toBe(WORKSPACES[0]);
    expect(INDEX_WORKSPACE.path).toBe('brain');
  });
});

describe('workspaceNumber', () => {
  it('never invents a channel for a path it does not have', () => {
    expect(workspaceNumber('code')).toBe('06');
    expect(workspaceNumber('doctor')).toBe('--');
    expect(workspaceNumber('')).toBe('--');
  });
});

describe('workspaceForPathname', () => {
  it('resolves the index route to Brain, the surface the index route mounts', () => {
    expect(workspaceForPathname('/')?.path).toBe('brain');
    expect(workspaceForPathname('')?.path).toBe('brain');
  });

  it('resolves a workspace route by its first segment', () => {
    expect(workspaceForPathname('/code')?.path).toBe('code');
    expect(workspaceForPathname('/settings/')?.path).toBe('settings');
    expect(workspaceForPathname('/Loom/')?.path).toBe('loom');
    expect(workspaceForPathname('/loom/thread/abc')?.path).toBe('loom');
  });

  it('answers null for a path that names no workspace', () => {
    expect(workspaceForPathname('/doctor')).toBeNull();
    expect(workspaceForPathname('/tools')).toBeNull();
  });
});

describe('command-palette task discovery', () => {
  const matches = (query: string) =>
    WORKSPACES.filter((workspace) =>
      paletteMatchesQuery(workspaceSearchText(workspace), query),
    ).map((workspace) => workspace.path);

  it('finds task destinations when their workspace names are unknown', () => {
    expect(matches('temporal replay')).toContain('loom');
    expect(matches('transcripts')).toContain('sessions');
    expect(matches('source symbols')).toContain('code');
    expect(matches('  PR   REVIEWS  ')).toContain('delivery');
    expect(matches('scheduled jobs')).toContain('automations');
  });

  it('keeps existing workspace-name and project-name matches', () => {
    expect(matches('code')).toContain('code');
    expect(matches('code')).toContain('explorer');
    expect(paletteMatchesQuery('garden project', '  GARDEN ')).toBe(true);
    expect(paletteMatchesQuery('garden project', 'temporal')).toBe(false);
  });

  it('preserves every existing route on empty input and does not invent destinations', () => {
    expect(matches('')).toEqual(WORKSPACES.map((workspace) => workspace.path));
    expect(matches('not-a-real-destination')).toEqual([]);
  });
});
