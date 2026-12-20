import { describe, expect, it } from 'vitest';
import type { Actor, FileObservation, ToolObservation } from '../model.ts';
import { observedTravel } from './travel.ts';

const at = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString();
const context = { scope: 'environment/project', checkoutId: 'checkout', branch: 'main' };
const plots = ['a', 'b', 'c'].map((path) => ({ path, folder: true }));
const file = (path: string, n: number, extra: Partial<FileObservation> = {}): FileObservation => ({
  id: 'file-' + n, path, at: at(n), checkoutId: 'checkout', kind: 'file_change', status: 'completed', ...extra,
});
const tool = (paths: string | readonly string[], n: number, kind: 'read' | 'search' = 'read',
  extra: Partial<ToolObservation> = {}): ToolObservation => ({
  id: 'tool-' + n, at: at(n), checkoutId: 'checkout', kind: kind === 'read' ? 'command' : 'file_search',
  status: 'completed', fileAccess: { kind, paths: typeof paths === 'string' ? [paths] : paths }, ...extra,
});
const actor = (files: readonly FileObservation[] = [], tools: readonly ToolObservation[] = [],
  extra: Partial<Actor> = {}): Actor => ({
  id: 'agent', name: 'Agent', provider: 'fixture', parentId: null, link: 'root', status: 'idle',
  startedAt: null, endedAt: null, checkout: { id: 'checkout', name: 'Project', branch: 'main' }, files, tools, ...extra,
});
const derive = (member: Actor, entries = plots) => observedTravel([{ actor: member }], entries, context);

describe('observed repository travel', () => {
  it('counts search/read/edit visits and folds exact sequential journeys without counting same-plot work as travel', () => {
    const result = derive(actor([file('b/two.ts', 2)], [tool('a/one.ts', 0, 'search'), tool('b/two.ts', 1), tool('a/next.ts', 3)]));
    expect(result.routes).toEqual([{ from: 'a', to: 'b', count: 2, actions: { read: 2, search: 0, edit: 0 } }]);
    expect(result.visits).toEqual(new Map([['a', 2], ['b', 2]]));
    expect(result.observations).toBe(4);
    expect(result.actions).toEqual({ read: 2, search: 1, edit: 1 });
    expect(result.coverage).toBe('partial');
    expect([result.firstObservedAt, result.lastObservedAt]).toEqual([at(0), at(3)]);
  });

  it('deduplicates replay/refresh copies by actor, checkout and event ID while keeping actors independent', () => {
    const a = actor([file('a/one.ts', 0), file('b/two.ts', 1)]);
    const b = { ...a, id: 'another' };
    const result = observedTravel([{ actor: a }, { actor: b }, { actor: a }], plots, context);
    expect(result.observations).toBe(4);
    expect(result.routes[0]).toMatchObject({ from: 'a', to: 'b', count: 2 });
    expect(observedTravel([{ actor: a }], plots, context)).toEqual(derive(a));
    expect(derive(actor([file('b/two.ts', 1)])).routes).toEqual([]);
  });

  it('does not count checkpoints as edits or visits', () => {
    const result = derive(actor([file('a/one.ts', 0), file('c/ghost.ts', 1, { kind: 'checkpoint' }), file('b/two.ts', 2)]));
    expect(result.observations).toBe(2);
    expect(result.visits.has('c')).toBe(false);
    expect(result.routes[0]?.count).toBe(1);
  });

  it('counts unordered search targets as visits and breaks continuity on both sides', () => {
    const result = derive(actor([], [tool('a/start.ts', 0), tool(['a/x.ts', 'b/y.ts', 'a/x.ts'], 1, 'search'), tool('c/end.ts', 2)]));
    expect(result.routes).toEqual([]);
    expect(result.observations).toBe(3);
    expect(result.visits).toEqual(new Map([['a', 2], ['b', 1], ['c', 1]]));
    expect(result.ambiguous).toBe(1);
  });

  it('treats a same-ID multi-file change as one unordered event', () => {
    const result = derive(actor([file('a/one.ts', 1), file('b/two.ts', 1)], [tool('c/start.ts', 0), tool('c/end.ts', 2)]));
    expect(result.routes).toEqual([]);
    expect(result.actions.edit).toBe(1);
    expect(result.observations).toBe(3);
    expect(result.ambiguous).toBe(1);
  });

  it('rejects conflicting same-ID tool target sets rather than claiming both were visited', () => {
    const tools = [tool('a/start.ts', 0), tool('b/first.ts', 1), tool('c/other.ts', 1), tool('a/end.ts', 2)];
    const result = derive(actor([], tools));
    expect(result.routes).toEqual([]);
    expect(result.visits).toEqual(new Map([['a', 2]]));
    expect(result.observations).toBe(2);
    expect(result.unqualified).toBe(1);
    expect(derive(actor([], [...tools].reverse()))).toEqual(result);
  });

  const { fileAccess: _access, ...nonFileTool } = tool([], 1);
  it.each([
    ['non-file tool', nonFileTool],
    ['failed read', tool('b/x.ts', 1, 'read', { status: 'failed' })],
    ['nonzero exit', tool('b/x.ts', 1, 'read', { exitCode: 1 })],
    ['missing checkout', tool('b/x.ts', 1, 'read', { checkoutId: null })],
    ['other checkout', tool('b/x.ts', 1, 'read', { checkoutId: 'other' })],
    ['unsafe target', tool('../b/x.ts', 1)],
    ['unknown target', tool([], 1)],
  ] as const)('does not join across a %s', (_label, gap) => {
    const result = derive(actor([], [tool('a/start.ts', 0), gap, tool('c/end.ts', 2)]));
    expect(result.routes).toEqual([]);
    expect(result.observations).toBe(2);
    expect(result.unqualified).toBe(1);
  });

  it('does not join across a failed file change', () => {
    const result = derive(actor([file('b/maybe.ts', 1, { status: 'failed' })], [tool('a/start.ts', 0), tool('c/end.ts', 2)]));
    expect(result.routes).toEqual([]);
    expect(result.actions.edit).toBe(0);
  });

  it('rejects contradictory same-ID status/action/time instead of choosing an array winner', () => {
    for (const bad of [
      tool('b/middle.ts', 1, 'read', { status: 'failed' }),
      tool('b/middle.ts', 1, 'search'),
      tool('b/middle.ts', 1, 'read', { at: at(4) }),
    ]) {
      const tools = [tool('a/start.ts', 0), tool('b/middle.ts', 1), bad, tool('c/end.ts', 2)];
      const result = derive(actor([], tools));
      expect(result.routes).toEqual([]);
      expect(result.observations).toBe(2);
      expect(derive(actor([], [...tools].reverse()))).toEqual(result);
    }
  });

  it('does not invent order for simultaneous targets even when they map to the same folder', () => {
    const result = derive(actor([], [tool('a/start.ts', 0), tool('b/x.ts', 1), tool('b/y.ts', 1, 'read', { id: 'other-id' }), tool('c/end.ts', 2)]));
    expect(result.routes).toEqual([]);
    expect(result.observations).toBe(4);
    expect(result.ambiguous).toBe(2);
  });

  it('requires known project/checkout ownership and reports missing history as unknown', () => {
    const { checkout: _checkout, ...unowned } = actor([file('a/x.ts', 0)]);
    for (const member of [actor(), unowned,
      actor([file('a/x.ts', 0)], [], { checkout: { id: 'other', name: 'Other', branch: null } })]) {
      expect(derive(member).coverage).toBe('unknown');
      expect(derive(member).routes).toEqual([]);
    }
    const member = actor([file('a/x.ts', 0), file('b/x.ts', 1)]);
    expect(observedTravel([{ actor: member }], plots, { ...context, checkoutId: null }).observations).toBe(0);
    expect(observedTravel([{ actor: member }], plots, { ...context, scope: '' }).observations).toBe(0);
  });

  it('counts only activity from the surveyed branch even when two threads share a checkout ID', () => {
    const files = [file('a/start.ts', 0), file('b/end.ts', 1)];
    const residents = ['main', 'feature', null].map(branch => ({
      actor: actor(files, [], { id: branch ?? 'detached', checkout: { id: 'checkout', name: 'Project', branch } }),
    }));
    for (const branch of ['main', 'feature', null]) {
      const result = observedTravel(residents, plots, { ...context, branch });
      expect(result.observations).toBe(2);
      expect(result.routes).toEqual([{ from: 'a', to: 'b', count: 1, actions: { read: 0, search: 0, edit: 1 } }]);
    }
  });

  it('maps to the deepest folder prefix or exact file without matching sibling prefixes', () => {
    const entries = [
      { path: 'src', folder: true }, { path: 'src/ui', folder: true },
      { path: 'src/ui/Button.tsx', folder: false },
    ];
    const result = derive(actor([], [tool('src/ui/Button.tsx', 0), tool('src/ui/Panel.tsx', 1),
      tool('src2/unplaced.ts', 2), tool('src/server.ts', 3)]), entries);
    expect(result.visits).toEqual(new Map([['src/ui/Button.tsx', 1], ['src/ui', 1], ['src', 1]]));
    expect(result.routes).toHaveLength(1);
    expect(result.unplaced).toBe(1);
  });

  it('keeps known visits but declines all ordering when an event has no trustworthy timestamp', () => {
    const result = derive(actor([file('a/unknown.ts', 1, { at: 'unknown' })], [tool('a/one.ts', 0), tool('b/two.ts', 2)]));
    expect(result.routes).toEqual([]);
    expect(result.observations).toBe(2);
    expect(result.unqualified).toBe(1);
  });

  it('withholds journeys for a known projection omission while retaining visits and unaffected actors', () => {
    const missing = actor([file('a/before.ts', 0), file('b/after.ts', 2)], [], { historyIncomplete: true });
    const unaffected = actor([], [tool('b/start.ts', 0), tool('c/end.ts', 1)], { id: 'unaffected' });
    const result = observedTravel([{ actor: missing }, { actor: unaffected }], plots, context);
    expect(result.observations).toBe(4);
    expect(result.actions).toEqual({ edit: 2, read: 2, search: 0 });
    expect(result.visits).toEqual(new Map([['a', 1], ['b', 2], ['c', 1]]));
    expect(result.routes).toEqual([{ from: 'b', to: 'c', count: 1, actions: { edit: 0, read: 1, search: 0 } }]);
    expect(result.coverage).toBe('partial');
    // An unflagged repeated copy cannot erase the retained coverage gap.
    const { historyIncomplete: _flag, ...unflagged } = missing;
    expect(observedTravel([{ actor: missing }, { actor: unflagged }], plots, context).routes)
      .toEqual([]);
  });
});
