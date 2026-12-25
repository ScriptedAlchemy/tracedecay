/**
 * The palette, operated the way it is meant to be operated: from the keyboard.
 *
 * The palette is the only surface that sets project scope without a URL, so
 * whatever it puts in the store is what the write controls on the next screen
 * will believe. Two things therefore have to hold, and only one of them is
 * about accessibility:
 *
 *  1. Arrow keys and Enter reach every row, including the project rows, and
 *     the active row is announced, the list is a `listbox` whose selection
 *     lives in `aria-activedescendant` on the input, so a mouse-only test
 *     would pass while a screen reader was told nothing.
 *
 *  2. The activation the pick lands in is the one the registry measured. The
 *     listing carries `is_active` computed against the same `active_project_id`
 *     the gateway accepts writes on, so a pick may start from that answer,
 *     but the field is optional on the wire, and a row that omits it must
 *     leave the scope unresolved rather than reading absence as "not active".
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CommandPalette } from './CommandPalette.tsx';
import {
  ProjectsPayloadV1Schema,
  type ProjectRegistryEntry,
  type ProjectsPayloadV1,
} from '../../contracts/generated.ts';
import { projectRegistryListKey } from '../../data/query/projectRegistry.ts';
import { UNSCOPED_CACHE_KEY, scopeWritable, useScope } from '../../data/scope/store.ts';
import { fixtureEnvelope } from '../../test/fixtureEnvelope.ts';

/**
 * A registry entry as the daemon sends it.
 *
 * `is_active` is passed through as given, including `undefined`, because the
 * field is optional on the wire and the case where it is missing is one of the
 * cases under test, a helper that defaulted it would delete that case.
 */
function registryEntry(
  projectId: string,
  label: string,
  isActive: boolean | null | undefined,
  canonicalRoot = `/repos/${projectId}`,
): ProjectRegistryEntry {
  return entryAt(projectId, label, isActive, canonicalRoot);
}

function entryAt(
  projectId: string,
  label: string,
  isActive: boolean | null | undefined,
  root: string,
): ProjectRegistryEntry {
  return {
    alias_count: 0,
    artifact_count: 0,
    branches: ['master'],
    canonical_root: root,
    default_branch: 'master',
    head_branch: 'master',
    kind: 'repo',
    label,
    last_seen_at: 2,
    project_id: projectId,
    project_root: root,
    store_count: 1,
    ...(isActive === undefined ? {} : { is_active: isActive }),
  };
}

/** A listing shaped like the daemon's, parsed through the generated schema so
 * a body this dashboard could not read cannot pass as one it could. The
 * palette reads `project_tree`, so that is where the entries have to be. */
function listing(entries: readonly ProjectRegistryEntry[]): ProjectsPayloadV1 {
  return ProjectsPayloadV1Schema.parse({
    active_project_id: 'proj-active',
    active_project_root: '/repos/proj-active',
    error: null,
    limit: 100,
    projects: [],
    project_tree: [
      {
        branches: ['master'],
        git_common_dir: null,
        label: 'workspaces',
        project_count: entries.length,
        projects: [...entries],
      },
    ],
    status: 'ok',
    summary: null,
    truncated: false,
  });
}

function stubListing(payload: ProjectsPayloadV1) {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(JSON.stringify(fixtureEnvelope(payload)), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    ),
  );
}

function PaletteLocation() {
  const location = useLocation();
  return <output data-testid="palette-location">{location.pathname}{location.search}{location.hash}</output>;
}

function renderPalette(initialEntry = '/') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return {
    client,
    ...render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <CommandPalette open onOpenChange={() => {}} />
          <PaletteLocation />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  };
}

function combobox(): HTMLElement {
  const input = document.querySelector<HTMLElement>('input[role="combobox"]');
  if (!input) throw new Error('the palette rendered no combobox');
  return input;
}

/** The row the input currently points at, by its rendered label.
 *
 * Resolved with `getElementById`, exactly as an assistive technology resolves
 * an IDREF, so an `aria-activedescendant` that names no element reports "the
 * active id names no row" rather than quietly passing. */
function activeOptionLabel(): string {
  const id = combobox().getAttribute('aria-activedescendant');
  if (!id) return '(nothing is announced as active)';
  const option = document.getElementById(id);
  return option?.querySelector('span')?.textContent ?? '(the active id names no row)';
}

beforeEach(() => {
  useScope.getState().selectAllProjects();
  Element.prototype.scrollIntoView = () => {};
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('CommandPalette keyboard operation', () => {
  it.each([
    ['/loom?loomRenderer=rails&session=run-7', 'Loom'],
    ['/Loom/?loomRenderer=rails&session=run-7', 'Loom'],
    ['/brain?field=sigma&node=node-3', 'Brain'],
    ['/?field=sigma&node=node-3', 'Brain'],
    ['/code?render=relief&symbol=symbol-2', 'Code'],
  ])('reselects %s without resetting its active view', async (entry, label) => {
    const user = userEvent.setup();
    stubListing(listing([]));
    const { findByRole, getByTestId } = renderPalette(entry);
    await findByRole('listbox');

    await user.keyboard(label);
    await waitFor(() => expect(activeOptionLabel()).toBe(label));
    await user.keyboard('{Enter}');

    expect(getByTestId('palette-location').textContent).toBe(entry);
  });

  it('keeps the selected-project view only for the same scoped route', async () => {
    const user = userEvent.setup();
    useScope.getState().selectProject('project-1', 'Alpha', 'active');
    stubListing(listing([]));
    const original = '/loom?scope=project-1&scopeLabel=Alpha&loomRenderer=strata';
    const { findByRole, getByTestId } = renderPalette(original);
    await findByRole('listbox');

    await user.keyboard('loom{Enter}');
    expect(getByTestId('palette-location').textContent).toBe(original);
  });

  it.each([
    [
      '/loom?scope=project-1&loomRenderer=strata&session=run-4',
      'Loom',
      '/loom?scope=project-1&loomRenderer=strata&session=run-4&scopeLabel=Alpha',
    ],
    [
      '/brain?scope=project-1&scopeLabel=OldName&field=sigma&node=node-3#selection',
      'Brain',
      '/brain?scope=project-1&scopeLabel=Alpha&field=sigma&node=node-3#selection',
    ],
  ])('reconciles the label in %s without dropping its selected view', async (url, label, expected) => {
    const user = userEvent.setup();
    useScope.getState().selectProject('project-1', 'Alpha', 'active');
    stubListing(listing([]));
    const { findByRole, getByTestId } = renderPalette(url);
    await findByRole('listbox');

    await user.keyboard(label);
    await waitFor(() => expect(activeOptionLabel()).toBe(label));
    await user.keyboard('{Enter}');
    expect(getByTestId('palette-location').textContent).toBe(expected);
  });

  it('does not retain another project\'s view when switching to the selected scope', async () => {
    const user = userEvent.setup();
    useScope.getState().selectProject('project-1', 'Alpha', 'active');
    stubListing(listing([]));
    const { findByRole, getByTestId } = renderPalette(
      '/loom?scope=project-2&scopeLabel=Beta&loomRenderer=rails',
    );
    await findByRole('listbox');

    await user.keyboard('loom{Enter}');
    expect(getByTestId('palette-location').textContent).toBe(
      '/loom?scope=project-1&scopeLabel=Alpha',
    );
  });

  it.each([
    [
      '/?scopeLabel=Ghost&field=sigma&node=node-3#selection',
      'Brain',
      '/?field=sigma&node=node-3#selection',
    ],
    [
      '/Loom/?scopeLabel=Ghost&loomRenderer=strata&session=run-4#replay',
      'Loom',
      '/Loom/?loomRenderer=strata&session=run-4#replay',
    ],
  ])('removes a stray label from %s without resetting the view', async (url, label, expected) => {
    const user = userEvent.setup();
    stubListing(listing([]));
    const { findByRole, getByTestId } = renderPalette(url);
    await findByRole('listbox');

    await user.keyboard(label);
    await waitFor(() => expect(activeOptionLabel()).toBe(label));
    await user.keyboard('{Enter}');
    expect(getByTestId('palette-location').textContent).toBe(expected);
  });

  it('does not carry a workspace view into a different workspace', async () => {
    const user = userEvent.setup();
    stubListing(listing([]));
    const { findByRole, getByTestId } = renderPalette('/loom?loomRenderer=rails');
    await findByRole('listbox');

    await user.keyboard('code{Enter}');
    expect(getByTestId('palette-location').textContent).toBe('/code');
  });

  it('updates project scope rather than retaining an unscoped view', async () => {
    const user = userEvent.setup();
    useScope.getState().selectProject('project-1', 'Alpha', 'active');
    stubListing(listing([]));
    const { findByRole, getByTestId } = renderPalette('/loom?loomRenderer=rails');
    await findByRole('listbox');

    await user.keyboard('loom{Enter}');
    expect(getByTestId('palette-location').textContent).toBe('/loom?scope=project-1&scopeLabel=Alpha');
  });

  it.each([
    ['code', 'Code'],
    ['sessions', 'Sessions'],
    ['knowledge', 'Knowledge'],
  ])('opens the exact %s workspace instead of a matching task hint', async (query, label) => {
    const user = userEvent.setup();
    stubListing(listing([]));
    const { findByRole, getByTestId } = renderPalette();
    await findByRole('listbox');

    // Explorer occurs earlier in WORKSPACES and mentions each term in its
    // hint. Enter must still navigate to the exact named workspace.
    await user.keyboard(query);
    await waitFor(() => expect(activeOptionLabel()).toBe(label));
    await user.keyboard('{Enter}');
    expect(getByTestId('palette-location').textContent).toBe(`/${query}`);
  });

  it('focuses the search box on open, so the first keystroke reaches it', async () => {
    stubListing(listing([]));
    renderPalette();
    await waitFor(() =>
      expect(document.activeElement).toBe(document.querySelector('input[role="combobox"]')),
    );
  });

  it('announces the active row through aria-activedescendant as the arrows move', async () => {
    const user = userEvent.setup();
    stubListing(listing([]));
    const { findByRole } = renderPalette();
    await findByRole('listbox');

    const first = activeOptionLabel();
    await user.keyboard('{ArrowDown}');
    const second = activeOptionLabel();
    expect(second).not.toBe(first);
    // The highlight must be announced as well as styled: a highlight with no activedescendant is
    // invisible to a screen reader.
    expect(document.getElementById(
      document.querySelector('input[role="combobox"]')!.getAttribute('aria-activedescendant')!,
    )?.getAttribute('aria-selected')).toBe('true');

    await user.keyboard('{ArrowUp}');
    expect(activeOptionLabel()).toBe(first);
  });

  it('does not run off either end of the list', async () => {
    const user = userEvent.setup();
    stubListing(listing([]));
    const { findByRole } = renderPalette();
    const listbox = await findByRole('listbox');
    const labels = [...listbox.querySelectorAll('[role="option"]')].map(
      (option) => option.querySelector('span')?.textContent,
    );

    await user.keyboard('{ArrowUp}{ArrowUp}');
    expect(activeOptionLabel()).toBe(labels[0]);

    await user.keyboard('{ArrowDown}'.repeat(labels.length + 5));
    expect(activeOptionLabel()).toBe(labels.at(-1));
  });

  it('selects a project by keyboard and starts it from the measured activation', async () => {
    const user = userEvent.setup();
    stubListing(listing([registryEntry('proj-active', 'Production', true)]));
    const { findByText } = renderPalette();
    await findByText('Production');

    // Filter to the project row, then take it with Enter alone.
    await user.keyboard('Production');
    await waitFor(() => expect(activeOptionLabel()).toBe('Production'));
    await user.keyboard('{Enter}');

    expect(useScope.getState().scope).toMatchObject({
      kind: 'project',
      projectId: 'proj-active',
      label: 'Production',
      activation: 'active',
    });
    // The point of carrying the measurement: the next screen's write controls
    // are enabled immediately, rather than disabled behind a second read.
    expect(scopeWritable(useScope.getState().scope)).toEqual({
      state: 'writable',
      target: 'Production',
    });
  });

  it('keeps the settled activation when the project already in scope is chosen again', async () => {
    const user = userEvent.setup();
    useScope.getState().selectProject('proj-active', 'Production', 'active');
    // The listing is a separate read, here older than the registry entry.
    stubListing(listing([registryEntry('proj-active', 'Production', false)]));
    const { findByRole } = renderPalette();
    await findByRole('option', { name: /Production/ });

    await user.keyboard('Production');
    await waitFor(() => expect(activeOptionLabel()).toBe('Production'));
    await user.keyboard('{Enter}');

    expect(useScope.getState().scope).toMatchObject({ projectId: 'proj-active', activation: 'active' });
  });

  it('marks a keyboard-selected non-active project read-only, naming the remedy', async () => {
    const user = userEvent.setup();
    stubListing(listing([registryEntry('proj-other', 'Scratch', false)]));
    const { findByText } = renderPalette();
    await findByText('Scratch');

    await user.keyboard('Scratch');
    await waitFor(() => expect(activeOptionLabel()).toBe('Scratch'));
    await user.keyboard('{Enter}');

    expect(useScope.getState().scope).toMatchObject({ activation: 'selected' });
    const writability = scopeWritable(useScope.getState().scope);
    expect(writability.state).toBe('read_only');
    if (writability.state !== 'read_only') throw new Error('unreachable');
    expect(writability.reason).toContain('Scratch is not the active project');
  });

  it('leaves a row that never said whether it is active unresolved, not inactive', async () => {
    // `is_active` is optional on the wire. Reading its absence as `false`
    // would disable writes on the active project and tell the reader, in a
    // full sentence, that it is not the active one, a confident wrong answer
    // built out of a field the daemon did not send.
    const user = userEvent.setup();
    stubListing(listing([registryEntry('proj-quiet', 'Unstated', undefined)]));
    const { findByText } = renderPalette();
    await findByText('Unstated');

    await user.keyboard('Unstated');
    await waitFor(() => expect(activeOptionLabel()).toBe('Unstated'));
    await user.keyboard('{Enter}');

    expect(useScope.getState().scope).toMatchObject({ activation: 'unresolved' });
    expect(scopeWritable(useScope.getState().scope).state).toBe('unknown');
  });
});

/**
 * The option ids themselves, which are what the announcement is made of.
 *
 * `aria-activedescendant` holds an IDREF, and IDREFs are whitespace-delimited.
 * Option ids were built from `entry.id`, `scope:{project_id}:{canonical_root}`
 *, so a project checked out under a path containing a space produced a value
 * naming two ids, neither of which existed, and the row a keyboard user had just
 * moved to was announced as nothing. Every fixture above uses `/repos/{id}`,
 * which is why the suite never saw it.
 */
describe('CommandPalette option identity', () => {
  /**
   * Quotes and backslashes are legal in a POSIX path, and unlike a space they do
   * not break `getElementById`, so asserting only that the reference resolves
   * would pass with the ids built from the path. What has to hold is that no path
   * character reaches the id at all: the announcement must be a bare token,
   * whatever the project is checked out under.
   */
  it('keeps the announced id free of path characters entirely', async () => {
    const user = userEvent.setup();
    stubListing(
      listing([registryEntry('proj-odd', 'Odd Path', true, '/repos/a"b\\c d/repo')]),
    );
    const { findByText } = renderPalette();
    await findByText('Odd Path');

    await user.keyboard('Odd');
    await waitFor(() => expect(activeOptionLabel()).toBe('Odd Path'));

    const id = combobox().getAttribute('aria-activedescendant') ?? '';
    expect(document.getElementById(id)).not.toBeNull();
    // No whitespace (an IDREF is whitespace-delimited, so a space names two ids
    // and resolves to neither) and nothing that would need escaping in a
    // selector either.
    expect(id).not.toMatch(/[\s"'\\/]/);
  });
});

/**
 * The two ways the active index can stop describing a row.
 *
 * The list scrolls past about eight rows and the project rows come after every
 * workspace, so arrowing into the registry moved a selection off screen. And
 * `active` was reset only by a query change or a reopen, while the list has a
 * second input, the registry read, so a listing that shrank left the index
 * past the end: `aria-activedescendant` referring to nothing, and Enter firing
 * nothing, on a palette that still looked navigable.
 */
describe('CommandPalette long and shrinking lists', () => {
  const MANY = Array.from({ length: 24 }, (_, i) =>
    registryEntry(`proj-${i}`, `Project ${String(i).padStart(2, '0')}`, false),
  );

  it('scrolls the active row into view as the keyboard moves past the fold', async () => {
    const user = userEvent.setup();
    // jsdom implements no scrolling, so the call is the observable: what is
    // asserted is that the row the reader moved to was asked to become visible.
    const scrollIntoView = vi.fn();
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(scrollIntoView);
    stubListing(listing(MANY));
    const { findByText } = renderPalette();
    await findByText('Project 23');

    scrollIntoView.mockClear();
    await user.keyboard('{ArrowDown}'.repeat(12));

    expect(scrollIntoView).toHaveBeenCalled();
    // `nearest` rather than a jump: a row already on screen must not move the
    // list under the reader.
    expect(scrollIntoView.mock.calls.at(-1)?.[0]).toEqual({ block: 'nearest' });
    // And the row it scrolled to is the announced one.
    const active = document.getElementById(
      combobox().getAttribute('aria-activedescendant') ?? '',
    );
    expect(active).not.toBeNull();
    expect(active?.getAttribute('aria-selected')).toBe('true');
  });

  it('keeps keyboard activation when a project appears after an empty search', async () => {
    const user = userEvent.setup();
    stubListing(listing([]));
    const { findByRole, getByTestId, client } = renderPalette();
    await findByRole('listbox');

    await user.keyboard('RareProject');
    await waitFor(() => expect(activeOptionLabel()).toBe('(nothing is announced as active)'));
    await user.keyboard('{ArrowDown}');

    // The registry can finish a new read without the user typing again.
    // Before the fix ArrowDown wrote -1 while results were empty; the matching
    // row then existed but lacked an active IDREF and Enter could not select it.
    act(() => {
      client.setQueryData([...projectRegistryListKey, UNSCOPED_CACHE_KEY], {
        outcome: 'envelope',
        envelope: fixtureEnvelope(listing([registryEntry('proj-new', 'RareProject', true)])),
      });
    });
    await waitFor(() => expect(activeOptionLabel()).toBe('RareProject'));
    const id = combobox().getAttribute('aria-activedescendant');
    expect(id).toBeTruthy();
    expect(document.getElementById(id!)?.getAttribute('aria-selected')).toBe('true');

    await user.keyboard('{Enter}');
    expect(useScope.getState().scope).toMatchObject({
      kind: 'project',
      projectId: 'proj-new',
      activation: 'active',
    });
    // Project activation is a scoped navigation, not a plain workspace visit.
    expect(getByTestId('palette-location').textContent).toBe(
      '/brain?scope=proj-new&scopeLabel=RareProject',
    );
  });

  it('keeps the selected project identity when a registry refresh reorders results', async () => {
    const user = userEvent.setup();
    const alpha = registryEntry('proj-alpha', 'Rare Alpha', false);
    const beta = registryEntry('proj-beta', 'Rare Beta', true);
    stubListing(listing([alpha, beta]));
    const { findByText, client } = renderPalette();
    await findByText('Rare Beta');

    await user.keyboard('Rare');
    await waitFor(() => expect(activeOptionLabel()).toBe('Rare Alpha'));
    await user.keyboard('{ArrowDown}');
    expect(activeOptionLabel()).toBe('Rare Beta');

    // Reordered registration results must not silently select a different
    // project while the keyboard is stationary.
    act(() => {
      client.setQueryData([...projectRegistryListKey, UNSCOPED_CACHE_KEY], {
        outcome: 'envelope',
        envelope: fixtureEnvelope(listing([beta, alpha])),
      });
    });
    await waitFor(() => expect(activeOptionLabel()).toBe('Rare Beta'));
    const id = combobox().getAttribute('aria-activedescendant');
    expect(document.getElementById(id ?? '')?.getAttribute('aria-selected')).toBe('true');

    await user.keyboard('{Enter}');
    expect(useScope.getState().scope).toMatchObject({
      kind: 'project',
      projectId: 'proj-beta',
      activation: 'active',
    });
  });

  it('forgets a chosen project when the search is edited and then restored', async () => {
    const user = userEvent.setup();
    const alpha = registryEntry('proj-alpha', 'Rare Alpha', false);
    const beta = registryEntry('proj-beta', 'Rare Beta', true);
    stubListing(listing([alpha, beta]));
    const { findByText } = renderPalette();
    await findByText('Rare Beta');

    await user.keyboard('Rare');
    await waitFor(() => expect(activeOptionLabel()).toBe('Rare Alpha'));
    await user.keyboard('{ArrowDown}');
    expect(activeOptionLabel()).toBe('Rare Beta');

    await user.keyboard('x');
    await waitFor(() =>
      expect(activeOptionLabel()).toBe('(nothing is announced as active)'),
    );
    await user.keyboard('{Backspace}');
    await waitFor(() => expect(activeOptionLabel()).toBe('Rare Alpha'));

    await user.keyboard('{Enter}');
    expect(useScope.getState().scope).toMatchObject({
      kind: 'project',
      projectId: 'proj-alpha',
      activation: 'selected',
    });
  });

  it('clamps the active row when the listing shrinks, and Enter still fires', async () => {
    const user = userEvent.setup();
    stubListing(listing(MANY));
    const { findByText, client } = renderPalette();
    await findByText('Project 23');

    // Arrow deep into the project rows, well past anything a short list holds.
    await user.keyboard('{ArrowDown}'.repeat(26));
    const deep = activeOptionLabel();
    expect(deep).not.toContain('names no row');

    // The registry answers with fewer projects than before, a refetch after a
    // project was removed. Every row past the new end disappears at once.
    act(() => {
      client.setQueryData([...projectRegistryListKey, UNSCOPED_CACHE_KEY], {
        outcome: 'envelope',
        envelope: fixtureEnvelope(
          listing([registryEntry('proj-0', 'Project 00', false)]),
        ),
      });
    });

    await waitFor(() => expect(activeOptionLabel()).not.toContain('names no row'));
    expect(activeOptionLabel()).not.toContain('nothing is announced');
    // Enter reaches the clamped row rather than falling into the gap the stale
    // index left.
    await user.keyboard('{Enter}');
    expect(useScope.getState().scope.kind).toBe('project');
  });

  /** The same clamp from the other direction: a registry read that stops being
   * `ok` drops every project row in one step. */
  it('clamps when a failed registry read removes every project row', async () => {
    const user = userEvent.setup();
    stubListing(listing(MANY));
    const { findByText, queryByText, getByRole, client } = renderPalette();
    await findByText('Project 23');

    await user.keyboard('{ArrowDown}'.repeat(26));
    act(() => {
      client.setQueryData([...projectRegistryListKey, UNSCOPED_CACHE_KEY], {
        outcome: 'transport',
        state: 'offline',
      });
    });

    await waitFor(() => expect(queryByText('Project 23')).toBeNull());
    const remaining = [...getByRole('listbox').querySelectorAll('[role="option"]')];
    expect(activeOptionLabel()).toBe(remaining.at(-1)?.querySelector('span')?.textContent);
  });
});
